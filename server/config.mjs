import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultKeychain } from './keychain.mjs';

export const DEFAULT_REST_BASE_URL = 'https://api.global.btcturk.com';
export const DEFAULT_WS_URL = 'wss://ws.global.btcturk.com';

/**
 * Returns the default path for locally stored BtcTurk Global API credentials.
 * @param {string} [homeDir]
 * @returns {string}
 */
export function getDefaultCredentialsPath(homeDir = os.homedir()) {
  return path.join(homeDir, '.config', 'btcturk-global', 'credentials.json');
}

/**
 * Treats empty strings or unresolved client template placeholders (e.g. `${VAR}` or `${user_config.key}`)
 * as unset so config loading falls back cleanly to stored credentials or defaults.
 * @param {unknown} value
 * @returns {string}
 */
export function cleanEnvValue(value) {
  if (typeof value !== 'string') {
    return '';
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  if (/^\$\{[^}]+\}$/.test(trimmed) || /^\$[A-Z0-9_]+$/.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function parseOptionalBool(value) {
  const cleaned = cleanEnvValue(typeof value === 'boolean' ? String(value) : value);
  if (!cleaned) {
    return undefined;
  }
  const lower = cleaned.toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') {
    return true;
  }
  if (lower === 'false' || lower === '0' || lower === 'no') {
    return false;
  }
  return undefined;
}

/**
 * Parses `BTCTURK_MAX_ORDER_NOTIONAL`:
 * - Single positive decimal string: `"100"` -> `{ raw: "100", default: "100", byQuote: {} }`
 * - Per-quote CSV map: `"USDT:100,TRY:3500"` or `"USDT:100,*:50"`
 * @param {unknown} raw
 * @returns {{ raw: string, default: string | null, byQuote: Record<string, string> } | null}
 */
export function parseMaxOrderNotional(raw) {
  const cleaned = cleanEnvValue(typeof raw === 'number' ? String(raw) : raw);
  if (!cleaned) {
    return null;
  }
  const decimalPattern = /^\d{1,12}(\.\d{1,16})?$/;
  if (decimalPattern.test(cleaned)) {
    if (Number(cleaned) <= 0) {
      throw new Error('BTCTURK_MAX_ORDER_NOTIONAL must be strictly greater than 0.');
    }
    return { raw: cleaned, default: cleaned, byQuote: {} };
  }

  let defaultCap = null;
  const byQuote = {};
  const parts = cleaned.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    return null;
  }
  for (const part of parts) {
    const sep = part.indexOf(':');
    if (sep <= 0) {
      throw new Error(`Invalid BTCTURK_MAX_ORDER_NOTIONAL entry "${part}". Use e.g. "100" or "USDT:100,TRY:3500".`);
    }
    const quote = part.slice(0, sep).trim().toUpperCase();
    const limit = part.slice(sep + 1).trim();
    if (!decimalPattern.test(limit) || Number(limit) <= 0) {
      throw new Error(`Invalid BTCTURK_MAX_ORDER_NOTIONAL limit "${limit}" for "${quote}".`);
    }
    if (quote === '*' || quote === 'DEFAULT') {
      defaultCap = limit;
    } else {
      byQuote[quote] = limit;
    }
  }
  return { raw: cleaned, default: defaultCap, byQuote };
}

/**
 * Resolves the configured max order notional cap for a specific quote asset (e.g. `USDT`, `TRY`).
 * @param {{ raw: string, default: string | null, byQuote: Record<string, string> } | null} capConfig
 * @param {string} quoteSymbol
 * @returns {string | null}
 */
export function resolveMaxOrderNotional(capConfig, quoteSymbol) {
  if (!capConfig) {
    return null;
  }
  const quote = typeof quoteSymbol === 'string' ? quoteSymbol.trim().toUpperCase() : '';
  if (quote && capConfig.byQuote[quote]) {
    return capConfig.byQuote[quote];
  }
  return capConfig.default ?? null;
}

function readCredentialsFile(credentialsFile) {
  try {
    if (!credentialsFile || !fs.existsSync(credentialsFile)) {
      return null;
    }
    const raw = fs.readFileSync(credentialsFile, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Loads runtime configuration from environment variables, OS keychain (when configured),
 * and optional credentials file. Never mixes an env key with a file secret (or vice versa):
 * mismatched pairs fail loudly via `credentialError`.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{ keychain?: ReturnType<import('./keychain.mjs').createKeychain> }} [options]
 */
export function loadConfig(env = process.env, options = {}) {
  const credentialsFile = cleanEnvValue(env.BTCTURK_CREDENTIALS_FILE) || getDefaultCredentialsPath();
  const fileCreds = readCredentialsFile(credentialsFile);
  const disableKeychain = parseOptionalBool(env.BTCTURK_DISABLE_KEYCHAIN) === true;
  const keychain = options.keychain ?? defaultKeychain;

  const envApiKey = cleanEnvValue(env.BTCTURK_API_KEY);
  const envApiSecret = cleanEnvValue(env.BTCTURK_API_SECRET);

  let apiKey = '';
  let apiSecret = '';
  let credentialSource = 'none';
  let credentialError = null;
  let secretStorage = 'none';

  if (envApiKey || envApiSecret) {
    if (envApiKey && envApiSecret) {
      apiKey = envApiKey;
      apiSecret = envApiSecret;
      credentialSource = 'env';
      secretStorage = 'env';
    } else {
      credentialSource = 'error';
      credentialError =
        'Incomplete credentials in environment: set BOTH BTCTURK_API_KEY and BTCTURK_API_SECRET together (refusing to mix environment and credentials file).';
    }
  } else if (fileCreds) {
    const fileApiKey = cleanEnvValue(fileCreds.apiKey);
    const fileApiSecret = cleanEnvValue(fileCreds.apiSecret);
    const usesKeychain = fileCreds.secretStorage === 'keychain' && !fileApiSecret;

    if (usesKeychain) {
      if (disableKeychain) {
        credentialSource = 'error';
        credentialError = 'Credentials file specifies OS keychain storage, but BTCTURK_DISABLE_KEYCHAIN=true is set.';
      } else {
        try {
          const keychainSecret = cleanEnvValue(keychain.loadSecret());
          if (fileApiKey && keychainSecret) {
            apiKey = fileApiKey;
            apiSecret = keychainSecret;
            credentialSource = 'keychain';
            secretStorage = 'keychain';
          } else {
            credentialSource = 'error';
            credentialError = `Credentials file (${credentialsFile}) expects secret in OS keychain, but no matching secret was found. Run: node ./bin/install.mjs --configure`;
          }
        } catch (err) {
          credentialSource = 'error';
          credentialError = `Failed loading API secret from OS keychain: ${err?.message || err}`;
        }
      }
    } else if (fileApiKey && fileApiSecret) {
      apiKey = fileApiKey;
      apiSecret = fileApiSecret;
      credentialSource = 'file';
      secretStorage = 'file';
    } else if (fileApiKey || fileApiSecret) {
      credentialSource = 'error';
      credentialError = `Incomplete credentials in ${credentialsFile}: both apiKey and apiSecret must be present.`;
    }
  }

  const rawNonce = cleanEnvValue(env.BTCTURK_NONCE_MS) || (fileCreds?.nonceMs != null ? String(fileCreds.nonceMs) : '');
  const parsedNonce = rawNonce ? Number(rawNonce) : undefined;
  const nonceMs = Number.isFinite(parsedNonce) && parsedNonce > 0 ? Math.trunc(parsedNonce) : undefined;

  const envAllowTrading = parseOptionalBool(env.BTCTURK_ALLOW_TRADING);
  const fileAllowTrading = typeof fileCreds?.allowTrading === 'boolean' ? fileCreds.allowTrading : undefined;
  const allowTrading = envAllowTrading ?? fileAllowTrading ?? true;

  const envAllowWithdrawals = parseOptionalBool(env.BTCTURK_ALLOW_WITHDRAWALS);
  const fileAllowWithdrawals = typeof fileCreds?.allowWithdrawals === 'boolean' ? fileCreds.allowWithdrawals : undefined;
  const allowWithdrawals = envAllowWithdrawals ?? fileAllowWithdrawals ?? false;

  const rawMaxNotional = cleanEnvValue(env.BTCTURK_MAX_ORDER_NOTIONAL) || cleanEnvValue(fileCreds?.maxOrderNotional);
  let maxOrderNotional = null;
  if (rawMaxNotional) {
    try {
      maxOrderNotional = parseMaxOrderNotional(rawMaxNotional);
    } catch (err) {
      credentialError = credentialError || err.message;
    }
  }

  const restBaseUrl = (cleanEnvValue(env.BTCTURK_REST_BASE_URL) || DEFAULT_REST_BASE_URL).replace(/\/+$/, '');
  const wsUrl = cleanEnvValue(env.BTCTURK_WS_URL) || DEFAULT_WS_URL;

  return {
    apiKey,
    apiSecret,
    nonceMs,
    allowTrading,
    allowWithdrawals,
    maxOrderNotional,
    restBaseUrl,
    wsUrl,
    credentialsFile,
    credentialSource,
    secretStorage,
    credentialError
  };
}

function redactSecretText(text, secret) {
  let out = String(text ?? '');
  const clean = typeof secret === 'string' ? secret.trim() : '';
  if (!clean) return out;
  const hex = Buffer.from(clean, 'utf8').toString('hex');
  return out.split(clean).join('[REDACTED]').split(hex).join('[REDACTED]');
}
/**
 * Persists credentials to OS keychain (preferred) or `0600` credentials JSON file (fallback).
 *
 * @param {{
 *   apiKey: string,
 *   apiSecret: string,
 *   nonceMs?: number,
 *   allowTrading?: boolean,
 *   allowWithdrawals?: boolean,
 *   maxOrderNotional?: string
 * }} creds
 * @param {string} [filePath]
 * @param {{ useKeychain?: boolean, keychain?: ReturnType<import('./keychain.mjs').createKeychain>, env?: Record<string, string | undefined> }} [options]
 * @returns {{ filePath: string, secretStorage: 'keychain' | 'file', warning?: string }}
 */
export function saveCredentials(creds, filePath = getDefaultCredentialsPath(), options = {}) {
  if (!creds || typeof creds.apiKey !== 'string' || !creds.apiKey.trim()) {
    throw new Error('apiKey is required to save credentials.');
  }
  if (typeof creds.apiSecret !== 'string' || !creds.apiSecret.trim()) {
    throw new Error('apiSecret is required to save credentials.');
  }

  const keychain = options.keychain ?? defaultKeychain;
  const env = options.env ?? process.env;
  const disableKeychain = parseOptionalBool(env.BTCTURK_DISABLE_KEYCHAIN) === true;
  const wantKeychain = (options.useKeychain ?? true) && !disableKeychain && keychain.isSupported();

  let storedInKeychain = false;
  let warning;
  if (wantKeychain) {
    try {
      keychain.saveSecret(creds.apiSecret.trim());
      storedInKeychain = true;
    } catch (err) {
      const safeErr = redactSecretText(err?.message || err, creds.apiSecret);
      warning = `OS keychain unavailable (${safeErr}); falling back to 0600 credentials file.`;
    }
  }

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = {
    apiKey: creds.apiKey.trim(),
    secretStorage: storedInKeychain ? 'keychain' : 'file',
    ...(storedInKeychain ? {} : { apiSecret: creds.apiSecret.trim() }),
    ...(creds.nonceMs != null ? { nonceMs: Math.trunc(Number(creds.nonceMs)) } : {}),
    allowTrading: creds.allowTrading !== undefined ? Boolean(creds.allowTrading) : true,
    allowWithdrawals: creds.allowWithdrawals !== undefined ? Boolean(creds.allowWithdrawals) : false,
    ...(creds.maxOrderNotional ? { maxOrderNotional: String(creds.maxOrderNotional).trim() } : {}),
    updatedAt: new Date().toISOString()
  };

  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod.
  }

  return {
    filePath,
    secretStorage: storedInKeychain ? 'keychain' : 'file',
    ...(warning ? { warning } : {})
  };
}

/**
 * Masks an API public key for safe status reporting. Never pass an API secret here.
 * @param {string} key
 * @returns {string | null}
 */
export function maskApiKey(key) {
  if (!key || typeof key !== 'string') {
    return null;
  }
  const trimmed = key.trim();
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}***`;
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}
