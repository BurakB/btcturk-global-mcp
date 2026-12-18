import { execFileSync } from 'node:child_process';

const DEFAULT_SERVICE = 'btcturk-mcp';
const DEFAULT_ACCOUNT = 'api-secret';

/**
 * Returns the platform-scoped OS keychain account name.
 * @param {'global' | 'kripto'} [platform='global']
 * @returns {string}
 */
export function getKeychainAccount(platform = 'global') {
  return platform === 'kripto' ? 'kripto-api-secret' : 'global-api-secret';
}
const DEFAULT_EXEC_TIMEOUT_MS = 10_000;
const KEYCHAIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

function isNotFoundError(err, platform) {
  const stderr = (err?.stderr?.toString?.() || '').trim();
  const text = `${err?.message || ''}\n${stderr}`.toLowerCase();
  if (platform === 'darwin') {
    return (
      err?.status === 44 || // macOS `security` exit code 44 = item not found
      text.includes('errsecitemnotfound') ||
      text.includes('the specified item could not be found in the keychain')
    );
  }
  if (platform === 'linux') {
    // `secret-tool lookup` exits 1 with empty stderr when key is absent; non-empty stderr indicates D-Bus/keyring error.
    return (
      (err?.status === 1 && stderr === '') ||
      text.includes('no matching secret') ||
      text.includes('secret not found')
    );
  }
  if (platform === 'win32') {
    return text.includes('0x80070490') || text.includes('element not found');
  }
  return false;
}

function validateKeychainIdentifier(value, fieldName) {
  if (typeof value !== 'string' || !KEYCHAIN_ID_PATTERN.test(value)) {
    throw new Error(
      `Invalid keychain ${fieldName}: must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.`
    );
  }
  return value;
}

function sanitizeKeychainReadError(err, platform) {
  const status = err?.status ?? err?.code ?? 'unknown';
  const rawStdout =
    typeof err?.stdout === 'string'
      ? err.stdout
      : Buffer.isBuffer(err?.stdout)
        ? err.stdout.toString('utf8')
        : '';
  const rawStderr =
    typeof err?.stderr === 'string'
      ? err.stderr
      : Buffer.isBuffer(err?.stderr)
        ? err.stderr.toString('utf8')
        : '';

  // Prefer stderr only; fall back to err.message only if stderr is empty, and scrub any stdout fragment.
  let detail = (rawStderr || String(err?.message || '')).trim();
  if (rawStdout) {
    detail = detail.split(rawStdout).join('[REDACTED]');
    const trimmedOut = rawStdout.trim();
    if (trimmedOut) {
      detail = detail.split(trimmedOut).join('[REDACTED]');
    }
  }
  detail = detail.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 160);

  return new Error(
    `Failed reading secret from OS keychain on ${platform} (exit ${status})${detail ? `: ${detail}` : ''}`
  );
}

/**
 * Zero-dependency OS Keychain / Credential Manager adapter supporting:
 * - macOS (`security`)
 * - Linux (`secret-tool` via libsecret)
 * - Windows (PowerShell `Windows.Security.Credentials.PasswordVault`)
 *
 * @param {{
 *   platform?: string,
 *   execFileSyncImpl?: typeof execFileSync,
 *   service?: string,
 *   account?: string,
 *   timeoutMs?: number
 * }} [options]
 */
export function createKeychain(options = {}) {
  const platform = options.platform ?? process.platform;
  const runExec = options.execFileSyncImpl ?? execFileSync;
  const service = validateKeychainIdentifier(options.service ?? DEFAULT_SERVICE, 'service');
  const account = validateKeychainIdentifier(options.account ?? DEFAULT_ACCOUNT, 'account');
  const rawTimeout = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.trunc(rawTimeout)
      : DEFAULT_EXEC_TIMEOUT_MS;

  function isSupported() {
    return platform === 'darwin' || platform === 'linux' || platform === 'win32';
  }

  function saveSecret(secret) {
    if (!secret || typeof secret !== 'string' || !secret.trim()) {
      throw new Error('Secret must be a non-empty string.');
    }
    const clean = secret.trim();
    if (CONTROL_CHAR_PATTERN.test(clean)) {
      throw new Error('Secret must not contain control characters.');
    }

    try {
      if (platform === 'darwin') {
        const hexSecret = Buffer.from(clean, 'utf8').toString('hex');
        const script = `add-generic-password -U -s ${JSON.stringify(service)} -a ${JSON.stringify(account)} -X ${hexSecret}\n`;
        runExec(
          'security',
          ['-i'],
          { input: script, stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs }
        );
        return true;
      }

      if (platform === 'linux') {
        runExec(
          'secret-tool',
          ['store', '--label=BtcTurk API Secret', 'service', service, 'account', account],
          { input: clean, stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs }
        );
        return true;
      }

      if (platform === 'win32') {
        const psScript = [
          '$ErrorActionPreference = "Stop"',
          '$sec = [Console]::In.ReadToEnd().Trim()',
          '[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]',
          '$vault = New-Object Windows.Security.Credentials.PasswordVault',
          `try { $old = $vault.Retrieve('${service}', '${account}'); $vault.Remove($old) } catch {}`,
          `$cred = New-Object Windows.Security.Credentials.PasswordCredential('${service}', '${account}', $sec)`,
          '$vault.Add($cred)'
        ].join('; ');
        runExec(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', psScript],
          { input: clean, stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs }
        );
        return true;
      }
    } catch (err) {
      throw new Error(`OS keychain save failed on ${platform} (exit ${err?.status ?? 'unknown'}).`);
    }

    throw new Error(`OS keychain is not supported on platform "${platform}".`);
  }

  function loadSecret() {
    if (!isSupported()) {
      return null;
    }
    try {
      if (platform === 'darwin') {
        const out = runExec(
          'security',
          ['find-generic-password', '-s', service, '-a', account, '-w'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs }
        );
        return out.trim() || null;
      }

      if (platform === 'linux') {
        const out = runExec(
          'secret-tool',
          ['lookup', 'service', service, 'account', account],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs }
        );
        return out.trim() || null;
      }

      if (platform === 'win32') {
        const psScript = [
          '$ErrorActionPreference = "Stop"',
          '[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]',
          '$vault = New-Object Windows.Security.Credentials.PasswordVault',
          `$cred = $vault.Retrieve('${service}', '${account}')`,
          '$cred.RetrievePassword()',
          '[Console]::Out.Write($cred.Password)'
        ].join('; ');
        const out = runExec(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', psScript],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs }
        );
        return out.trim() || null;
      }
    } catch (err) {
      if (isNotFoundError(err, platform)) {
        return null;
      }
      throw sanitizeKeychainReadError(err, platform);
    }
    return null;
  }

  function deleteSecret() {
    if (!isSupported()) {
      return false;
    }
    try {
      if (platform === 'darwin') {
        runExec('security', ['delete-generic-password', '-s', service, '-a', account], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: timeoutMs
        });
        return true;
      }
      if (platform === 'linux') {
        runExec('secret-tool', ['clear', 'service', service, 'account', account], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: timeoutMs
        });
        return true;
      }
      if (platform === 'win32') {
        const psScript = [
          '$ErrorActionPreference = "Stop"',
          '[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]',
          '$vault = New-Object Windows.Security.Credentials.PasswordVault',
          `$cred = $vault.Retrieve('${service}', '${account}')`,
          '$vault.Remove($cred)'
        ].join('; ');
        runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: timeoutMs
        });
        return true;
      }
    } catch (err) {
      if (isNotFoundError(err, platform)) {
        return false;
      }
      throw new Error(`OS keychain delete failed on ${platform} (exit ${err?.status ?? 'unknown'}).`);
    }
    return false;
  }

  return {
    platform,
    service,
    account,
    isSupported,
    saveSecret,
    loadSecret,
    deleteSecret
  };
}

export const defaultKeychain = createKeychain();
