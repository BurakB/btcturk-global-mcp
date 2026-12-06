import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
  buildAuthHeaders,
  buildWsAuthMessage,
  computeSignature,
  createStampGenerator,
  normalizeNonceMs
} from '../server/auth.mjs';

test('computeSignature matches Authentication V1 HMAC-SHA256 specification', () => {
  const apiKey = 'test-public-key';
  const rawSecret = Buffer.from('super-secret-bytes-32-chars-long', 'utf8');
  const apiSecret = rawSecret.toString('base64');
  const stamp = 1735866257711;

  const expected = createHmac('sha256', rawSecret)
    .update(`${apiKey}${stamp}`, 'utf8')
    .digest('base64');

  assert.equal(computeSignature(apiKey, apiSecret, stamp), expected);
});

test('createStampGenerator produces strictly monotonic timestamps even when clock stalls', () => {
  const nextStamp = createStampGenerator(() => 1735866257711);
  const s1 = nextStamp();
  const s2 = nextStamp();
  const s3 = nextStamp();
  assert.equal(s1, 1735866257711);
  assert.equal(s2, 1735866257712);
  assert.equal(s3, 1735866257713);
});

test('normalizeNonceMs omits <=0 and clamps >60000 down to 60000', () => {
  assert.equal(normalizeNonceMs(undefined), undefined);
  assert.equal(normalizeNonceMs(0), undefined);
  assert.equal(normalizeNonceMs(-500), undefined);
  assert.equal(normalizeNonceMs(5000), 5000);
  assert.equal(normalizeNonceMs(999999), 60000);
});

test('buildAuthHeaders and buildWsAuthMessage share identical signature and optional nonce', () => {
  const apiKey = 'pk_123';
  const apiSecret = Buffer.from('secret_abc').toString('base64');
  const stamp = 1735866257711;

  const headers = buildAuthHeaders({ apiKey, apiSecret, stamp, nonceMs: 75000 });
  assert.equal(headers['X-PCK'], apiKey);
  assert.equal(headers['X-Stamp'], String(stamp));
  assert.equal(headers['X-Nonce'], '60000');

  const wsMsg = buildWsAuthMessage({ apiKey, apiSecret, stamp, nonceMs: 75000 });
  assert.equal(wsMsg[0], 114);
  assert.equal(wsMsg[1].type, 114);
  assert.equal(wsMsg[1].publicKey, apiKey);
  assert.equal(wsMsg[1].timestamp, stamp);
  assert.equal(wsMsg[1].nonce, 60000);
  assert.equal(wsMsg[1].signature, headers['X-Signature']);
});

test('auth rejects HTTP header injection / control characters in apiKey, stamp, and malformed Base64 apiSecret', () => {
  const validSecret = Buffer.from('valid-secret-key-bytes').toString('base64');
  const validStamp = 1735866257711;

  for (const badKey of [
    'pk_123\r\nX-Injected: evil',
    'pk_123\ninjected',
    'pk_123\x00null',
    'pk_123\twith-tab',
    'pk with space',
    '   '
  ]) {
    assert.throws(() => buildAuthHeaders({ apiKey: badKey, apiSecret: validSecret, stamp: validStamp }), /BTCTURK_API_KEY/);
    assert.throws(() => buildWsAuthMessage({ apiKey: badKey, apiSecret: validSecret, stamp: validStamp }), /BTCTURK_API_KEY/);
  }

  for (const badSecret of [
    'not-valid-base64!!!',
    'abc', // invalid mod-4 length
    'ab==', // non-canonical padding bits
    `${validSecret}\r\nX-Leak: 1`,
    `${validSecret}\x00`,
    '   '
  ]) {
    assert.throws(() => computeSignature('pk_123', badSecret, validStamp), /BTCTURK_API_SECRET/);
  }

  for (const badStamp of [
    '1735866257711\r\nX-Injected: 1',
    '1735866257711\x00',
    '0',
    '-500',
    NaN,
    Infinity,
    0,
    -1,
    Number.MAX_SAFE_INTEGER + 2,
    'not-a-timestamp'
  ]) {
    assert.throws(() => buildAuthHeaders({ apiKey: 'pk_123', apiSecret: validSecret, stamp: badStamp }), /X-Stamp/);
  }

  assert.equal(normalizeNonceMs(0.5), undefined);
  assert.equal(normalizeNonceMs(true), undefined);
  assert.equal(normalizeNonceMs('   '), undefined);
});
