import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, parseMaxOrderNotional, resolveMaxOrderNotional, saveCredentials } from '../server/config.mjs';
import { createKeychain } from '../server/keychain.mjs';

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
    assert.equal(rawJson.secretStorage, 'keychain');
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
