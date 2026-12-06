import { createHmac } from 'node:crypto';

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
  const num = Number(nonceMs);
  if (!Number.isFinite(num) || num <= 0) {
    return undefined;
  }
  return Math.min(Math.trunc(num), 60000);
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
    const now = Math.trunc(nowFn());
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
  if (!apiKey || typeof apiKey !== 'string') {
    throw new Error('BTCTURK_API_KEY is required for Authentication V1 signing.');
  }
  if (!apiSecret || typeof apiSecret !== 'string') {
    throw new Error('BTCTURK_API_SECRET is required for Authentication V1 signing.');
  }
  const secretBytes = Buffer.from(apiSecret.trim(), 'base64');
  if (secretBytes.length === 0) {
    throw new Error('BTCTURK_API_SECRET must be a valid non-empty Base64 string.');
  }
  const message = `${apiKey.trim()}${String(stamp)}`;
  return createHmac('sha256', secretBytes).update(message, 'utf8').digest('base64');
}

/**
 * Builds Authentication V1 HTTP headers (`X-PCK`, `X-Stamp`, `X-Signature`, optional `X-Nonce`).
 * @param {{ apiKey: string, apiSecret: string, stamp: number | string, nonceMs?: number }} params
 * @returns {Record<string, string>}
 */
export function buildAuthHeaders({ apiKey, apiSecret, stamp, nonceMs }) {
  const signature = computeSignature(apiKey, apiSecret, stamp);
  const headers = {
    'X-PCK': apiKey.trim(),
    'X-Stamp': String(stamp),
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
  const signature = computeSignature(apiKey, apiSecret, stamp);
  const normalizedNonce = normalizeNonceMs(nonceMs);
  const payload = {
    type: 114,
    publicKey: apiKey.trim(),
    timestamp: Number(stamp),
    ...(normalizedNonce !== undefined ? { nonce: normalizedNonce } : {}),
    signature
  };
  return [114, payload];
}
