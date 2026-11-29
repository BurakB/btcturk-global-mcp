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
