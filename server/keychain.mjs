import { execFileSync } from 'node:child_process';

const DEFAULT_SERVICE = 'btcturk-global-mcp';
const DEFAULT_ACCOUNT = 'api-secret';
const DEFAULT_EXEC_TIMEOUT_MS = 10_000;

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
  const service = options.service ?? DEFAULT_SERVICE;
  const account = options.account ?? DEFAULT_ACCOUNT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;

  function isSupported() {
    return platform === 'darwin' || platform === 'linux' || platform === 'win32';
  }

  function saveSecret(secret) {
    if (!secret || typeof secret !== 'string' || !secret.trim()) {
      throw new Error('Secret must be a non-empty string.');
    }
    const clean = secret.trim();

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
          ['store', '--label=BtcTurk Global API Secret', 'service', service, 'account', account],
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
          `try { $old = $vault.Retrieve("${service}", "${account}"); $vault.Remove($old) } catch {}`,
          `$cred = New-Object Windows.Security.Credentials.PasswordCredential("${service}", "${account}", $sec)`,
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
          `$cred = $vault.Retrieve("${service}", "${account}")`,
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
      throw new Error(`Failed reading secret from OS keychain: ${err?.message || err}`);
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
          `$cred = $vault.Retrieve("${service}", "${account}")`,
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
      throw err;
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
