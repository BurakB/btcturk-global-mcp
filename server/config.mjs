import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createKeychain, defaultKeychain, getKeychainAccount } from './keychain.mjs';

export const SUPPORTED_PLATFORMS = ['global', 'kripto'];
export const DEFAULT_PLATFORM = 'global';

export const DEFAULT_REST_BASE_URL = 'https://api.global.btcturk.com';
export const DEFAULT_WS_URL = 'wss://ws.global.btcturk.com';
export const DEFAULT_KRIPTO_REST_BASE_URL = 'https://api.btcturk.com';
export const DEFAULT_KRIPTO_GRAPH_BASE_URL = 'https://graph-api.btcturk.com';
export const DEFAULT_KRIPTO_WS_URL = 'wss://ws-feed-pro.btcturk.com';

const QUOTE_SYMBOL_PATTERN = /^[A-Z0-9]{1,16}$/;
const POSITIVE_ZERO_PATTERN = /^0+(\.0+)?$/;

/**
 * Normalizes and validates a BtcTurk platform identifier (`'global'` or `'kripto'`).
 * @param {unknown} raw
 * @returns {'global' | 'kripto' | null}
 */
export function normalizePlatform(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const lower = raw.trim().toLowerCase();
  return SUPPORTED_PLATFORMS.includes(lower) ? /** @type {'global' | 'kripto'} */ (lower) : null;
}

/**
 * Returns the default path for locally stored BtcTurk API credentials.
 * @param {string} [homeDir]
 * @returns {string}
 */
export function getDefaultCredentialsPath(homeDir = os.homedir()) {
  return path.join(homeDir, '.config', 'btcturk', 'credentials.json');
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

function isPositiveDecimal(str, decimalPattern) {
  return decimalPattern.test(str) && !POSITIVE_ZERO_PATTERN.test(str) && Number(str) > 0;
}

/**
 * Parses `BTCTURK_MAX_ORDER_NOTIONAL`:
 * - Single positive decimal string: `"100"` -> `{ raw: "100", default: "100", byQuote: {} }`
 * - Per-quote CSV map: `"USDT:100,TRY:3500"` or `"USDT:100,*:50"`
 * @param {unknown} raw
 * @returns {{ raw: string, default: string | null, byQuote: Record<string, string>, invalid?: boolean } | null}
 */
export function parseMaxOrderNotional(raw) {
  if (raw !== undefined && raw !== null && typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error('BTCTURK_MAX_ORDER_NOTIONAL must be a decimal string or per-quote map.');
  }
  const cleaned = cleanEnvValue(typeof raw === 'number' ? String(raw) : raw);
  if (!cleaned) {
    return null;
  }
  const decimalPattern = /^\d{1,12}(\.\d{1,16})?$/;
  if (decimalPattern.test(cleaned)) {
    if (!isPositiveDecimal(cleaned, decimalPattern)) {
      throw new Error('BTCTURK_MAX_ORDER_NOTIONAL must be strictly greater than 0.');
    }
    return { raw: cleaned, default: cleaned, byQuote: {} };
  }

  let defaultCap = null;
  const byQuote = {};
  const rawParts = cleaned.split(',').map((p) => p.trim());
  if (rawParts.some((p) => p.length === 0)) {
    throw new Error(`Invalid BTCTURK_MAX_ORDER_NOTIONAL "${cleaned}": empty comma-separated entry.`);
  }
  for (const part of rawParts) {
    const sep = part.indexOf(':');
    if (sep <= 0 || part.indexOf(':', sep + 1) !== -1) {
      throw new Error(`Invalid BTCTURK_MAX_ORDER_NOTIONAL entry "${part}". Use e.g. "100" or "USDT:100,TRY:3500".`);
    }
    const quote = part.slice(0, sep).trim().toUpperCase();
    const limit = part.slice(sep + 1).trim();
    if (!isPositiveDecimal(limit, decimalPattern)) {
      throw new Error(`Invalid BTCTURK_MAX_ORDER_NOTIONAL limit "${limit}" for "${quote}".`);
    }
    if (quote === '*' || quote === 'DEFAULT') {
      defaultCap = limit;
    } else {
      if (!QUOTE_SYMBOL_PATTERN.test(quote)) {
        throw new Error(`Invalid quote symbol "${quote}" in BTCTURK_MAX_ORDER_NOTIONAL.`);
      }
      byQuote[quote] = limit;
    }
  }
  return { raw: cleaned, default: defaultCap, byQuote };
}

/**
 * Resolves the configured max order notional cap for a specific quote asset (e.g. `USDT`, `TRY`).
 * Fails closed (`"0"`) if `capConfig` carries `invalid: true`.
 * @param {{ raw: string, default: string | null, byQuote: Record<string, string>, invalid?: boolean } | null} capConfig
 * @param {string} quoteSymbol
 * @returns {string | null}
 */
export function resolveMaxOrderNotional(capConfig, quoteSymbol) {
  if (!capConfig || typeof capConfig !== 'object') {
    return null;
  }
  if (capConfig.invalid) {
    return '0';
  }
  const quote = typeof quoteSymbol === 'string' ? quoteSymbol.trim().toUpperCase() : '';
  if (quote && capConfig.byQuote && Object.hasOwn(capConfig.byQuote, quote)) {
    return capConfig.byQuote[quote];
  }
  return capConfig.default ?? null;
}

const MAX_ENDPOINT_URL_LENGTH = 2048;

function trimTrailingSlashes(str) {
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  return end === str.length ? str : str.slice(0, end);
}

function validateEndpointUrl(rawUrl, allowedProtocols, fallbackUrl, envVarName, stripTrailingSlash) {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_ENDPOINT_URL_LENGTH) {
    return {
      url: fallbackUrl,
      protocol: new URL(fallbackUrl).protocol,
      error: `Invalid ${envVarName}: URL exceeds maximum length (${MAX_ENDPOINT_URL_LENGTH} characters).`
    };
  }
  if (/[\x00-\x1f\x7f\\\s]/.test(rawUrl)) {
    return {
      url: fallbackUrl,
      protocol: new URL(fallbackUrl).protocol,
      error: `Invalid ${envVarName}: control characters, whitespace, and backslashes are not allowed.`
    };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      url: fallbackUrl,
      protocol: new URL(fallbackUrl).protocol,
      error: `Invalid ${envVarName} "${rawUrl}": must be a valid absolute URL.`
    };
  }
  if (!allowedProtocols.includes(parsed.protocol) || !parsed.hostname) {
    return {
      url: fallbackUrl,
      protocol: new URL(fallbackUrl).protocol,
      error: `Invalid ${envVarName} scheme "${parsed.protocol}": must use ${allowedProtocols.join(' or ')}.`
    };
  }
  if (parsed.username || parsed.password) {
    return {
      url: fallbackUrl,
      protocol: new URL(fallbackUrl).protocol,
      error: `Invalid ${envVarName}: embedded URL credentials are not allowed.`
    };
  }
  if (parsed.search || parsed.hash || parsed.pathname.includes('..') || parsed.pathname.includes('%')) {
    return {
      url: fallbackUrl,
      protocol: new URL(fallbackUrl).protocol,
      error: `Invalid ${envVarName}: query strings, fragments, and path traversal segments are not allowed.`
    };
  }
  const normalized = stripTrailingSlash ? trimTrailingSlashes(rawUrl) : rawUrl;
  return { url: normalized, protocol: parsed.protocol, error: null };
}

function readCredentialsFileSafe(credentialsFile) {
  if (!credentialsFile) {
    return { creds: null, fileMode: null, error: null };
  }
  let lstat;
  try {
    lstat = fs.lstatSync(credentialsFile);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { creds: null, fileMode: null, error: null };
    }
    return {
      creds: null,
      fileMode: null,
      error: `Failed inspecting credentials file ${credentialsFile}: ${err?.message || err}`
    };
  }

  if (lstat.isSymbolicLink()) {
    return {
      creds: null,
      fileMode: null,
      error: `Refusing to read credentials file because it is a symbolic link: ${credentialsFile}`
    };
  }
  if (!lstat.isFile()) {
    return {
      creds: null,
      fileMode: null,
      error: `Refusing to read credentials from non-regular file: ${credentialsFile}`
    };
  }

  let fd;
  try {
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(credentialsFile, openFlags);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      return {
        creds: null,
        fileMode: null,
        error: `Refusing to read credentials from non-regular file: ${credentialsFile}`
      };
    }
    const raw = fs.readFileSync(fd, 'utf8');
    if (!raw.trim()) {
      return { creds: null, fileMode: fstat.mode, error: null };
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        creds: null,
        fileMode: fstat.mode,
        error: `Invalid credentials file ${credentialsFile}: root value must be a JSON object.`
      };
    }
    return { creds: parsed, fileMode: fstat.mode, error: null };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return {
        creds: null,
        fileMode: null,
        error: `Refusing to read credentials file because it is a symbolic link: ${credentialsFile}`
      };
    }
    return {
      creds: null,
      fileMode: null,
      error: `Failed reading credentials file ${credentialsFile}: ${err?.message || err}`
    };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function assertNotSymlinkPath(targetPath, actionLabel) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to ${actionLabel} symbolic link: ${targetPath}`);
    }
    if (!st.isFile()) {
      throw new Error(`Refusing to ${actionLabel} non-regular file: ${targetPath}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
}

function resolvePlatformCredentials({
  platformLabel,
  envKeyName,
  envSecretName,
  envApiKey,
  envApiSecret,
  fileEntry,
  legacyFlatEntry,
  credentialsFile,
  disableKeychain,
  keychain,
  fallbackKeychain,
  configureFlag
}) {
  let apiKey = '';
  let apiSecret = '';
  let credentialSource = 'none';
  let credentialError = null;
  let secretStorage = 'none';

  const activeEntry = fileEntry ?? legacyFlatEntry ?? null;

  if (envApiKey || envApiSecret) {
    if (envApiKey && envApiSecret) {
      apiKey = envApiKey;
      apiSecret = envApiSecret;
      credentialSource = 'env';
      secretStorage = 'env';
    } else {
      credentialSource = 'error';
      credentialError =
        `Incomplete ${platformLabel} credentials in environment: set BOTH ${envKeyName} and ${envSecretName} together (refusing to mix environment and credentials file).`;
    }
  } else if (activeEntry && typeof activeEntry === 'object') {
    const fileApiKey = cleanEnvValue(activeEntry.apiKey);
    const fileApiSecret = cleanEnvValue(activeEntry.apiSecret);
    const usesKeychain = activeEntry.secretStorage === 'keychain' && !fileApiSecret;

    if (usesKeychain) {
      if (disableKeychain) {
        credentialSource = 'error';
        credentialError = `Credentials file specifies OS keychain storage for ${platformLabel}, but BTCTURK_DISABLE_KEYCHAIN=true is set.`;
      } else {
        try {
          let keychainSecret = cleanEnvValue(keychain.loadSecret());
          if (!keychainSecret && legacyFlatEntry && fallbackKeychain) {
            keychainSecret = cleanEnvValue(fallbackKeychain.loadSecret());
          }
          if (fileApiKey && keychainSecret) {
            apiKey = fileApiKey;
            apiSecret = keychainSecret;
            credentialSource = 'keychain';
            secretStorage = 'keychain';
          } else {
            credentialSource = 'error';
            credentialError = `Credentials file (${credentialsFile}) expects ${platformLabel} secret in OS keychain, but no matching secret was found. Run: node ./bin/install.mjs ${configureFlag}`;
          }
        } catch (err) {
          credentialSource = 'error';
          credentialError = `Failed loading ${platformLabel} API secret from OS keychain: ${err?.message || err}`;
        }
      }
    } else if (fileApiKey && fileApiSecret) {
      apiKey = fileApiKey;
      apiSecret = fileApiSecret;
      credentialSource = 'file';
      secretStorage = 'file';
    } else if (fileApiKey || fileApiSecret) {
      credentialSource = 'error';
      credentialError = `Incomplete ${platformLabel} credentials in ${credentialsFile}: both apiKey and apiSecret must be present.`;
    }
  }

  return { apiKey, apiSecret, credentialSource, credentialError, secretStorage };
}

/**
 * Loads runtime configuration for both BtcTurk Global and BtcTurk Kripto from
 * environment variables, OS keychain (when configured), and optional credentials file.
 * Never mixes an env key with a file secret (or vice versa): mismatched pairs fail loudly.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{
 *   keychain?: ReturnType<import('./keychain.mjs').createKeychain>,
 *   kriptoKeychain?: ReturnType<import('./keychain.mjs').createKeychain>,
 *   platform?: string
 * }} [options]
 */
export function loadConfig(env = process.env, options = {}) {
  const hostPlatform = options.platform ?? process.platform;
  const credentialsFile = cleanEnvValue(env.BTCTURK_CREDENTIALS_FILE) || getDefaultCredentialsPath();
  const { creds: fileCreds, fileMode, error: fileReadError } = readCredentialsFileSafe(credentialsFile);
  const disableKeychain = parseOptionalBool(env.BTCTURK_DISABLE_KEYCHAIN) === true;

  const globalKeychain = options.keychain ?? createKeychain({ platform: hostPlatform, account: getKeychainAccount('global') });
  const kriptoKeychain = options.kriptoKeychain ?? options.keychain ?? createKeychain({ platform: hostPlatform, account: getKeychainAccount('kripto') });
  const legacyDefaultKeychain = options.keychain ? null : defaultKeychain;

  const envDefaultPlatformRaw = cleanEnvValue(env.BTCTURK_PLATFORM);
  const fileDefaultPlatformRaw = typeof fileCreds?.defaultPlatform === 'string' ? fileCreds.defaultPlatform.trim() : '';
  let defaultPlatform = DEFAULT_PLATFORM;
  let configError = fileReadError || null;
  let platformConfigError = null;
  const warnings = [];

  if (envDefaultPlatformRaw) {
    const normalized = normalizePlatform(envDefaultPlatformRaw);
    if (!normalized) {
      platformConfigError = `Invalid BTCTURK_PLATFORM "${envDefaultPlatformRaw}": expected "global" or "kripto"; failing closed to "global".`;
      configError = configError || platformConfigError;
      warnings.push(platformConfigError);
    } else {
      defaultPlatform = normalized;
    }
  } else if (fileDefaultPlatformRaw) {
    const normalized = normalizePlatform(fileDefaultPlatformRaw);
    if (!normalized) {
      platformConfigError = `Invalid defaultPlatform "${fileDefaultPlatformRaw}" in ${credentialsFile}: expected "global" or "kripto"; failing closed to "global".`;
      configError = configError || platformConfigError;
      warnings.push(platformConfigError);
    } else {
      defaultPlatform = normalized;
    }
  }

  const hasLegacyFlat = Boolean(
    fileCreds &&
    !fileCreds.platforms &&
    (cleanEnvValue(fileCreds.apiKey) || cleanEnvValue(fileCreds.apiSecret) || fileCreds.secretStorage)
  );
  const globalFileEntry = fileCreds?.platforms?.global ?? null;
  const kriptoFileEntry = fileCreds?.platforms?.kripto ?? null;

  let globalCreds;
  let kriptoCreds;
  if (fileReadError) {
    globalCreds = { apiKey: '', apiSecret: '', credentialSource: 'error', credentialError: fileReadError, secretStorage: 'none' };
    kriptoCreds = { apiKey: '', apiSecret: '', credentialSource: 'error', credentialError: fileReadError, secretStorage: 'none' };
  } else {
    globalCreds = resolvePlatformCredentials({
      platformLabel: 'BtcTurk Global',
      envKeyName: 'BTCTURK_API_KEY',
      envSecretName: 'BTCTURK_API_SECRET',
      envApiKey: cleanEnvValue(env.BTCTURK_API_KEY),
      envApiSecret: cleanEnvValue(env.BTCTURK_API_SECRET),
      fileEntry: globalFileEntry,
      legacyFlatEntry: hasLegacyFlat ? fileCreds : null,
      credentialsFile,
      disableKeychain,
      keychain: globalKeychain,
      fallbackKeychain: legacyDefaultKeychain,
      configureFlag: '--configure --platform global'
    });
    kriptoCreds = resolvePlatformCredentials({
      platformLabel: 'BtcTurk Kripto',
      envKeyName: 'BTCTURK_KRIPTO_API_KEY',
      envSecretName: 'BTCTURK_KRIPTO_API_SECRET',
      envApiKey: cleanEnvValue(env.BTCTURK_KRIPTO_API_KEY),
      envApiSecret: cleanEnvValue(env.BTCTURK_KRIPTO_API_SECRET),
      fileEntry: kriptoFileEntry,
      legacyFlatEntry: null,
      credentialsFile,
      disableKeychain,
      keychain: kriptoKeychain,
      fallbackKeychain: null,
      configureFlag: '--configure --platform kripto'
    });
  }

  // On POSIX, tighten or warn if a credentials file containing any plaintext secret is group/other-accessible.
  const hasPlaintextFileSecret = Boolean(
    fileCreds &&
    (
      cleanEnvValue(fileCreds.apiSecret) ||
      cleanEnvValue(fileCreds.platforms?.global?.apiSecret) ||
      cleanEnvValue(fileCreds.platforms?.kripto?.apiSecret)
    )
  );
  if (
    (globalCreds.secretStorage === 'file' || kriptoCreds.secretStorage === 'file' || hasPlaintextFileSecret) &&
    fileMode !== null &&
    (hostPlatform === 'darwin' || hostPlatform === 'linux') &&
    (fileMode & 0o077) !== 0
  ) {
    const modeOctal = `0${(fileMode & 0o777).toString(8)}`;
    try {
      assertNotSymlinkPath(credentialsFile, 'chmod');
      fs.chmodSync(credentialsFile, 0o600);
      warnings.push(`Credentials file ${credentialsFile} had permissive mode ${modeOctal}; tightened to 0600.`);
    } catch {
      warnings.push(`Credentials file ${credentialsFile} has permissive mode ${modeOctal} and could not be tightened to 0600.`);
    }
  }

  const rawNonce = cleanEnvValue(env.BTCTURK_NONCE_MS) || (fileCreds?.nonceMs != null ? String(fileCreds.nonceMs) : '');
  const parsedNonce = rawNonce ? Number(rawNonce) : undefined;
  const nonceMs = Number.isFinite(parsedNonce) && parsedNonce > 0 ? Math.trunc(parsedNonce) : undefined;

  const rawEnvAllowTrading = cleanEnvValue(env.BTCTURK_ALLOW_TRADING);
  const envAllowTrading = parseOptionalBool(env.BTCTURK_ALLOW_TRADING);
  const fileAllowTrading = typeof fileCreds?.allowTrading === 'boolean' ? fileCreds.allowTrading : undefined;
  let allowTrading;
  if (rawEnvAllowTrading && envAllowTrading === undefined) {
    allowTrading = false;
    const msg = `Invalid BTCTURK_ALLOW_TRADING "${rawEnvAllowTrading}": expected true/false; failing closed with trading disabled.`;
    configError = configError || msg;
    warnings.push(msg);
  } else {
    allowTrading = envAllowTrading ?? fileAllowTrading ?? true;
  }

  const rawEnvAllowWithdrawals = cleanEnvValue(env.BTCTURK_ALLOW_WITHDRAWALS);
  const envAllowWithdrawals = parseOptionalBool(env.BTCTURK_ALLOW_WITHDRAWALS);
  const fileAllowWithdrawals = typeof fileCreds?.allowWithdrawals === 'boolean' ? fileCreds.allowWithdrawals : undefined;
  let allowWithdrawals;
  if (rawEnvAllowWithdrawals && envAllowWithdrawals === undefined) {
    allowWithdrawals = false;
    const msg = `Invalid BTCTURK_ALLOW_WITHDRAWALS "${rawEnvAllowWithdrawals}": expected true/false; failing closed with withdrawals disabled.`;
    configError = configError || msg;
    warnings.push(msg);
  } else {
    allowWithdrawals = envAllowWithdrawals ?? fileAllowWithdrawals ?? false;
  }

  const allowInsecureUrls = parseOptionalBool(env.BTCTURK_ALLOW_INSECURE_URLS) === true;

  const envMaxNotional = cleanEnvValue(env.BTCTURK_MAX_ORDER_NOTIONAL);
  const hasFileMaxNotional =
    !envMaxNotional &&
    fileCreds != null &&
    Object.hasOwn(fileCreds, 'maxOrderNotional') &&
    fileCreds.maxOrderNotional !== undefined &&
    fileCreds.maxOrderNotional !== null &&
    fileCreds.maxOrderNotional !== '';
  const rawMaxNotional = envMaxNotional || (hasFileMaxNotional ? fileCreds.maxOrderNotional : '');

  let maxOrderNotional = null;
  let capErrMsg = null;
  if (rawMaxNotional !== '') {
    try {
      maxOrderNotional = parseMaxOrderNotional(rawMaxNotional);
    } catch (err) {
      capErrMsg = `Invalid BTCTURK_MAX_ORDER_NOTIONAL: ${err?.message || err}`;
      maxOrderNotional = {
        raw: String(rawMaxNotional),
        default: '0',
        byQuote: {},
        invalid: true
      };
      configError = configError || capErrMsg;
    }
  }

  const globalRestCheck = validateEndpointUrl(
    cleanEnvValue(env.BTCTURK_REST_BASE_URL) || DEFAULT_REST_BASE_URL,
    ['https:', 'http:'],
    DEFAULT_REST_BASE_URL,
    'BTCTURK_REST_BASE_URL',
    true
  );
  if (globalRestCheck.error) {
    configError = configError || globalRestCheck.error;
  } else if (globalRestCheck.protocol === 'http:' && !allowInsecureUrls) {
    warnings.push(
      'BTCTURK_REST_BASE_URL uses plaintext http:; authenticated requests require https: unless BTCTURK_ALLOW_INSECURE_URLS=true.'
    );
  }

  const globalWsCheck = validateEndpointUrl(
    cleanEnvValue(env.BTCTURK_WS_URL) || DEFAULT_WS_URL,
    ['wss:', 'ws:'],
    DEFAULT_WS_URL,
    'BTCTURK_WS_URL',
    false
  );
  if (globalWsCheck.error) {
    configError = configError || globalWsCheck.error;
  } else if (globalWsCheck.protocol === 'ws:' && !allowInsecureUrls) {
    warnings.push(
      'BTCTURK_WS_URL uses plaintext ws:; authenticated WebSocket streams require wss: unless BTCTURK_ALLOW_INSECURE_URLS=true.'
    );
  }

  const kriptoRestCheck = validateEndpointUrl(
    cleanEnvValue(env.BTCTURK_KRIPTO_REST_BASE_URL) || DEFAULT_KRIPTO_REST_BASE_URL,
    ['https:', 'http:'],
    DEFAULT_KRIPTO_REST_BASE_URL,
    'BTCTURK_KRIPTO_REST_BASE_URL',
    true
  );
  if (kriptoRestCheck.error) {
    configError = configError || kriptoRestCheck.error;
  } else if (kriptoRestCheck.protocol === 'http:' && !allowInsecureUrls) {
    warnings.push(
      'BTCTURK_KRIPTO_REST_BASE_URL uses plaintext http:; authenticated requests require https: unless BTCTURK_ALLOW_INSECURE_URLS=true.'
    );
  }

  const kriptoGraphCheck = validateEndpointUrl(
    cleanEnvValue(env.BTCTURK_KRIPTO_GRAPH_BASE_URL) || DEFAULT_KRIPTO_GRAPH_BASE_URL,
    ['https:', 'http:'],
    DEFAULT_KRIPTO_GRAPH_BASE_URL,
    'BTCTURK_KRIPTO_GRAPH_BASE_URL',
    true
  );
  if (kriptoGraphCheck.error) {
    configError = configError || kriptoGraphCheck.error;
  }

  const kriptoWsCheck = validateEndpointUrl(
    cleanEnvValue(env.BTCTURK_KRIPTO_WS_URL) || DEFAULT_KRIPTO_WS_URL,
    ['wss:', 'ws:'],
    DEFAULT_KRIPTO_WS_URL,
    'BTCTURK_KRIPTO_WS_URL',
    false
  );
  if (kriptoWsCheck.error) {
    configError = configError || kriptoWsCheck.error;
  } else if (kriptoWsCheck.protocol === 'ws:' && !allowInsecureUrls) {
    warnings.push(
      'BTCTURK_KRIPTO_WS_URL uses plaintext ws:; authenticated WebSocket streams require wss: unless BTCTURK_ALLOW_INSECURE_URLS=true.'
    );
  }

  const securityWarning = warnings.length > 0 ? warnings.join(' ') : null;
  const shared = {
    nonceMs,
    allowTrading,
    allowWithdrawals,
    allowInsecureUrls,
    maxOrderNotional,
    credentialsFile,
    configError,
    securityWarning
  };

  const platforms = {
    global: {
      platform: 'global',
      ...globalCreds,
      ...shared,
      restBaseUrl: globalRestCheck.url,
      graphBaseUrl: null,
      wsUrl: globalWsCheck.url,
      credentialError: globalCreds.credentialError || capErrMsg || globalRestCheck.error || globalWsCheck.error || platformConfigError || null
    },
    kripto: {
      platform: 'kripto',
      ...kriptoCreds,
      ...shared,
      restBaseUrl: kriptoRestCheck.url,
      graphBaseUrl: kriptoGraphCheck.url,
      wsUrl: kriptoWsCheck.url,
      credentialError: kriptoCreds.credentialError || capErrMsg || kriptoRestCheck.error || kriptoGraphCheck.error || kriptoWsCheck.error || platformConfigError || null
    }
  };

  const active = platforms[defaultPlatform];
  return {
    ...active,
    defaultPlatform,
    platforms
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
 * Persists credentials for a platform (`'global'` or `'kripto'`) to OS keychain (preferred)
 * or `0600` credentials JSON file (fallback), preserving the other platform's saved entry.
 * Refuses to overwrite symbolic links and writes atomically via an exclusive `0600` temp file.
 *
 * @param {{
 *   platform?: 'global' | 'kripto',
 *   defaultPlatform?: 'global' | 'kripto',
 *   apiKey: string,
 *   apiSecret: string,
 *   nonceMs?: number,
 *   allowTrading?: boolean,
 *   allowWithdrawals?: boolean,
 *   maxOrderNotional?: string
 * }} creds
 * @param {string} [filePath]
 * @param {{ useKeychain?: boolean, keychain?: ReturnType<import('./keychain.mjs').createKeychain>, env?: Record<string, string | undefined> }} [options]
 * @returns {{ platform: 'global' | 'kripto', filePath: string, secretStorage: 'keychain' | 'file', warning?: string }}
 */
export function saveCredentials(creds, filePath = getDefaultCredentialsPath(), options = {}) {
  const targetPlatform = creds?.platform !== undefined ? normalizePlatform(String(creds.platform)) : DEFAULT_PLATFORM;
  if (!targetPlatform) {
    throw new Error(`Invalid platform "${creds?.platform}": expected "global" or "kripto".`);
  }
  if (!creds || typeof creds.apiKey !== 'string' || !creds.apiKey.trim()) {
    throw new Error('apiKey is required to save credentials.');
  }
  if (typeof creds.apiSecret !== 'string' || !creds.apiSecret.trim()) {
    throw new Error('apiSecret is required to save credentials.');
  }
  if (creds.maxOrderNotional) {
    parseMaxOrderNotional(creds.maxOrderNotional);
  }
  const normalizedDefaultPlatform = creds.defaultPlatform !== undefined
    ? normalizePlatform(String(creds.defaultPlatform))
    : null;
  if (creds.defaultPlatform !== undefined && !normalizedDefaultPlatform) {
    throw new Error(`Invalid defaultPlatform "${creds.defaultPlatform}": expected "global" or "kripto".`);
  }

  assertNotSymlinkPath(filePath, 'write credentials to');

  // Read existing file safely to preserve the sibling platform's credentials and shared settings.
  const { creds: existingCreds, error: existingReadError } = readCredentialsFileSafe(filePath);
  if (existingReadError) {
    throw new Error(existingReadError);
  }

  const existingPlatforms = {};
  if (existingCreds?.platforms && typeof existingCreds.platforms === 'object' && !Array.isArray(existingCreds.platforms)) {
    for (const p of SUPPORTED_PLATFORMS) {
      if (existingCreds.platforms[p] && typeof existingCreds.platforms[p] === 'object') {
        existingPlatforms[p] = { ...existingCreds.platforms[p] };
      }
    }
  } else if (existingCreds && (cleanEnvValue(existingCreds.apiKey) || cleanEnvValue(existingCreds.apiSecret))) {
    // Migrate legacy flat credentials into platforms.global without losing them.
    existingPlatforms.global = {
      apiKey: cleanEnvValue(existingCreds.apiKey),
      secretStorage: existingCreds.secretStorage === 'keychain' ? 'keychain' : 'file',
      ...(existingCreds.secretStorage === 'keychain' ? {} : { apiSecret: cleanEnvValue(existingCreds.apiSecret) }),
      ...(existingCreds.updatedAt ? { updatedAt: existingCreds.updatedAt } : {})
    };
  }

  const dir = path.dirname(filePath);
  const dirExisted = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!dirExisted) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore on filesystems without POSIX chmod.
    }
  }

  const keychain = options.keychain ?? createKeychain({ account: getKeychainAccount(targetPlatform) });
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

  const nowIso = new Date().toISOString();
  const nextPlatformEntry = {
    apiKey: creds.apiKey.trim(),
    secretStorage: storedInKeychain ? 'keychain' : 'file',
    ...(storedInKeychain ? {} : { apiSecret: creds.apiSecret.trim() }),
    updatedAt: nowIso
  };

  const resolvedDefaultPlatform =
    normalizedDefaultPlatform ??
    normalizePlatform(existingCreds?.defaultPlatform) ??
    DEFAULT_PLATFORM;
  const resolvedNonceMs = creds.nonceMs != null
    ? Math.trunc(Number(creds.nonceMs))
    : existingCreds?.nonceMs != null
      ? Math.trunc(Number(existingCreds.nonceMs))
      : undefined;
  const resolvedAllowTrading = creds.allowTrading !== undefined
    ? Boolean(creds.allowTrading)
    : typeof existingCreds?.allowTrading === 'boolean'
      ? existingCreds.allowTrading
      : true;
  const resolvedAllowWithdrawals = creds.allowWithdrawals !== undefined
    ? Boolean(creds.allowWithdrawals)
    : typeof existingCreds?.allowWithdrawals === 'boolean'
      ? existingCreds.allowWithdrawals
      : false;
  const resolvedMaxOrderNotional = creds.maxOrderNotional
    ? String(creds.maxOrderNotional).trim()
    : typeof existingCreds?.maxOrderNotional === 'string' && existingCreds.maxOrderNotional.trim()
      ? existingCreds.maxOrderNotional.trim()
      : undefined;

  const payload = {
    defaultPlatform: resolvedDefaultPlatform,
    platforms: {
      ...existingPlatforms,
      [targetPlatform]: nextPlatformEntry
    },
    ...(resolvedNonceMs != null ? { nonceMs: resolvedNonceMs } : {}),
    allowTrading: resolvedAllowTrading,
    allowWithdrawals: resolvedAllowWithdrawals,
    ...(resolvedMaxOrderNotional ? { maxOrderNotional: resolvedMaxOrderNotional } : {}),
    updatedAt: nowIso
  };

  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
  );

  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore on filesystems that do not support POSIX chmod.
    }
    assertNotSymlinkPath(filePath, 'write credentials to');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {}
    throw err;
  }

  return {
    platform: targetPlatform,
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
