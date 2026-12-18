import { randomUUID } from 'node:crypto';
import { buildAuthHeaders, createStampGenerator, defaultStampGenerator } from './auth.mjs';
import { BtcTurkApiError, parseApiError } from './errors.mjs';
import { SlidingWindowRateLimiter } from './rate-limiter.mjs';
import {
  assertSafeSymbol,
  encodeSafePathSegment,
  normalizeDecimalString,
  normalizePairSymbol,
  validateDepositDeclarationInput,
  validateOrderInput,
  validateWithdrawalInput
} from './validation.mjs';

export const MAX_RESPONSE_BODY_BYTES = 10 * 1024 * 1024;

const EXCHANGE_INFO_CACHE_MS = 30_000;
const MIN_VOLUME_DATE_MS = Date.UTC(2009, 0, 9);
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const MAX_URL_LENGTH = 2048;
const MAX_PATH_LENGTH = 512;
const VALID_KLINE_RESOLUTIONS = new Set(['1', '5', '15', '30', '60', '240', '1D', '1W', '1M', '1Y']);
const VALID_DECLARATION_STATUSES = new Set(['Pending', 'Confirmed', 'Rejected', 'Expired']);
const VALID_FIAT_BALANCE_TYPES = new Set(['deposit', 'withdrawal']);

function trimTrailingSlashes(str) {
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === str.length ? str : str.slice(0, end);
}

function cleanParam(value) {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'string') {
    const t = value.trim();
    return t === '' ? undefined : t;
  }
  if (Array.isArray(value)) {
    const items = value
      .map((item) => (typeof item === 'string' ? item.trim() : item))
      .filter((item) => item !== undefined && item !== null && item !== '');
    return items.length > 0 ? items : undefined;
  }
  return value;
}

/**
 * Builds a URL query string supporting repeated array keys (e.g. `type=buy&type=sell`).
 * @param {Record<string, unknown> | undefined} query
 * @returns {string}
 */
function serializeQuery(query) {
  if (!query) {
    return '';
  }
  const params = new URLSearchParams();
  for (const [key, rawValue] of Object.entries(query)) {
    const value = cleanParam(rawValue);
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        params.append(key, String(item));
      }
    } else {
      params.append(key, String(value));
    }
  }
  const str = params.toString();
  return str ? `?${str}` : '';
}

function assertPositiveId(value, name) {
  let num;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string') {
    if (CONTROL_CHAR_REGEX.test(value)) {
      num = NaN;
    } else {
      const trimmed = value.trim();
      num = /^[1-9]\d{0,15}$/.test(trimmed) ? Number(trimmed) : NaN;
    }
  } else {
    num = NaN;
  }
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new BtcTurkApiError(`${name} must be a positive integer.`, {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }
  return num;
}

function validateSymbolList(value, fieldName) {
  if (Array.isArray(value)) {
    return value.map((entry) => assertSafeSymbol(entry, fieldName));
  }
  return assertSafeSymbol(value, fieldName);
}

function getHeaderCaseInsensitive(headers, targetName) {
  if (!headers) {
    return null;
  }
  if (typeof headers.get === 'function') {
    return headers.get(targetName);
  }
  const lowerTarget = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lowerTarget) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return null;
}

function validateRestBaseUrl(rawBaseUrl, { requireHttps = false, allowInsecureUrls = false } = {}) {
  if (
    !rawBaseUrl ||
    typeof rawBaseUrl !== 'string' ||
    rawBaseUrl.length > MAX_URL_LENGTH ||
    /[\x00-\x1f\x7f\\\s]/.test(rawBaseUrl)
  ) {
    throw new BtcTurkApiError('Invalid restBaseUrl configuration.', {
      status: 400,
      source: 'local'
    });
  }
  let parsed;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new BtcTurkApiError('Invalid restBaseUrl configuration: must be a valid URL.', {
      status: 400,
      source: 'local'
    });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BtcTurkApiError(`Unsupported restBaseUrl protocol "${parsed.protocol}". Expected https:.`, {
      status: 400,
      source: 'local'
    });
  }
  if (
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    rawBaseUrl.includes('@') ||
    rawBaseUrl.includes('?') ||
    rawBaseUrl.includes('#')
  ) {
    throw new BtcTurkApiError(
      'Invalid restBaseUrl configuration: embedded credentials, query strings, and URL fragments are forbidden.',
      { status: 400, source: 'local' }
    );
  }
  if (parsed.pathname.includes('..') || parsed.pathname.includes('%')) {
    throw new BtcTurkApiError('Invalid restBaseUrl pathname.', {
      status: 400,
      source: 'local'
    });
  }
  if (requireHttps && parsed.protocol !== 'https:' && allowInsecureUrls !== true) {
    throw new BtcTurkApiError(
      'Refusing to send authenticated request over non-HTTPS restBaseUrl. Use https:// or set allowInsecureUrls=true for local testing.',
      { status: 400, source: 'local' }
    );
  }
  return parsed;
}

function buildValidatedRequestUrl(parsedBase, path, query) {
  if (
    typeof path !== 'string' ||
    path.length > MAX_PATH_LENGTH ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    CONTROL_CHAR_REGEX.test(path) ||
    path.includes('..') ||
    path.includes('\\') ||
    path.includes('%') ||
    path.includes('?') ||
    path.includes('#') ||
    /\s/.test(path) ||
    path.includes('/./') ||
    path.endsWith('/.')
  ) {
    throw new BtcTurkApiError(`Invalid or unsafe API request path: ${String(path).slice(0, 128)}`, {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }
  const basePath = parsedBase.pathname === '/' ? '' : trimTrailingSlashes(parsedBase.pathname);
  const expectedPathname = `${basePath}${path}`;
  const resolved = new URL(`${expectedPathname}${serializeQuery(query)}`, parsedBase.origin);
  if (resolved.origin !== parsedBase.origin || resolved.pathname !== expectedPathname) {
    throw new BtcTurkApiError('Request path traversal or origin mismatch blocked.', {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }
  return resolved.toString();
}

async function readBoundedResponseText(response, maxBytes, controller, method, path) {
  const contentLengthRaw = getHeaderCaseInsensitive(response.headers, 'content-length');
  if (contentLengthRaw !== null && contentLengthRaw !== '') {
    const declaredBytes = Number(String(contentLengthRaw).trim());
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      controller.abort();
      throw new BtcTurkApiError(
        `Response from ${method} ${path} exceeded maximum allowed body size (${maxBytes} bytes; Content-Length: ${declaredBytes}).`,
        { status: 502, source: 'local' }
      );
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        const chunkBuf = Buffer.isBuffer(value)
          ? value
          : value instanceof Uint8Array
            ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            : Buffer.from(String(value), 'utf8');
        totalBytes += chunkBuf.byteLength;
        if (totalBytes > maxBytes) {
          try {
            reader.cancel().catch(() => {});
          } catch {
            // Ignore cancel failure
          }
          controller.abort();
          throw new BtcTurkApiError(
            `Response body from ${method} ${path} exceeded maximum allowed size (${maxBytes} bytes).`,
            { status: 502, source: 'local' }
          );
        }
        chunks.push(chunkBuf);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore if already released
      }
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }

  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of response.body) {
      const chunkBuf = Buffer.isBuffer(chunk)
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : Buffer.from(String(chunk), 'utf8');
      totalBytes += chunkBuf.byteLength;
      if (totalBytes > maxBytes) {
        if (typeof response.body.destroy === 'function') {
          response.body.destroy();
        }
        controller.abort();
        throw new BtcTurkApiError(
          `Response body from ${method} ${path} exceeded maximum allowed size (${maxBytes} bytes).`,
          { status: 502, source: 'local' }
        );
      }
      chunks.push(chunkBuf);
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }

  const rawText = await response.text();
  const byteLength = Buffer.byteLength(rawText, 'utf8');
  if (byteLength > maxBytes) {
    throw new BtcTurkApiError(
      `Response body from ${method} ${path} exceeded maximum allowed size (${maxBytes} bytes; received ${byteLength} bytes).`,
      { status: 502, source: 'local' }
    );
  }
  return rawText;
}

function attachIdempotencyOnError(err, idField, idValue, recoveryHint) {
  if (err && typeof err === 'object') {
    if (err.data && typeof err.data === 'object' && !Array.isArray(err.data)) {
      err.data = { ...err.data, [idField]: idValue };
    } else if (err.data !== null && err.data !== undefined) {
      err.data = { originalData: err.data, [idField]: idValue };
    } else {
      err.data = { [idField]: idValue };
    }
    err.hint = err.hint ? `${err.hint} ${recoveryHint}` : recoveryHint;
  }
  return err;
}

/**
 * Complete REST client covering BtcTurk Global and BtcTurk Kripto REST + Graph API endpoints.
 */
export class BtcTurkClient {
  /**
   * @param {{
   *   config: ReturnType<import('./config.mjs').loadConfig>,
   *   platform?: 'global' | 'kripto',
   *   fetchImpl?: typeof globalThis.fetch,
   *   rateLimiter?: SlidingWindowRateLimiter,
   *   nowFn?: () => number,
   *   nextStamp?: () => number,
   *   sleepFn?: (ms: number) => Promise<void>,
   *   maxGet429RetrySeconds?: number,
   *   requestTimeoutMs?: number
   * }} options
   */
  constructor(options) {
    this.platform = options.platform ?? options.config?.platform ?? options.config?.defaultPlatform ?? 'global';
    this.config = options.config?.platforms?.[this.platform] ?? options.config;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxGet429RetrySeconds = options.maxGet429RetrySeconds ?? 5;
    this.rateLimiter = options.rateLimiter ?? new SlidingWindowRateLimiter(
      this.platform === 'kripto'
        ? {
            shortWindowMs: 1000,
            shortMax: 10,
            longWindowMs: 60_000,
            longMax: 120,
            minSpacingMs: 110,
            nowFn: this.nowFn,
            sleepFn: this.sleepFn
          }
        : {
            nowFn: this.nowFn,
            sleepFn: this.sleepFn
          }
    );
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BODY_BYTES;
    this.nextStamp = options.nextStamp ?? (options.nowFn ? createStampGenerator(this.nowFn) : defaultStampGenerator);
    this.exchangeInfoCache = null;
    this.exchangeInfoCachedAt = 0;
  }

  #assertKriptoPlatform(featureName) {
    if (this.platform !== 'kripto') {
      throw new BtcTurkApiError(
        `${featureName} is only available on BtcTurk Kripto (platform="kripto"). Current platform is "${this.platform}".`,
        { status: 400, source: 'local', code: 1038, apiMessage: 'INVALID_REQUEST_ERROR' }
      );
    }
  }

  #assertGlobalPlatform(featureName, hint) {
    if (this.platform !== 'global') {
      throw new BtcTurkApiError(
        `${featureName} is only available on BtcTurk Global (platform="global"). Current platform is "${this.platform}".`,
        {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR',
          hint: hint ?? 'Use GET /api/v2/server/exchangeinfo (btcturk_get_exchange_info) for pair and currency metadata on BtcTurk Kripto.'
        }
      );
    }
  }

  #assertUnixSeconds(value, fieldName) {
    if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
      throw new BtcTurkApiError(`${fieldName} must be a positive integer Unix timestamp in seconds.`, {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    const num = Number(value);
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new BtcTurkApiError(`${fieldName} must be a positive integer Unix timestamp in seconds.`, {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (num > 100_000_000_000) {
      throw new BtcTurkApiError(
        `${fieldName} timestamps must be in Unix seconds, not milliseconds (received ${num}).`,
        { status: 400, source: 'local', code: 1038, apiMessage: 'INVALID_REQUEST_ERROR' }
      );
    }
    return num;
  }

  /**
   * Executes a single HTTP request against the BtcTurk REST or Graph API.
   * Automatically retries once on HTTP 429 for idempotent GET requests when `Retry-After <= maxGet429RetrySeconds`.
   * @param {{
   *   method: 'GET' | 'POST' | 'DELETE',
   *   path: string,
   *   baseUrl?: string,
   *   query?: Record<string, unknown>,
   *   body?: unknown,
   *   auth?: boolean,
   *   requiredPermission?: string,
   *   rawResponse?: boolean,
   *   allowEnvelopeFailure?: boolean,
   *   _retried429?: boolean
   * }} req
   * @returns {Promise<any>}
   */
  async request(req) {
    const {
      method,
      path,
      baseUrl = this.config.restBaseUrl,
      query,
      body,
      auth = false,
      requiredPermission = null,
      rawResponse = false,
      allowEnvelopeFailure = false,
      includeMeta = false,
      _retried429 = false
    } = req;

    const parsedBase = validateRestBaseUrl(baseUrl, {
      requireHttps: Boolean(auth),
      allowInsecureUrls: this.config.allowInsecureUrls === true
    });
    const url = buildValidatedRequestUrl(parsedBase, path, query);

    const headers = {};
    if (auth) {
      const keyVarHint = this.platform === 'kripto'
        ? 'BTCTURK_KRIPTO_API_KEY and BTCTURK_KRIPTO_API_SECRET'
        : 'BTCTURK_API_KEY and BTCTURK_API_SECRET';
      const portalUrl = this.platform === 'kripto'
        ? 'https://kripto.btcturk.com/hesap/api-erisimi'
        : 'https://global.btcturk.com/account/api-access';
      if (this.config.credentialError) {
        throw new BtcTurkApiError(this.config.credentialError, {
          status: 401,
          source: 'local',
          hint: `Run "node ./bin/install.mjs --configure --platform ${this.platform}" or set both ${keyVarHint}.`
        });
      }
      if (!this.config.apiKey || !this.config.apiSecret) {
        throw new BtcTurkApiError(
          `Authentication required for ${method} ${path} (${this.platform}). Set ${keyVarHint} or run "node ./bin/install.mjs --configure --platform ${this.platform}".`,
          {
            status: 401,
            source: 'local',
            hint: `Create an API key at ${portalUrl} with the "${requiredPermission || 'required'}" permission group.`
          }
        );
      }
    }

    const sendBody = body !== undefined;
    if (sendBody) {
      headers['Content-Type'] = 'application/json';
    }

    await this.rateLimiter.acquire();

    if (auth) {
      const stamp = this.nextStamp();
      Object.assign(
        headers,
        buildAuthHeaders({
          apiKey: this.config.apiKey,
          apiSecret: this.config.apiSecret,
          stamp,
          nonceMs: this.config.nonceMs
        })
      );
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.requestTimeoutMs);
    let response;
    let headersReceivedAt;
    let rawText;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: sendBody ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: controller.signal
      });
      headersReceivedAt = this.nowFn();
      if (response.status >= 300 && response.status < 400) {
        controller.abort();
        throw new BtcTurkApiError(
          `Refusing HTTP ${response.status} redirect on ${method} ${path}.`,
          { status: 502, source: 'local' }
        );
      }
      rawText = await readBoundedResponseText(response, this.maxResponseBytes, controller, method, path);
    } catch (err) {
      if (err instanceof BtcTurkApiError) {
        throw err;
      }
      const reason = timedOut || err?.name === 'AbortError'
        ? `Request timed out after ${this.requestTimeoutMs}ms`
        : err?.message || String(err);
      throw new BtcTurkApiError(`Network error calling ${method} ${path}: ${reason}`, { status: 503, source: 'local' });
    } finally {
      clearTimeout(timer);
    }
    let parsedBody = null;
    if (rawText) {
      try {
        parsedBody = JSON.parse(rawText);
      } catch {
        parsedBody = rawText;
      }
    }

    if (!response.ok) {
      const apiErr = parseApiError(response.status, parsedBody, response.headers, requiredPermission);
      if (
        method === 'GET' &&
        response.status === 429 &&
        !_retried429 &&
        apiErr.retryAfterSeconds !== null &&
        apiErr.retryAfterSeconds >= 0 &&
        apiErr.retryAfterSeconds <= this.maxGet429RetrySeconds
      ) {
        await this.sleepFn(apiErr.retryAfterSeconds * 1000);
        return this.request({ ...req, _retried429: true });
      }
      throw apiErr;
    }

    if (!rawResponse && parsedBody && typeof parsedBody === 'object' && 'success' in parsedBody && parsedBody.success === false && !allowEnvelopeFailure) {
      throw parseApiError(response.status, parsedBody, response.headers, requiredPermission);
    }

    if (includeMeta) {
      return {
        body: parsedBody,
        status: response.status,
        headers: response.headers,
        headersReceivedAt
      };
    }

    return parsedBody;
  }

  // ---------------------------------------------------------------------------
  // Public Endpoints (9)
  // ---------------------------------------------------------------------------

  async getExchangeInfo({ forceRefresh = false } = {}) {
    const now = this.nowFn();
    if (!forceRefresh && this.exchangeInfoCache && now - this.exchangeInfoCachedAt < EXCHANGE_INFO_CACHE_MS) {
      return this.exchangeInfoCache;
    }
    const res = await this.request({
      method: 'GET',
      path: '/api/v2/server/exchangeinfo'
    });
    this.exchangeInfoCache = res;
    this.exchangeInfoCachedAt = now;
    return res;
  }

  async getExchangeInfoWithMeta({ forceRefresh = false } = {}) {
    const now = this.nowFn();
    if (!forceRefresh && this.exchangeInfoCache && now - this.exchangeInfoCachedAt < EXCHANGE_INFO_CACHE_MS) {
      const serverTime = this.exchangeInfoCache?.data?.serverTime ?? null;
      return {
        info: this.exchangeInfoCache,
        timing: {
          fromCache: true,
          serverTime,
          cdnAgeSeconds: null,
          cfCacheStatus: null,
          adjustedServerTimeMs: null,
          localTimeMs: now,
          estimatedClockSkewMs: null,
          uncertaintyMs: null,
          roundTripMs: 0,
          interpretation: 'cached response (skipped live clock check)'
        }
      };
    }

    const t0 = this.nowFn();
    const res = await this.request({
      method: 'GET',
      path: '/api/v2/server/exchangeinfo',
      includeMeta: true
    });
    const t1 = res.headersReceivedAt ?? this.nowFn();
    this.exchangeInfoCache = res.body;
    this.exchangeInfoCachedAt = t0;

    const getHeader = (name) => {
      if (!res.headers) return null;
      if (typeof res.headers.get === 'function') return res.headers.get(name);
      const lower = name.toLowerCase();
      for (const [k, v] of Object.entries(res.headers)) {
        if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
      }
      return null;
    };

    const serverTime = res.body?.data?.serverTime ?? null;
    const ageRaw = getHeader('age');
    const ageNum = ageRaw !== null && ageRaw !== '' ? Number(ageRaw) : NaN;
    const cdnAgeSeconds = Number.isFinite(ageNum) && ageNum >= 0 ? Math.trunc(ageNum) : null;
    const cfCacheStatus = getHeader('cf-cache-status');
    const dateRaw = getHeader('date');
    const parsedDate = dateRaw ? Date.parse(dateRaw) : NaN;
    const httpDateMs = Number.isFinite(parsedDate) ? parsedDate : null;

    const adjustedServerTimeMs = serverTime !== null
      ? serverTime + (cdnAgeSeconds ?? 0) * 1000
      : httpDateMs;
    const localMid = Math.round((t0 + t1) / 2);
    const roundTripMs = Math.max(0, t1 - t0);
    const estimatedClockSkewMs = adjustedServerTimeMs !== null ? localMid - adjustedServerTimeMs : null;
    const uncertaintyMs = Math.round(roundTripMs / 2) + (cdnAgeSeconds !== null || serverTime === null ? 1000 : 0);

    let interpretation = 'unavailable';
    if (estimatedClockSkewMs !== null) {
      if (Math.abs(estimatedClockSkewMs) <= uncertaintyMs) {
        interpretation = `within ±${uncertaintyMs}ms of server clock`;
      } else if (estimatedClockSkewMs > 0) {
        interpretation = `local ahead by ${estimatedClockSkewMs}ms (±${uncertaintyMs}ms)`;
      } else {
        interpretation = `local behind by ${Math.abs(estimatedClockSkewMs)}ms (±${uncertaintyMs}ms)`;
      }
    }

    return {
      info: res.body,
      timing: {
        fromCache: false,
        serverTime,
        cdnAgeSeconds,
        cfCacheStatus,
        httpDateMs,
        adjustedServerTimeMs,
        localTimeMs: localMid,
        estimatedClockSkewMs,
        uncertaintyMs,
        roundTripMs,
        interpretation
      }
    };
  }

  async findSymbolInfo(pairSymbol) {
    const cleanPair = assertSafeSymbol(pairSymbol, 'pairSymbol');
    const normalized = normalizePairSymbol(cleanPair);
    const info = await this.getExchangeInfo();
    const symbols = info?.data?.symbols ?? [];
    return symbols.find((s) => normalizePairSymbol(s.name) === normalized) ?? null;
  }

  async getTicker({ pairSymbol } = {}) {
    const cleanPair = cleanParam(pairSymbol);
    const safePair = cleanPair !== undefined ? assertSafeSymbol(cleanPair, 'pairSymbol') : undefined;
    return this.request({
      method: 'GET',
      path: '/api/v2/ticker',
      query: safePair ? { pairSymbol: safePair } : undefined
    });
  }

  async getTickerByCurrency({ symbol } = {}) {
    if (!symbol || typeof symbol !== 'string' || !symbol.trim()) {
      throw new BtcTurkApiError('symbol is required for GET /api/v2/ticker/currency.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    const safeSymbol = assertSafeSymbol(symbol, 'symbol');
    return this.request({
      method: 'GET',
      path: '/api/v2/ticker/currency',
      query: { symbol: safeSymbol }
    });
  }

  async getOrderbook({ pairSymbol, limit } = {}) {
    if (!pairSymbol || typeof pairSymbol !== 'string' || !pairSymbol.trim()) {
      throw new BtcTurkApiError('pairSymbol is required for GET /api/v2/orderbook.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    const safePair = assertSafeSymbol(pairSymbol, 'pairSymbol');
    if (limit !== undefined && limit !== null) {
      const n = Number(limit);
      if (!Number.isSafeInteger(n) || n <= 0 || typeof limit === 'boolean') {
        throw new BtcTurkApiError('limit must be a positive integer (values > 100 are clamped by the API to 100).', {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR'
        });
      }
    }
    return this.request({
      method: 'GET',
      path: '/api/v2/orderbook',
      query: { pairSymbol: safePair, ...(limit !== undefined && limit !== null ? { limit: Number(limit) } : {}) }
    });
  }

  async getTrades({ pairSymbol, last } = {}) {
    if (!pairSymbol || typeof pairSymbol !== 'string' || !pairSymbol.trim()) {
      throw new BtcTurkApiError('pairSymbol is required for GET /api/v2/trades.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    const safePair = assertSafeSymbol(pairSymbol, 'pairSymbol');
    if (last !== undefined && last !== null) {
      const n = Number(last);
      if (!Number.isSafeInteger(n) || n < 1 || n > 50 || typeof last === 'boolean') {
        throw new BtcTurkApiError('last must be an integer between 1 and 50 (values outside 1..50 are rejected by the API).', {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR'
        });
      }
    }
    return this.request({
      method: 'GET',
      path: '/api/v2/trades',
      query: { pairSymbol: safePair, ...(last !== undefined && last !== null ? { last: Number(last) } : {}) }
    });
  }

  async getPairs() {
    this.#assertGlobalPlatform('GET /api/v1/pairs');
    return this.request({
      method: 'GET',
      path: '/api/v1/pairs',
      rawResponse: true
    });
  }

  async getCurrencies() {
    this.#assertGlobalPlatform('GET /api/v1/currencies');
    return this.request({
      method: 'GET',
      path: '/api/v1/currencies',
      rawResponse: true
    });
  }

  async getCurrencyChannels() {
    this.#assertGlobalPlatform('GET /api/v2/currency-channels');
    return this.request({
      method: 'GET',
      path: '/api/v2/currency-channels',
      rawResponse: true
    });
  }

  async getCryptoChannels() {
    this.#assertGlobalPlatform('GET /api/v2/crypto-channels');
    return this.request({
      method: 'GET',
      path: '/api/v2/crypto-channels',
      rawResponse: true
    });
  }

  // ---------------------------------------------------------------------------
  // Private Endpoints (17)
  // ---------------------------------------------------------------------------

  async getBalances({ symbol } = {}) {
    const cleanSym = cleanParam(symbol);
    const safeSymbol = cleanSym !== undefined ? assertSafeSymbol(cleanSym, 'symbol') : undefined;
    return this.request({
      method: 'GET',
      path: '/api/v1/users/balances',
      query: safeSymbol ? { symbol: safeSymbol } : undefined,
      auth: true,
      requiredPermission: 'Total Funds'
    });
  }

  async getTradeTransactions(params = {}) {
    const rawOrderId = cleanParam(params.orderId);
    const orderId = rawOrderId !== undefined ? assertPositiveId(rawOrderId, 'orderId') : undefined;
    const type = cleanParam(params.type);
    const rawSymbol = cleanParam(params.symbol);
    const symbol = rawSymbol !== undefined ? validateSymbolList(rawSymbol, 'symbol') : undefined;
    const rawPair = cleanParam(params.pairSymbol);
    const pairSymbol = rawPair !== undefined ? assertSafeSymbol(rawPair, 'pairSymbol') : undefined;
    const startDate = cleanParam(params.startDate);
    const endDate = cleanParam(params.endDate);

    if (orderId !== undefined) {
      if (type !== undefined || symbol !== undefined || pairSymbol !== undefined || startDate !== undefined || endDate !== undefined) {
        throw new BtcTurkApiError(
          'orderId must be sent alone on GET /api/v1/users/transactions/trade (cannot combine with type, symbol, pairSymbol, startDate, or endDate).',
          { status: 400, source: 'local', code: 1038, apiMessage: 'INVALID_REQUEST_ERROR' }
        );
      }
    }
    if (symbol !== undefined && pairSymbol !== undefined) {
      throw new BtcTurkApiError(
        'Cannot combine symbol and pairSymbol on GET /api/v1/users/transactions/trade.',
        { status: 400, source: 'local', code: 1038, apiMessage: 'INVALID_REQUEST_ERROR' }
      );
    }
    if (startDate !== undefined && endDate !== undefined && Number(startDate) > Number(endDate)) {
      throw new BtcTurkApiError('startDate cannot be after endDate.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    return this.request({
      method: 'GET',
      path: '/api/v1/users/transactions/trade',
      query: { orderId, type, symbol, pairSymbol, startDate, endDate },
      auth: true,
      requiredPermission: 'Account'
    });
  }

  async getCryptoTransactions(params = {}) {
    const type = cleanParam(params.type);
    const rawSymbol = cleanParam(params.symbol);
    const symbol = rawSymbol !== undefined ? validateSymbolList(rawSymbol, 'symbol') : undefined;
    const startDate = cleanParam(params.startDate);
    const endDate = cleanParam(params.endDate);

    if (startDate !== undefined && endDate !== undefined && Number(startDate) > Number(endDate)) {
      throw new BtcTurkApiError('startDate cannot be after endDate.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    return this.request({
      method: 'GET',
      path: '/api/v1/users/transactions/crypto',
      query: { type, symbol, startDate, endDate },
      auth: true,
      requiredPermission: 'Account'
    });
  }

  async getTradeVolumes({ startDate, endDate, pairId } = {}) {
    if (!startDate || !endDate || typeof startDate !== 'string' || typeof endDate !== 'string') {
      throw new BtcTurkApiError('startDate and endDate (ISO-8601) are required for GET /api/v1/volumes.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (CONTROL_CHAR_REGEX.test(startDate) || CONTROL_CHAR_REGEX.test(endDate) || startDate.length > 64 || endDate.length > 64) {
      throw new BtcTurkApiError('startDate and endDate must be valid ISO-8601 date/time strings.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    const startMs = Date.parse(startDate);
    const endMs = Date.parse(endDate);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      throw new BtcTurkApiError('startDate and endDate must be valid ISO-8601 date/time strings.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (startMs < MIN_VOLUME_DATE_MS || endMs < MIN_VOLUME_DATE_MS) {
      throw new BtcTurkApiError('Both startDate and endDate must be on or after 2009-01-09.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (startMs > endMs) {
      throw new BtcTurkApiError('startDate must not be after endDate.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (endMs - startMs > THIRTY_DAYS_MS) {
      throw new BtcTurkApiError('GET /api/v1/volumes range must be 30 days or less.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    const cleanPairId = cleanParam(pairId);
    const safePairId = cleanPairId !== undefined ? assertPositiveId(cleanPairId, 'pairId') : undefined;
    return this.request({
      method: 'GET',
      path: '/api/v1/volumes',
      query: { startDate: startDate.trim(), endDate: endDate.trim(), pairId: safePairId },
      auth: true,
      requiredPermission: 'Account',
      rawResponse: true
    });
  }

  async getOpenOrders({ pairSymbol } = {}) {
    const cleanPair = cleanParam(pairSymbol);
    const safePair = cleanPair !== undefined ? assertSafeSymbol(cleanPair, 'pairSymbol') : undefined;
    return this.request({
      method: 'GET',
      path: '/api/v1/openOrders',
      query: safePair ? { pairSymbol: safePair } : undefined,
      auth: true,
      requiredPermission: 'Trade'
    });
  }

  async getAllOrders({ pairSymbol, orderId, startTime, endTime, page, limit } = {}) {
    if (!pairSymbol || typeof pairSymbol !== 'string' || !pairSymbol.trim()) {
      throw new BtcTurkApiError('pairSymbol is required for GET /api/v1/allOrders.', {
        status: 400,
        source: 'local',
        code: 1079,
        apiMessage: 'PAIR_SYMBOL_IS_NECESSARY'
      });
    }
    const safePair = assertSafeSymbol(pairSymbol, 'pairSymbol');
    const cleanOrderId = cleanParam(orderId);
    const safeOrderId = cleanOrderId !== undefined ? assertPositiveId(cleanOrderId, 'orderId') : undefined;
    if (limit !== undefined && limit !== null) {
      const n = Number(limit);
      if (!Number.isSafeInteger(n) || n < 1 || n > 50 || typeof limit === 'boolean') {
        throw new BtcTurkApiError('limit must be an integer between 1 and 50.', {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR'
        });
      }
    }
    if (page !== undefined && page !== null) {
      const p = Number(page);
      if (!Number.isSafeInteger(p) || p < 0 || typeof page === 'boolean') {
        throw new BtcTurkApiError('page must be a zero-based non-negative integer.', {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR'
        });
      }
    }
    return this.request({
      method: 'GET',
      path: '/api/v1/allOrders',
      query: { pairSymbol: safePair, orderId: safeOrderId, startTime, endTime, page, limit },
      auth: true,
      requiredPermission: 'Trade'
    });
  }

  async getOrder({ orderId } = {}) {
    const id = assertPositiveId(orderId, 'orderId');
    const seg = encodeSafePathSegment(id, 'orderId');
    return this.request({
      method: 'GET',
      path: `/api/v1/order/${seg}`,
      auth: true,
      requiredPermission: 'Trade'
    });
  }

  async submitOrder({ quantity, price, stopPrice, newOrderClientId, orderMethod, orderType, pairSymbol } = {}) {
    validateOrderInput(
      { quantity, price, stopPrice, newOrderClientId, orderMethod, orderType, pairSymbol },
      null,
      { platform: this.platform }
    );
    const safePair = assertSafeSymbol(pairSymbol, 'pairSymbol');
    const clientOrderId = (typeof newOrderClientId === 'string' && newOrderClientId.trim())
      ? newOrderClientId.trim()
      : randomUUID();
    const method = String(orderMethod).trim().toLowerCase();
    const type = String(orderType).trim().toLowerCase();
    const needsLimitPrice = method === 'limit' || method === 'stoplimit';
    const isStopMethod = method === 'stoplimit' || method === 'stopmarket';

    const body = {
      quantity: normalizeDecimalString(quantity),
      ...(needsLimitPrice ? { price: normalizeDecimalString(price) } : {}),
      ...(isStopMethod ? { stopPrice: normalizeDecimalString(stopPrice) } : {}),
      newOrderClientId: clientOrderId,
      orderMethod: method,
      orderType: type,
      pairSymbol: safePair
    };

    try {
      const res = await this.request({
        method: 'POST',
        path: '/api/v1/order',
        body,
        auth: true,
        requiredPermission: 'Trade'
      });
      return {
        ...res,
        submittedClientOrderId: clientOrderId
      };
    } catch (err) {
      throw attachIdempotencyOnError(
        err,
        'newOrderClientId',
        clientOrderId,
        `To avoid duplicate orders, check btcturk_get_open_orders or btcturk_get_all_orders for orderClientId "${clientOrderId}" before creating a new order, or retry with the exact same newOrderClientId.`
      );
    }
  }

  async cancelOrder({ id } = {}) {
    const orderId = assertPositiveId(id, 'id');
    const seg = encodeSafePathSegment(orderId, 'id');
    return this.request({
      method: 'DELETE',
      path: `/api/v1/order/${seg}`,
      auth: true,
      requiredPermission: 'Trade'
    });
  }

  async cancelMultipleOrders({ ids } = {}) {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) {
      throw new BtcTurkApiError('ids must be a non-empty array of order ids (max 500).', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    const cleanIds = ids.map((id) => assertPositiveId(id, 'id'));
    // Multi-cancel returns HTTP 200 with success: false and data.uncancelledOrders on partial failure.
    return this.request({
      method: 'DELETE',
      path: '/api/v1/order',
      body: { id: cleanIds },
      auth: true,
      requiredPermission: 'Trade',
      allowEnvelopeFailure: true
    });
  }

  async listCryptoDepositAddresses({ currencyChannelId } = {}) {
    const channelId = assertPositiveId(currencyChannelId, 'currencyChannelId');
    return this.request({
      method: 'GET',
      path: '/api/v1/crypto-deposit-addresses',
      query: { currencyChannelId: channelId },
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  async getCryptoDepositAddress({ id } = {}) {
    const addrId = assertPositiveId(id, 'id');
    const seg = encodeSafePathSegment(addrId, 'id');
    return this.request({
      method: 'GET',
      path: `/api/v1/crypto-deposit-addresses/${seg}`,
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  async listCryptoWithdrawalAddresses({ currencySymbol, cryptoChannelId, page, pageSize, orderBy, order } = {}) {
    let safeCurrencySymbol;
    if (currencySymbol !== undefined && currencySymbol !== null && currencySymbol !== '') {
      if (typeof currencySymbol !== 'string' || currencySymbol.trim().length > 10) {
        throw new BtcTurkApiError('currencySymbol max length is 10.', {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR'
        });
      }
      safeCurrencySymbol = assertSafeSymbol(currencySymbol, 'currencySymbol', 10);
    }
    const cleanChannelId = cleanParam(cryptoChannelId);
    const safeChannelId = cleanChannelId !== undefined ? assertPositiveId(cleanChannelId, 'cryptoChannelId') : undefined;
    if (page !== undefined && page !== null) {
      const p = Number(page);
      if (!Number.isSafeInteger(p) || p < 1 || typeof page === 'boolean') {
        throw new BtcTurkApiError('page must be an integer >= 1.', {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR'
        });
      }
    }
    if (pageSize !== undefined && pageSize !== null) {
      const ps = Number(pageSize);
      if (!Number.isSafeInteger(ps) || ps < 1 || ps > 100 || typeof pageSize === 'boolean') {
        throw new BtcTurkApiError('pageSize must be between 1 and 100.', {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR'
        });
      }
    }
    if (orderBy !== undefined && orderBy !== null && String(orderBy).toLowerCase() !== 'id') {
      throw new BtcTurkApiError('orderBy only accepts "Id".', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (order !== undefined && order !== null && order !== 'Asc' && order !== 'Desc') {
      throw new BtcTurkApiError('order must be "Asc" or "Desc".', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    return this.request({
      method: 'GET',
      path: '/api/v1/crypto-withdrawal-addresses',
      query: {
        currencySymbol: safeCurrencySymbol,
        cryptoChannelId: safeChannelId,
        page,
        pageSize,
        orderBy,
        order
      },
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  async getCryptoWithdrawalAddress({ id } = {}) {
    const addrId = assertPositiveId(id, 'id');
    const seg = encodeSafePathSegment(addrId, 'id');
    return this.request({
      method: 'GET',
      path: `/api/v1/crypto-withdrawal-addresses/${seg}`,
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  async createCryptoWithdrawal({ asset, amount, address, addressTag, uniqueTransactionId } = {}) {
    validateWithdrawalInput({ asset, amount, address, addressTag, uniqueTransactionId });
    const safeAsset = assertSafeSymbol(asset, 'asset', 40);
    const txId = (typeof uniqueTransactionId === 'string' && uniqueTransactionId.trim())
      ? uniqueTransactionId.trim()
      : randomUUID();
    const body = {
      asset: safeAsset,
      amount: normalizeDecimalString(amount),
      address: address.trim(),
      ...(addressTag !== undefined && addressTag !== null && addressTag !== '' ? { addressTag } : {}),
      uniqueTransactionId: txId
    };
    try {
      const res = await this.request({
        method: 'POST',
        path: '/api/v1/crypto-withdrawals',
        body,
        auth: true,
        requiredPermission: 'Crypto Asset Withdrawal'
      });
      return {
        ...res,
        submittedUniqueTransactionId: txId
      };
    } catch (err) {
      throw attachIdempotencyOnError(
        err,
        'uniqueTransactionId',
        txId,
        `Check btcturk_list_crypto_withdrawals with uniqueTransactionId "${txId}" before retrying.`
      );
    }
  }

  async listCryptoWithdrawals({ uniqueTransactionId } = {}) {
    if (!uniqueTransactionId || typeof uniqueTransactionId !== 'string' || !uniqueTransactionId.trim()) {
      throw new BtcTurkApiError('uniqueTransactionId (GUID) is required for GET /api/v1/crypto-withdrawals.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    encodeSafePathSegment(uniqueTransactionId, 'uniqueTransactionId');
    return this.request({
      method: 'GET',
      path: '/api/v1/crypto-withdrawals',
      query: { uniqueTransactionId: uniqueTransactionId.trim() },
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  async getCryptoWithdrawal({ id } = {}) {
    const withdrawalId = assertPositiveId(id, 'id');
    const seg = encodeSafePathSegment(withdrawalId, 'id');
    return this.request({
      method: 'GET',
      path: `/api/v1/crypto-withdrawals/${seg}`,
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  // ---------------------------------------------------------------------------
  // BtcTurk Kripto Exclusive Endpoints (6)
  // ---------------------------------------------------------------------------

  async getKlines({ symbol, resolution, from, to } = {}) {
    this.#assertKriptoPlatform('GET /v1/klines/history');
    if (!symbol || typeof symbol !== 'string' || !symbol.trim()) {
      throw new BtcTurkApiError('symbol is required for GET /v1/klines/history.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    const safeSymbol = assertSafeSymbol(symbol, 'symbol');
    const rawRes = typeof resolution === 'number' ? String(resolution) : typeof resolution === 'string' ? resolution.trim() : '';
    if (!VALID_KLINE_RESOLUTIONS.has(rawRes)) {
      throw new BtcTurkApiError(
        `resolution must be one of: ${[...VALID_KLINE_RESOLUTIONS].join(', ')}.`,
        { status: 400, source: 'local', code: 1038, apiMessage: 'INVALID_REQUEST_ERROR' }
      );
    }
    const fromSec = this.#assertUnixSeconds(from, 'from');
    const toSec = this.#assertUnixSeconds(to, 'to');
    if (fromSec > toSec) {
      throw new BtcTurkApiError('from cannot be after to.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    return this.request({
      method: 'GET',
      baseUrl: this.config.graphBaseUrl,
      path: '/v1/klines/history',
      query: { symbol: safeSymbol, resolution: rawRes, from: fromSec, to: toSec },
      rawResponse: true
    });
  }

  async getOhlc({ pair, from, to } = {}) {
    this.#assertKriptoPlatform('GET /v1/ohlcs');
    if (!pair || typeof pair !== 'string' || !pair.trim()) {
      throw new BtcTurkApiError('pair is required for GET /v1/ohlcs.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    const safePair = assertSafeSymbol(pair, 'pair');
    const fromSec = from !== undefined && from !== null ? this.#assertUnixSeconds(from, 'from') : undefined;
    const toSec = to !== undefined && to !== null ? this.#assertUnixSeconds(to, 'to') : undefined;
    if (fromSec !== undefined && toSec !== undefined && fromSec > toSec) {
      throw new BtcTurkApiError('from cannot be after to.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    return this.request({
      method: 'GET',
      baseUrl: this.config.graphBaseUrl,
      path: '/v1/ohlcs',
      query: { pair: safePair, from: fromSec, to: toSec },
      rawResponse: true
    });
  }

  async getFiatTransactions(params = {}) {
    this.#assertKriptoPlatform('GET /api/v1/users/transactions/fiat');
    const rawTypes = cleanParam(params.balanceTypes);
    let balanceTypes;
    if (rawTypes !== undefined) {
      const list = Array.isArray(rawTypes) ? rawTypes : [rawTypes];
      balanceTypes = list.map((t) => {
        const lower = String(t).trim().toLowerCase();
        if (!VALID_FIAT_BALANCE_TYPES.has(lower)) {
          throw new BtcTurkApiError('balanceTypes entries must be "deposit" or "withdrawal".', {
            status: 400,
            source: 'local',
            code: 1038,
            apiMessage: 'INVALID_REQUEST_ERROR'
          });
        }
        return lower;
      });
    }
    const rawSymbols = cleanParam(params.currencySymbols);
    const currencySymbols = rawSymbols !== undefined ? validateSymbolList(rawSymbols, 'currencySymbols') : undefined;
    const startDate = cleanParam(params.startDate);
    const endDate = cleanParam(params.endDate);
    if (startDate !== undefined && endDate !== undefined && Number(startDate) > Number(endDate)) {
      throw new BtcTurkApiError('startDate cannot be after endDate.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    return this.request({
      method: 'GET',
      path: '/api/v1/users/transactions/fiat',
      query: { balanceTypes, currencySymbols, startDate, endDate },
      auth: true,
      requiredPermission: 'Account'
    });
  }

  async getExchanges() {
    this.#assertKriptoPlatform('GET /api/v1/exchanges');
    return this.request({
      method: 'GET',
      path: '/api/v1/exchanges'
    });
  }

  async listCryptoDepositDeclarations(params = {}) {
    this.#assertKriptoPlatform('GET /api/v1/crypto-deposit-declarations');
    const rawSymbol = cleanParam(params.currencySymbol);
    const currencySymbol = rawSymbol !== undefined ? assertSafeSymbol(rawSymbol, 'currencySymbol', 10) : undefined;
    const rawStatus = cleanParam(params.status);
    let status;
    if (rawStatus !== undefined) {
      const list = Array.isArray(rawStatus) ? rawStatus : [rawStatus];
      status = list.map((s) => {
        const str = String(s).trim();
        if (!VALID_DECLARATION_STATUSES.has(str)) {
          throw new BtcTurkApiError(
            `status entries must be one of: ${[...VALID_DECLARATION_STATUSES].join(', ')}.`,
            { status: 400, source: 'local', code: 1038, apiMessage: 'INVALID_REQUEST_ERROR' }
          );
        }
        return str;
      });
    }
    if (params.page !== undefined && params.page !== null) {
      const p = Number(params.page);
      if (!Number.isSafeInteger(p) || p < 1 || typeof params.page === 'boolean') {
        throw new BtcTurkApiError('page must be an integer >= 1.', {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR'
        });
      }
    }
    if (params.pageSize !== undefined && params.pageSize !== null) {
      const ps = Number(params.pageSize);
      if (!Number.isSafeInteger(ps) || ps < 1 || ps > 100 || typeof params.pageSize === 'boolean') {
        throw new BtcTurkApiError('pageSize must be between 1 and 100.', {
          status: 400,
          source: 'local',
          code: 1038,
          apiMessage: 'INVALID_REQUEST_ERROR'
        });
      }
    }
    const rawOrderBy = cleanParam(params.orderBy);
    const orderBy = rawOrderBy !== undefined ? assertSafeSymbol(rawOrderBy, 'orderBy', 32) : undefined;

    return this.request({
      method: 'GET',
      path: '/api/v1/crypto-deposit-declarations',
      query: {
        currencySymbol,
        status,
        page: params.page,
        pageSize: params.pageSize,
        orderBy
      },
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  async confirmCryptoDepositDeclaration(input = {}) {
    this.#assertKriptoPlatform('POST /api/v1/crypto-deposit-declarations/confirm');
    const body = validateDepositDeclarationInput(input);
    return this.request({
      method: 'POST',
      path: '/api/v1/crypto-deposit-declarations/confirm',
      body,
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal'
    });
  }
}

export { BtcTurkClient as BtcTurkGlobalClient };
