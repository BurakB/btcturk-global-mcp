import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, parseMaxOrderNotional, resolveMaxOrderNotional, saveCredentials } from '../server/config.mjs';
import { createKeychain, getKeychainAccount } from '../server/keychain.mjs';

test('createKeychain invokes OS-specific commands for darwin, linux, and win32', () => {
  const calls = [];
  const makeRunner = (returnVal = 'secret_val\n') => (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return returnVal;
  };

  const macKc = createKeychain({ platform: 'darwin', execFileSyncImpl: makeRunner('mac_sec\n') });
  macKc.saveSecret('my_sec');
  assert.equal(calls.at(-1).cmd, 'security');
  assert.deepEqual(calls.at(-1).args, ['-i']);
  assert.equal(calls.at(-1).opts.timeout, 10_000);
  assert.equal(calls.at(-1).args.join(' ').includes('my_sec'), false);
  assert.match(calls.at(-1).opts.input, /^add-generic-password /);
  assert.match(calls.at(-1).opts.input, new RegExp(Buffer.from('my_sec', 'utf8').toString('hex')));
  assert.equal(macKc.loadSecret(), 'mac_sec');

  const linuxKc = createKeychain({ platform: 'linux', execFileSyncImpl: makeRunner('lin_sec\n') });
  linuxKc.saveSecret('my_sec');
  assert.equal(calls.at(-1).cmd, 'secret-tool');
  assert.equal(calls.at(-1).opts.input, 'my_sec');
  assert.equal(linuxKc.loadSecret(), 'lin_sec');

  const winKc = createKeychain({ platform: 'win32', execFileSyncImpl: makeRunner('win_sec') });
  winKc.saveSecret('my_sec');
  assert.equal(calls.at(-1).cmd, 'powershell.exe');
  assert.equal(winKc.loadSecret(), 'win_sec');
});

test('createKeychain returns null cleanly when item is not found', () => {
  const kc = createKeychain({
    platform: 'darwin',
    execFileSyncImpl: () => {
      const err = new Error('The specified item could not be found in the keychain.');
      err.status = 44;
      throw err;
    }
  });
  assert.equal(kc.loadSecret(), null);
});

test('saveCredentials uses keychain when available and loadConfig reads secret back without plaintext in file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-kc-'));
  const credFile = path.join(tmpDir, 'credentials.json');
  let stored = null;
  const mockKc = {
    isSupported: () => true,
    saveSecret: (sec) => {
      stored = sec;
      return true;
    },
    loadSecret: () => stored
  };

  try {
    const saved = saveCredentials(
      { apiKey: 'pk_test_1234', apiSecret: 'c2VjcmV0X2FiYw==', maxOrderNotional: 'USDT:100,TRY:3500' },
      credFile,
      { useKeychain: true, keychain: mockKc, env: {} }
    );
    assert.equal(saved.secretStorage, 'keychain');

    const rawJson = JSON.parse(fs.readFileSync(credFile, 'utf8'));
    assert.equal(rawJson.defaultPlatform, 'global');
    assert.equal(rawJson.platforms?.global?.secretStorage, 'keychain');
    assert.equal(rawJson.platforms?.global?.apiSecret, undefined);
    assert.equal(rawJson.apiSecret, undefined);

    const cfg = loadConfig({ BTCTURK_CREDENTIALS_FILE: credFile }, { keychain: mockKc });
    assert.equal(cfg.credentialSource, 'keychain');
    assert.equal(cfg.apiKey, 'pk_test_1234');
    assert.equal(cfg.apiSecret, 'c2VjcmV0X2FiYw==');
    assert.equal(resolveMaxOrderNotional(cfg.maxOrderNotional, 'USDT'), '100');
    assert.equal(resolveMaxOrderNotional(cfg.maxOrderNotional, 'TRY'), '3500');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('saveCredentials falls back to 0600 file if keychain fails, and loadConfig rejects mismatched env/file credentials', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-fb-'));
  const credFile = path.join(tmpDir, 'credentials.json');
  const failingKc = {
    isSupported: () => true,
    saveSecret: () => {
      throw new Error('keychain locked');
    },
    loadSecret: () => null
  };

  try {
    const saved = saveCredentials(
      { apiKey: 'pk_file', apiSecret: 'c2VjcmV0X2ZpbGU=' },
      credFile,
      { useKeychain: true, keychain: failingKc, env: {} }
    );
    assert.equal(saved.secretStorage, 'file');
    assert.match(saved.warning, /falling back to 0600/);

    // Env sets ONLY BTCTURK_API_KEY while file has apiSecret -> must fail loudly, NEVER mix
    const cfg = loadConfig({
      BTCTURK_API_KEY: 'pk_env_only',
      BTCTURK_CREDENTIALS_FILE: credFile
    });
    assert.equal(cfg.credentialSource, 'error');
    assert.equal(cfg.apiKey, '');
    assert.equal(cfg.apiSecret, '');
    assert.match(cfg.credentialError, /refusing to mix/i);

    const parsedCap = parseMaxOrderNotional('150');
    assert.equal(resolveMaxOrderNotional(parsedCap, 'BTC'), '150');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Keychain save failures never leak secrets or hex-encoded secrets into warnings or errors', () => {
  const secret = 'super-secret-value-XYZ';
  const hexSecret = Buffer.from(secret, 'utf8').toString('hex');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-leak-'));
  const credFile = path.join(tmpDir, 'credentials.json');

  try {
    const kc = createKeychain({
      platform: 'darwin',
      execFileSyncImpl: () => {
        const err = new Error(`Command failed: security -w ${secret} -X ${hexSecret}`);
        err.status = 36;
        throw err;
      }
    });
    assert.throws(
      () => kc.saveSecret(secret),
      (err) => !err.message.includes(secret) && !err.message.includes(hexSecret) && err.message.includes('36')
    );

    const leakyMockKc = {
      isSupported: () => true,
      saveSecret: () => {
        throw new Error(`leaked ${secret} and ${hexSecret}`);
      }
    };
    const saved = saveCredentials(
      { apiKey: 'pk_test', apiSecret: secret },
      credFile,
      { useKeychain: true, keychain: leakyMockKc, env: {} }
    );
    assert.equal(saved.secretStorage, 'file');
    assert.equal(saved.warning.includes(secret), false);
    assert.equal(saved.warning.includes(hexSecret), false);
    assert.match(saved.warning, /\[REDACTED\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isNotFoundError distinguishes platform missing secrets from real keychain errors', () => {
  const linuxEmpty = createKeychain({
    platform: 'linux',
    execFileSyncImpl: () => {
      const err = new Error('exit 1');
      err.status = 1;
      err.stderr = Buffer.from('');
      throw err;
    }
  });
  assert.equal(linuxEmpty.loadSecret(), null);

  const linuxDbus = createKeychain({
    platform: 'linux',
    execFileSyncImpl: () => {
      const err = new Error('exit 1');
      err.status = 1;
      err.stderr = Buffer.from('Cannot autolaunch D-Bus without X11');
      throw err;
    }
  });
  assert.throws(() => linuxDbus.loadSecret(), /Failed reading secret/);

  const winNotFound = createKeychain({
    platform: 'win32',
    execFileSyncImpl: () => {
      const err = new Error('0x80070490 Element not found');
      err.status = 1;
      throw err;
    }
  });
  assert.equal(winNotFound.loadSecret(), null);

  const winAccessDenied = createKeychain({
    platform: 'win32',
    execFileSyncImpl: () => {
      const err = new Error('Access is denied');
      err.status = 1;
      throw err;
    }
  });
  assert.throws(() => winAccessDenied.loadSecret(), /Failed reading secret/);
});

test('createKeychain strictly validates service/account against injection and rejects control chars in secrets', () => {
  const hostilePayloads = [
    '--version',
    '-w',
    '.leading-dot',
    '_leading-underscore',
    'btcturk"); Start-Process calc; #',
    "btcturk'); Start-Process calc; #",
    '$(whoami)',
    '`id`',
    'svc; rm -rf /',
    'svc name with spaces',
    'svc/../../etc',
    'svc\ninjected',
    '',
    'a'.repeat(65)
  ];

  for (const bad of hostilePayloads) {
    assert.throws(() => createKeychain({ service: bad }), /Invalid keychain service/);
    assert.throws(() => createKeychain({ account: bad }), /Invalid keychain account/);
  }
  assert.throws(() => createKeychain({ service: 123 }), /Invalid keychain service/);
  assert.throws(() => createKeychain({ account: {} }), /Invalid keychain account/);

  const validKc = createKeychain({
    platform: 'win32',
    service: 'btcturk-global.mcp_v1',
    account: 'a'.repeat(64),
    execFileSyncImpl: () => 'ok'
  });
  assert.equal(validKc.service, 'btcturk-global.mcp_v1');
  assert.equal(validKc.account.length, 64);

  assert.throws(() => validKc.saveSecret('line1\nline2'), /control characters/i);
  assert.throws(() => validKc.saveSecret('null\x00byte'), /control characters/i);
});

test('loadSecret and deleteSecret never leak err.stdout or raw child_process error properties', () => {
  const leakedStdout = 'LEAKED_STDOUT_SECRET_VALUE_98765';
  const kc = createKeychain({
    platform: 'darwin',
    execFileSyncImpl: () => {
      const err = new Error(`Command failed: ${leakedStdout}`);
      err.status = 50;
      err.stdout = Buffer.from(`${leakedStdout}\n`, 'utf8');
      err.stderr = Buffer.from('errSecInteractionNotAllowed', 'utf8');
      err.output = [null, err.stdout, err.stderr];
      throw err;
    }
  });

  assert.throws(
    () => kc.loadSecret(),
    (err) => {
      assert.equal(err.message.includes(leakedStdout), false);
      assert.equal(err.stdout, undefined);
      assert.equal(err.stderr, undefined);
      assert.equal(err.output, undefined);
      assert.match(err.message, /errSecInteractionNotAllowed/);
      return true;
    }
  );

  assert.throws(
    () => kc.deleteSecret(),
    (err) => {
      assert.equal(err.message.includes(leakedStdout), false);
      assert.equal(err.stdout, undefined);
      assert.equal(err.output, undefined);
      return true;
    }
  );
});

test('credentials.json refuses symlinks on both saveCredentials and loadConfig, and tightens permissive POSIX modes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-sym-'));
  try {
    const victimFile = path.join(tmpDir, 'victim.json');
    const originalContent = JSON.stringify({ apiKey: 'victim_pk', apiSecret: 'dmljdGltX3NlY3JldA==' });
    fs.writeFileSync(victimFile, originalContent, { mode: 0o600 });

    const symlinkCreds = path.join(tmpDir, 'credentials-link.json');
    fs.symlinkSync(victimFile, symlinkCreds);

    assert.throws(
      () => saveCredentials({ apiKey: 'attacker_pk', apiSecret: 'YXR0YWNrZXJfc2Vj' }, symlinkCreds, { useKeychain: false }),
      /symbolic link/i
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), originalContent);

    const danglingLink = path.join(tmpDir, 'dangling-link.json');
    fs.symlinkSync(path.join(tmpDir, 'does-not-exist.json'), danglingLink);
    assert.throws(
      () => saveCredentials({ apiKey: 'attacker_pk', apiSecret: 'YXR0YWNrZXJfc2Vj' }, danglingLink, { useKeychain: false }),
      /symbolic link/i
    );

    const symCfg = loadConfig({
      BTCTURK_CREDENTIALS_FILE: symlinkCreds,
      BTCTURK_DISABLE_KEYCHAIN: 'true'
    });
    assert.equal(symCfg.credentialSource, 'error');
    assert.equal(symCfg.apiKey, '');
    assert.equal(symCfg.apiSecret, '');
    assert.match(symCfg.credentialError, /symbolic link/i);
    assert.match(symCfg.configError, /symbolic link/i);

    // Atomic 0600 write inside newly created 0700 directory with no leftover .tmp files
    const nestedCreds = path.join(tmpDir, 'subconfig', 'credentials.json');
    saveCredentials({ apiKey: 'pk_atomic', apiSecret: 'c2VjX2F0b21pYw==' }, nestedCreds, { useKeychain: false });
    const dirEntries = fs.readdirSync(path.dirname(nestedCreds));
    assert.deepEqual(dirEntries, ['credentials.json']);

    if (process.platform === 'darwin' || process.platform === 'linux') {
      assert.equal(fs.statSync(path.dirname(nestedCreds)).mode & 0o777, 0o700);
      assert.equal(fs.statSync(nestedCreds).mode & 0o777, 0o600);

      // Overly permissive 0644 file with plaintext secret is automatically tightened to 0600 and warned
      fs.chmodSync(nestedCreds, 0o644);
      assert.equal(fs.statSync(nestedCreds).mode & 0o077, 0o044);

      const tightenedCfg = loadConfig({
        BTCTURK_CREDENTIALS_FILE: nestedCreds,
        BTCTURK_DISABLE_KEYCHAIN: 'true'
      });
      assert.equal(tightenedCfg.credentialSource, 'file');
      assert.equal(fs.statSync(nestedCreds).mode & 0o777, 0o600);
      assert.match(tightenedCfg.securityWarning, /tightened to 0600/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadConfig fails closed on malformed BTCTURK_MAX_ORDER_NOTIONAL, invalid BTCTURK_ALLOW_TRADING, and hostile URLs', () => {
  for (const badCap of ['not-a-number', '-100', '0', '0.00', ',,,', 'USDT:100,', '__PROTO__:100', 'USDT:10:20']) {
    const cfg = loadConfig({
      BTCTURK_API_KEY: 'pk_ok',
      BTCTURK_API_SECRET: 'c2VjcmV0X29r',
      BTCTURK_MAX_ORDER_NOTIONAL: badCap,
      BTCTURK_DISABLE_KEYCHAIN: 'true',
      BTCTURK_CREDENTIALS_FILE: '/nonexistent'
    });
    assert.ok(cfg.maxOrderNotional, `Expected non-null fail-closed cap for "${badCap}"`);
    assert.equal(cfg.maxOrderNotional.invalid, true);
    assert.equal(resolveMaxOrderNotional(cfg.maxOrderNotional, 'USDT'), '0');
    assert.equal(resolveMaxOrderNotional(cfg.maxOrderNotional, 'TRY'), '0');
    assert.match(cfg.configError, /BTCTURK_MAX_ORDER_NOTIONAL/);
    assert.match(cfg.credentialError, /BTCTURK_MAX_ORDER_NOTIONAL/);
  }

  // Prototype property names on quoteSymbol must never resolve Object.prototype methods
  const validCap = parseMaxOrderNotional('USDT:250');
  assert.equal(resolveMaxOrderNotional(validCap, 'toString'), null);
  assert.equal(resolveMaxOrderNotional(validCap, 'constructor'), null);
  assert.equal(resolveMaxOrderNotional(validCap, '__proto__'), null);

  // Tampered non-string maxOrderNotional inside credentials.json must also fail closed
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-cap-'));
  try {
    const credFile = path.join(tmpDir, 'credentials.json');
    fs.writeFileSync(
      credFile,
      JSON.stringify({ apiKey: 'pk_f', apiSecret: 'c2VjX2Y=', maxOrderNotional: { bad: true } }),
      { mode: 0o600 }
    );
    const tamperedCfg = loadConfig({
      BTCTURK_CREDENTIALS_FILE: credFile,
      BTCTURK_DISABLE_KEYCHAIN: 'true'
    });
    assert.equal(tamperedCfg.maxOrderNotional?.invalid, true);
    assert.equal(resolveMaxOrderNotional(tamperedCfg.maxOrderNotional, 'USDT'), '0');
    assert.match(tamperedCfg.credentialError, /BTCTURK_MAX_ORDER_NOTIONAL/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Invalid BTCTURK_ALLOW_TRADING fails closed to false
  const badTradingCfg = loadConfig({
    BTCTURK_ALLOW_TRADING: 'disabled',
    BTCTURK_DISABLE_KEYCHAIN: 'true',
    BTCTURK_CREDENTIALS_FILE: '/nonexistent'
  });
  assert.equal(badTradingCfg.allowTrading, false);
  assert.match(badTradingCfg.configError, /BTCTURK_ALLOW_TRADING/);

  // Invalid BTCTURK_ALLOW_WITHDRAWALS fails closed to false even if credentials.json has allowWithdrawals=true
  const tmpWdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-wd-'));
  try {
    const wdCredFile = path.join(tmpWdDir, 'credentials.json');
    fs.writeFileSync(
      wdCredFile,
      JSON.stringify({ apiKey: 'pk_wd', apiSecret: 'c2VjX3dk', allowWithdrawals: true }),
      { mode: 0o600 }
    );
    const badWdCfg = loadConfig({
      BTCTURK_CREDENTIALS_FILE: wdCredFile,
      BTCTURK_ALLOW_WITHDRAWALS: 'disabled',
      BTCTURK_DISABLE_KEYCHAIN: 'true'
    });
    assert.equal(badWdCfg.allowWithdrawals, false);
    assert.match(badWdCfg.configError, /BTCTURK_ALLOW_WITHDRAWALS/);
  } finally {
    fs.rmSync(tmpWdDir, { recursive: true, force: true });
  }

  // Long slash-heavy URLs complete in O(1)/O(N) without ReDoS backtracking
  const redosStart = Date.now();
  const redosCfg = loadConfig({
    BTCTURK_REST_BASE_URL: `https://api.global.btcturk.com/${'/'.repeat(100_000)}a`,
    BTCTURK_WS_URL: `wss://ws.global.btcturk.com/${'/'.repeat(100_000)}a`,
    BTCTURK_DISABLE_KEYCHAIN: 'true',
    BTCTURK_CREDENTIALS_FILE: '/nonexistent'
  });
  assert.ok(Date.now() - redosStart < 200, 'URL length check must short-circuit without ReDoS');
  assert.equal(redosCfg.restBaseUrl, 'https://api.global.btcturk.com');
  assert.equal(redosCfg.wsUrl, 'wss://ws.global.btcturk.com');
  assert.match(redosCfg.configError, /maximum length/);

  // URL scheme & credential validation + allowInsecureUrls parsing
  const defaultInsecure = loadConfig({ BTCTURK_DISABLE_KEYCHAIN: 'true', BTCTURK_CREDENTIALS_FILE: '/nonexistent' });
  assert.equal(defaultInsecure.allowInsecureUrls, false);

  const explicitInsecure = loadConfig({
    BTCTURK_ALLOW_INSECURE_URLS: 'true',
    BTCTURK_REST_BASE_URL: 'http://127.0.0.1:8080/',
    BTCTURK_WS_URL: 'ws://127.0.0.1:8081',
    BTCTURK_DISABLE_KEYCHAIN: 'true',
    BTCTURK_CREDENTIALS_FILE: '/nonexistent'
  });
  assert.equal(explicitInsecure.allowInsecureUrls, true);
  assert.equal(explicitInsecure.restBaseUrl, 'http://127.0.0.1:8080');
  assert.equal(explicitInsecure.wsUrl, 'ws://127.0.0.1:8081');
  assert.equal(explicitInsecure.credentialError, null);

  for (const badRest of ['ftp://evil.example', 'file:///etc/passwd', 'https://user:pass@api.global.btcturk.com', 'https://api.global.btcturk.com?x=1']) {
    const badCfg = loadConfig({
      BTCTURK_REST_BASE_URL: badRest,
      BTCTURK_DISABLE_KEYCHAIN: 'true',
      BTCTURK_CREDENTIALS_FILE: '/nonexistent'
    });
    assert.equal(badCfg.restBaseUrl, 'https://api.global.btcturk.com');
    assert.match(badCfg.configError, /BTCTURK_REST_BASE_URL/);
    assert.match(badCfg.credentialError, /BTCTURK_REST_BASE_URL/);
  }

  for (const badWs of ['https://ws.global.btcturk.com', 'file:///tmp/ws.sock', 'wss://user:pass@ws.global.btcturk.com', 'not a url']) {
    const badCfg = loadConfig({
      BTCTURK_WS_URL: badWs,
      BTCTURK_DISABLE_KEYCHAIN: 'true',
      BTCTURK_CREDENTIALS_FILE: '/nonexistent'
    });
    assert.equal(badCfg.wsUrl, 'wss://ws.global.btcturk.com');
    assert.match(badCfg.configError, /BTCTURK_WS_URL/);
    assert.match(badCfg.credentialError, /BTCTURK_WS_URL/);
  }
});

test('Dual-platform config isolates Global and Kripto credentials, keychain accounts, and fails closed on invalid BTCTURK_PLATFORM/Kripto URLs', () => {
  assert.equal(getKeychainAccount('global'), 'global-api-secret');
  assert.equal(getKeychainAccount('kripto'), 'kripto-api-secret');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btcturk-dual-'));
  const credFile = path.join(tmpDir, 'credentials.json');
  const store = new Map();
  const makeMockKc = (acct) => ({
    isSupported: () => true,
    saveSecret: (sec) => {
      store.set(acct, sec);
      return true;
    },
    loadSecret: () => store.get(acct) ?? null
  });
  const globalKc = makeMockKc('global-api-secret');
  const kriptoKc = makeMockKc('kripto-api-secret');

  try {
    saveCredentials(
      { platform: 'global', apiKey: 'pk_global', apiSecret: 'Z2xvYmFsX3NlY3JldA==' },
      credFile,
      { useKeychain: true, keychain: globalKc, env: {} }
    );
    saveCredentials(
      { platform: 'kripto', defaultPlatform: 'kripto', apiKey: 'pk_kripto', apiSecret: 'a3JpcHRvX3NlY3JldA==' },
      credFile,
      { useKeychain: true, keychain: kriptoKc, env: {} }
    );

    const cfg = loadConfig(
      { BTCTURK_CREDENTIALS_FILE: credFile },
      { keychain: globalKc, kriptoKeychain: kriptoKc }
    );
    assert.equal(cfg.defaultPlatform, 'kripto');
    assert.equal(cfg.platform, 'kripto');
    assert.equal(cfg.apiKey, 'pk_kripto');
    assert.equal(cfg.apiSecret, 'a3JpcHRvX3NlY3JldA==');
    assert.equal(cfg.platforms.global.apiKey, 'pk_global');
    assert.equal(cfg.platforms.global.apiSecret, 'Z2xvYmFsX3NlY3JldA==');
    assert.equal(cfg.platforms.global.restBaseUrl, 'https://api.global.btcturk.com');
    assert.equal(cfg.platforms.kripto.restBaseUrl, 'https://api.btcturk.com');
    assert.equal(cfg.platforms.kripto.graphBaseUrl, 'https://graph-api.btcturk.com');
    assert.equal(cfg.platforms.kripto.wsUrl, 'wss://ws-feed-pro.btcturk.com');

    // Invalid BTCTURK_PLATFORM fails closed to global with configError
    const badPlat = loadConfig({
      BTCTURK_PLATFORM: 'futures',
      BTCTURK_CREDENTIALS_FILE: '/nonexistent',
      BTCTURK_DISABLE_KEYCHAIN: 'true'
    });
    assert.equal(badPlat.defaultPlatform, 'global');
    assert.match(badPlat.configError, /BTCTURK_PLATFORM/);

    // Invalid Kripto Graph/REST/WS URL fails closed to defaults
    const badKriptoUrl = loadConfig({
      BTCTURK_PLATFORM: 'kripto',
      BTCTURK_KRIPTO_GRAPH_BASE_URL: 'ftp://bad.example',
      BTCTURK_CREDENTIALS_FILE: '/nonexistent',
      BTCTURK_DISABLE_KEYCHAIN: 'true'
    });
    assert.equal(badKriptoUrl.platforms.kripto.graphBaseUrl, 'https://graph-api.btcturk.com');
    assert.match(badKriptoUrl.configError, /BTCTURK_KRIPTO_GRAPH_BASE_URL/);
    assert.match(badKriptoUrl.credentialError, /BTCTURK_KRIPTO_GRAPH_BASE_URL/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
