import { createHmac } from 'node:crypto';

const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const BASE64_SECRET_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function validateApiKey(apiKey) {
  if (!apiKey || typeof apiKey !== 'string') {
    throw new Error('BTCTURK_API_KEY is required for Authentication V1 signing.');
  }
  if (CONTROL_CHAR_REGEX.test(apiKey)) {
    throw new Error('BTCTURK_API_KEY must not contain control characters or newlines.');
  }
  const cleanKey = apiKey.trim();
  if (!cleanKey || /\s/.test(cleanKey)) {
    throw new Error('BTCTURK_API_KEY must be a non-empty string without whitespace.');
  }
  return cleanKey;
}

function decodeApiSecret(apiSecret) {
  if (!apiSecret || typeof apiSecret !== 'string') {
    throw new Error('BTCTURK_API_SECRET is required for Authentication V1 signing.');
  }
  if (CONTROL_CHAR_REGEX.test(apiSecret)) {
    throw new Error('BTCTURK_API_SECRET must not contain control characters or newlines.');
  }
  const cleanSecret = apiSecret.trim();
  if (!cleanSecret || !BASE64_SECRET_REGEX.test(cleanSecret)) {
    throw new Error('BTCTURK_API_SECRET must be a valid non-empty Base64 string.');
  }
  const secretBytes = Buffer.from(cleanSecret, 'base64');
  if (secretBytes.length === 0 || secretBytes.toString('base64') !== cleanSecret) {
    throw new Error('BTCTURK_API_SECRET must decode cleanly from canonical Base64.');
  }
  return secretBytes;
}

function normalizeStamp(stamp) {
  if (typeof stamp === 'number') {
    if (!Number.isSafeInteger(stamp) || stamp <= 0) {
      throw new Error('X-Stamp must be a positive safe integer millisecond timestamp.');
    }
    return String(stamp);
  }
  if (typeof stamp === 'string') {
    if (CONTROL_CHAR_REGEX.test(stamp)) {
      throw new Error('X-Stamp must not contain control characters.');
    }
    const trimmed = stamp.trim();
    if (!/^[1-9]\d{0,15}$/.test(trimmed)) {
      throw new Error('X-Stamp must be a positive integer millisecond timestamp.');
    }
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new Error('X-Stamp must be a positive safe integer millisecond timestamp.');
    }
    return trimmed;
  }
  throw new Error('X-Stamp must be a positive integer millisecond timestamp.');
}

/**
 * Normalizes X-Nonce backward tolerance in milliseconds per Authentication V1 docs:
 * - If omitted or <= 0, omit header (server defaults to 5000ms)
 * - Values above 60000ms are clamped down to 60000ms
 * @param {unknown} nonceMs
 * @returns {number | undefined}
 */
export function normalizeNonceMs(nonceMs) {
  if (nonceMs === undefined || nonceMs === null || nonceMs === '') {
    return undefined;
  }
  if (typeof nonceMs !== 'number' && typeof nonceMs !== 'string') {
    return undefined;
  }
  if (typeof nonceMs === 'string' && !nonceMs.trim()) {
    return undefined;
  }
  const num = Number(nonceMs);
  if (!Number.isFinite(num) || num <= 0) {
    return undefined;
  }
  const truncated = Math.trunc(num);
  if (truncated <= 0) {
    return undefined;
  }
  return Math.min(truncated, 60000);
}

/**
 * Generates strictly monotonically increasing Unix millisecond timestamps so no two
 * requests share the same (publicKey, X-Stamp) pair, preventing 401 Invalid Signature.
 * @param {() => number} [nowFn]
 * @returns {() => number}
 */
export function createStampGenerator(nowFn = () => Date.now()) {
  let lastStamp = 0;
  return function nextStamp() {
    const rawNow = nowFn();
    const now = Math.trunc(rawNow);
    if (!Number.isFinite(now) || now < 0) {
      throw new Error('Clock function returned an invalid timestamp for X-Stamp generation.');
    }
    const stamp = now > lastStamp ? now : lastStamp + 1;
    lastStamp = stamp;
    return stamp;
  };
}

export const defaultStampGenerator = createStampGenerator();

/**
 * Computes the BtcTurk Global Authentication V1 HMAC-SHA256 signature:
 * Base64(HMAC_SHA256(key = Base64Decode(apiSecret), message = UTF8(apiKey + stamp))).
 *
 * @param {string} apiKey
 * @param {string} apiSecret
 * @param {number | string} stamp
 * @returns {string}
 */
export function computeSignature(apiKey, apiSecret, stamp) {
  const cleanKey = validateApiKey(apiKey);
  const secretBytes = decodeApiSecret(apiSecret);
  const stampStr = normalizeStamp(stamp);
  const message = `${cleanKey}${stampStr}`;
  return createHmac('sha256', secretBytes).update(message, 'utf8').digest('base64');
}

/**
 * Builds Authentication V1 HTTP headers (`X-PCK`, `X-Stamp`, `X-Signature`, optional `X-Nonce`).
 * @param {{ apiKey: string, apiSecret: string, stamp: number | string, nonceMs?: number }} params
 * @returns {Record<string, string>}
 */
export function buildAuthHeaders({ apiKey, apiSecret, stamp, nonceMs }) {
  const cleanKey = validateApiKey(apiKey);
  const stampStr = normalizeStamp(stamp);
  const signature = computeSignature(cleanKey, apiSecret, stampStr);
  const headers = {
    'X-PCK': cleanKey,
    'X-Stamp': stampStr,
    'X-Signature': signature
  };
  const normalizedNonce = normalizeNonceMs(nonceMs);
  if (normalizedNonce !== undefined) {
    headers['X-Nonce'] = String(normalizedNonce);
  }
  return headers;
}

/**
 * Builds the WebSocket HMAC login frame `[114, { type: 114, publicKey, timestamp, signature, nonce? }]`.
 * @param {{ apiKey: string, apiSecret: string, stamp: number | string, nonceMs?: number }} params
 * @returns {[114, { type: 114, publicKey: string, timestamp: number, signature: string, nonce?: number }]}
 */
export function buildWsAuthMessage({ apiKey, apiSecret, stamp, nonceMs }) {
  const cleanKey = validateApiKey(apiKey);
  const stampStr = normalizeStamp(stamp);
  const signature = computeSignature(cleanKey, apiSecret, stampStr);
  const normalizedNonce = normalizeNonceMs(nonceMs);
  const payload = {
    type: 114,
    publicKey: cleanKey,
    timestamp: Number(stampStr),
    ...(normalizedNonce !== undefined ? { nonce: normalizedNonce } : {}),
    signature
  };
  return [114, payload];
}
