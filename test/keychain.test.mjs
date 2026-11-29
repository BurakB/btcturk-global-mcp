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
  assert.ok(calls.at(-1).args.includes('add-generic-password'));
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
