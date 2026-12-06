import { randomUUID } from 'node:crypto';
import { buildAuthHeaders, createStampGenerator, defaultStampGenerator } from './auth.mjs';
import { BtcTurkApiError, parseApiError } from './errors.mjs';
import { SlidingWindowRateLimiter } from './rate-limiter.mjs';
import { normalizeDecimalString, normalizePairSymbol, validateWithdrawalInput } from './validation.mjs';

const EXCHANGE_INFO_CACHE_MS = 30_000;
const MIN_VOLUME_DATE_MS = Date.UTC(2009, 0, 9);
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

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
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num)) {
    throw new BtcTurkApiError(`${name} must be a positive integer.`, {
      status: 400,
      source: 'local',
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }
  return num;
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
 * Complete REST client covering all 9 public and 17 private endpoints of the BtcTurk Global API.
 */
export class BtcTurkGlobalClient {
  /**
   * @param {{
   *   config: ReturnType<import('./config.mjs').loadConfig>,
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
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxGet429RetrySeconds = options.maxGet429RetrySeconds ?? 5;
    this.rateLimiter = options.rateLimiter ?? new SlidingWindowRateLimiter({ nowFn: this.nowFn, sleepFn: this.sleepFn });
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.nextStamp = options.nextStamp ?? (options.nowFn ? createStampGenerator(this.nowFn) : defaultStampGenerator);
    this.exchangeInfoCache = null;
    this.exchangeInfoCachedAt = 0;
  }

  /**
   * Executes a single HTTP request against the BtcTurk Global REST API.
   * Automatically retries once on HTTP 429 for idempotent GET requests when `Retry-After <= maxGet429RetrySeconds`.
   * @param {{
   *   method: 'GET' | 'POST' | 'DELETE',
   *   path: string,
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
      query,
      body,
      auth = false,
      requiredPermission = null,
      rawResponse = false,
      allowEnvelopeFailure = false,
      includeMeta = false,
      _retried429 = false
    } = req;

    const headers = {};
    if (auth) {
      if (this.config.credentialError) {
        throw new BtcTurkApiError(this.config.credentialError, {
          status: 401,
          source: 'local',
          hint: 'Run "node ./bin/install.mjs --configure" or set both BTCTURK_API_KEY and BTCTURK_API_SECRET.'
        });
      }
      if (!this.config.apiKey || !this.config.apiSecret) {
        throw new BtcTurkApiError(
          `Authentication required for ${method} ${path}. Set BTCTURK_API_KEY and BTCTURK_API_SECRET or run "node ./bin/install.mjs --configure".`,
          {
            status: 401,
            source: 'local',
            hint: `Create an API key at https://global.btcturk.com/account/api-access with the "${requiredPermission || 'required'}" permission group.`
          }
        );
      }
    }

    const sendBody = body !== undefined;
    if (sendBody) {
      headers['Content-Type'] = 'application/json';
    }

    const url = `${this.config.restBaseUrl}${path}${serializeQuery(query)}`;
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
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    let response;
    let headersReceivedAt;
    let rawText;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: sendBody ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
      headersReceivedAt = this.nowFn();
      rawText = await response.text();
    } catch (err) {
      const reason = err?.name === 'AbortError' ? `Request timed out after ${this.requestTimeoutMs}ms` : err?.message || String(err);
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
    const normalized = normalizePairSymbol(pairSymbol);
    const info = await this.getExchangeInfo();
    const symbols = info?.data?.symbols ?? [];
    return symbols.find((s) => normalizePairSymbol(s.name) === normalized) ?? null;
  }

  async getTicker({ pairSymbol } = {}) {
    return this.request({
      method: 'GET',
      path: '/api/v2/ticker',
      query: pairSymbol ? { pairSymbol } : undefined
    });
  }

  async getTickerByCurrency({ symbol }) {
    if (!symbol || typeof symbol !== 'string' || !symbol.trim()) {
      throw new BtcTurkApiError('symbol is required for GET /api/v2/ticker/currency.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    return this.request({
      method: 'GET',
      path: '/api/v2/ticker/currency',
      query: { symbol: symbol.trim() }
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
    if (limit !== undefined && limit !== null) {
      const n = Number(limit);
      if (!Number.isInteger(n) || n <= 0) {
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
      query: { pairSymbol: pairSymbol.trim(), ...(limit !== undefined ? { limit } : {}) }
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
    if (last !== undefined && last !== null) {
      const n = Number(last);
      if (!Number.isInteger(n) || n < 1 || n > 50) {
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
      query: { pairSymbol: pairSymbol.trim(), ...(last !== undefined ? { last } : {}) }
    });
  }

  async getPairs() {
    return this.request({
      method: 'GET',
      path: '/api/v1/pairs',
      rawResponse: true
    });
  }

  async getCurrencies() {
    return this.request({
      method: 'GET',
      path: '/api/v1/currencies',
      rawResponse: true
    });
  }

  async getCurrencyChannels() {
    return this.request({
      method: 'GET',
      path: '/api/v2/currency-channels',
      rawResponse: true
    });
  }

  async getCryptoChannels() {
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
    return this.request({
      method: 'GET',
      path: '/api/v1/users/balances',
      query: symbol ? { symbol: symbol.trim() } : undefined,
      auth: true,
      requiredPermission: 'Total Funds'
    });
  }

  async getTradeTransactions(params = {}) {
    const orderId = cleanParam(params.orderId);
    const type = cleanParam(params.type);
    const symbol = cleanParam(params.symbol);
    const pairSymbol = cleanParam(params.pairSymbol);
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
    const symbol = cleanParam(params.symbol);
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
    if (!startDate || !endDate) {
      throw new BtcTurkApiError('startDate and endDate (ISO-8601) are required for GET /api/v1/volumes.', {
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
    return this.request({
      method: 'GET',
      path: '/api/v1/volumes',
      query: { startDate, endDate, pairId },
      auth: true,
      requiredPermission: 'Account',
      rawResponse: true
    });
  }

  async getOpenOrders({ pairSymbol } = {}) {
    return this.request({
      method: 'GET',
      path: '/api/v1/openOrders',
      query: pairSymbol ? { pairSymbol: pairSymbol.trim() } : undefined,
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
    if (limit !== undefined && limit !== null) {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1 || n > 50) {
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
      if (!Number.isInteger(p) || p < 0) {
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
      query: { pairSymbol: pairSymbol.trim(), orderId, startTime, endTime, page, limit },
      auth: true,
      requiredPermission: 'Trade'
    });
  }

  async getOrder({ orderId }) {
    const id = assertPositiveId(orderId, 'orderId');
    return this.request({
      method: 'GET',
      path: `/api/v1/order/${id}`,
      auth: true,
      requiredPermission: 'Trade'
    });
  }

  async submitOrder({ quantity, price, newOrderClientId, orderMethod, orderType, pairSymbol }) {
    const clientOrderId = (typeof newOrderClientId === 'string' && newOrderClientId.trim())
      ? newOrderClientId.trim()
      : randomUUID();
    const method = String(orderMethod).trim().toLowerCase();
    const type = String(orderType).trim().toLowerCase();

    const body = {
      quantity: normalizeDecimalString(quantity),
      ...(method === 'limit' ? { price: normalizeDecimalString(price) } : {}),
      newOrderClientId: clientOrderId,
      orderMethod: method,
      orderType: type,
      pairSymbol: pairSymbol.trim()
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

  async cancelOrder({ id }) {
    const orderId = assertPositiveId(id, 'id');
    return this.request({
      method: 'DELETE',
      path: `/api/v1/order/${orderId}`,
      auth: true,
      requiredPermission: 'Trade'
    });
  }

  async cancelMultipleOrders({ ids }) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new BtcTurkApiError('ids must be a non-empty array of order ids.', {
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

  async listCryptoDepositAddresses({ currencyChannelId }) {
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

  async getCryptoDepositAddress({ id }) {
    const addrId = assertPositiveId(id, 'id');
    return this.request({
      method: 'GET',
      path: `/api/v1/crypto-deposit-addresses/${addrId}`,
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  async listCryptoWithdrawalAddresses({ currencySymbol, cryptoChannelId, page, pageSize, orderBy, order } = {}) {
    if (currencySymbol !== undefined && String(currencySymbol).length > 10) {
      throw new BtcTurkApiError('currencySymbol max length is 10.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (pageSize !== undefined && (Number(pageSize) < 1 || Number(pageSize) > 100)) {
      throw new BtcTurkApiError('pageSize must be between 1 and 100.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (orderBy !== undefined && String(orderBy).toLowerCase() !== 'id') {
      throw new BtcTurkApiError('orderBy only accepts "Id".', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    if (order !== undefined && order !== 'Asc' && order !== 'Desc') {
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
      query: { currencySymbol, cryptoChannelId, page, pageSize, orderBy, order },
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  async getCryptoWithdrawalAddress({ id }) {
    const addrId = assertPositiveId(id, 'id');
    return this.request({
      method: 'GET',
      path: `/api/v1/crypto-withdrawal-addresses/${addrId}`,
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  async createCryptoWithdrawal({ asset, amount, address, addressTag, uniqueTransactionId }) {
    validateWithdrawalInput({ asset, amount, address, addressTag, uniqueTransactionId });
    const txId = (typeof uniqueTransactionId === 'string' && uniqueTransactionId.trim())
      ? uniqueTransactionId.trim()
      : randomUUID();
    const body = {
      asset: asset.trim(),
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

  async listCryptoWithdrawals({ uniqueTransactionId }) {
    if (!uniqueTransactionId || typeof uniqueTransactionId !== 'string' || !uniqueTransactionId.trim()) {
      throw new BtcTurkApiError('uniqueTransactionId (GUID) is required for GET /api/v1/crypto-withdrawals.', {
        status: 400,
        source: 'local',
        code: 1038,
        apiMessage: 'INVALID_REQUEST_ERROR'
      });
    }
    return this.request({
      method: 'GET',
      path: '/api/v1/crypto-withdrawals',
      query: { uniqueTransactionId: uniqueTransactionId.trim() },
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }

  async getCryptoWithdrawal({ id }) {
    const withdrawalId = assertPositiveId(id, 'id');
    return this.request({
      method: 'GET',
      path: `/api/v1/crypto-withdrawals/${withdrawalId}`,
      auth: true,
      requiredPermission: 'Crypto Asset Withdrawal',
      rawResponse: true
    });
  }
}
