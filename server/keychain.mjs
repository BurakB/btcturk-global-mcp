import { execFileSync } from 'node:child_process';

const DEFAULT_SERVICE = 'btcturk-global-mcp';
const DEFAULT_ACCOUNT = 'api-secret';

function isNotFoundError(err) {
  const text = `${err?.message || ''}\n${err?.stderr?.toString?.() || ''}`.toLowerCase();
  return (
    text.includes('could not be found') ||
    text.includes('item not found') ||
    text.includes('errsecitemnotfound') ||
    text.includes('not found') ||
    err?.status === 44 || // macOS `security` exit code 44 = item not found
    err?.status === 1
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
 *   account?: string
 * }} [options]
 */
export function createKeychain(options = {}) {
  const platform = options.platform ?? process.platform;
  const runExec = options.execFileSyncImpl ?? execFileSync;
  const service = options.service ?? DEFAULT_SERVICE;
  const account = options.account ?? DEFAULT_ACCOUNT;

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
          { input: script, stdio: ['pipe', 'pipe', 'pipe'] }
        );
        return true;
      }

      if (platform === 'linux') {
        runExec(
          'secret-tool',
          ['store', '--label=BtcTurk Global API Secret', 'service', service, 'account', account],
          { input: clean, stdio: ['pipe', 'pipe', 'pipe'] }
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
          { input: clean, stdio: ['pipe', 'pipe', 'pipe'] }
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
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        );
        return out.trim() || null;
      }

      if (platform === 'linux') {
        const out = runExec(
          'secret-tool',
          ['lookup', 'service', service, 'account', account],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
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
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        );
        return out.trim() || null;
      }
    } catch (err) {
      if (isNotFoundError(err)) {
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
          stdio: ['ignore', 'pipe', 'pipe']
        });
        return true;
      }
      if (platform === 'linux') {
        runExec('secret-tool', ['clear', 'service', service, 'account', account], {
          stdio: ['ignore', 'pipe', 'pipe']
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
          stdio: ['ignore', 'pipe', 'pipe']
        });
        return true;
      }
    } catch (err) {
      if (isNotFoundError(err)) {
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
