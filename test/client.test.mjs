import assert from 'node:assert/strict';
import test from 'node:test';
import { BtcTurkGlobalClient } from '../server/client.mjs';
import { SlidingWindowRateLimiter } from '../server/rate-limiter.mjs';

function makeConfig(overrides = {}) {
  return {
    apiKey: 'test-key',
    apiSecret: Buffer.from('test-secret-32-bytes-for-hmac-sha256').toString('base64'),
    nonceMs: 5000,
    allowTrading: true,
    allowWithdrawals: false,
    maxOrderNotional: null,
    restBaseUrl: 'https://api.global.btcturk.com',
    wsUrl: 'wss://ws.global.btcturk.com',
    credentialsFile: '/tmp/unused.json',
    credentialSource: 'env',
    secretStorage: 'env',
    credentialError: null,
    ...overrides
  };
}

function mockFetch(handler) {
  return async (url, init) => {
    const res = await handler(url, init);
    const status = res.status ?? 200;
    const headers = new Headers(res.headers ?? {});
    const textBody = res.body === null || res.body === undefined
      ? ''
      : typeof res.body === 'string'
        ? res.body
        : JSON.stringify(res.body);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers,
      text: async () => textBody
    };
  };
}

test('Route table verifies all 26 documented REST endpoints (method, path, auth, and permission group)', async () => {
  const routes = [
    // Public (9)
    { call: (c) => c.getExchangeInfo({ forceRefresh: true }), method: 'GET', path: '/api/v2/server/exchangeinfo', auth: false },
    { call: (c) => c.getTicker({ pairSymbol: 'BTCUSDT' }), method: 'GET', path: '/api/v2/ticker', auth: false },
    { call: (c) => c.getTickerByCurrency({ symbol: 'USDT' }), method: 'GET', path: '/api/v2/ticker/currency', auth: false },
    { call: (c) => c.getOrderbook({ pairSymbol: 'BTCUSDT' }), method: 'GET', path: '/api/v2/orderbook', auth: false },
    { call: (c) => c.getTrades({ pairSymbol: 'BTCUSDT' }), method: 'GET', path: '/api/v2/trades', auth: false },
    { call: (c) => c.getPairs(), method: 'GET', path: '/api/v1/pairs', auth: false, raw: true },
    { call: (c) => c.getCurrencies(), method: 'GET', path: '/api/v1/currencies', auth: false, raw: true },
    { call: (c) => c.getCurrencyChannels(), method: 'GET', path: '/api/v2/currency-channels', auth: false, raw: true },
    { call: (c) => c.getCryptoChannels(), method: 'GET', path: '/api/v2/crypto-channels', auth: false, raw: true },
    // Private (17)
    { call: (c) => c.getBalances(), method: 'GET', path: '/api/v1/users/balances', auth: true, perm: 'Total Funds' },
    { call: (c) => c.getTradeTransactions(), method: 'GET', path: '/api/v1/users/transactions/trade', auth: true, perm: 'Account' },
    { call: (c) => c.getCryptoTransactions(), method: 'GET', path: '/api/v1/users/transactions/crypto', auth: true, perm: 'Account' },
    { call: (c) => c.getTradeVolumes({ startDate: '2026-01-01', endDate: '2026-01-10' }), method: 'GET', path: '/api/v1/volumes', auth: true, perm: 'Account', raw: true },
    { call: (c) => c.getOpenOrders(), method: 'GET', path: '/api/v1/openOrders', auth: true, perm: 'Trade' },
    { call: (c) => c.getAllOrders({ pairSymbol: 'BTCUSDT' }), method: 'GET', path: '/api/v1/allOrders', auth: true, perm: 'Trade' },
    { call: (c) => c.getOrder({ orderId: 123 }), method: 'GET', path: '/api/v1/order/123', auth: true, perm: 'Trade' },
    { call: (c) => c.submitOrder({ pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'market', quantity: '12' }), method: 'POST', path: '/api/v1/order', auth: true, perm: 'Trade' },
    { call: (c) => c.cancelOrder({ id: 123 }), method: 'DELETE', path: '/api/v1/order/123', auth: true, perm: 'Trade' },
    { call: (c) => c.cancelMultipleOrders({ ids: [1, 2] }), method: 'DELETE', path: '/api/v1/order', auth: true, perm: 'Trade' },
    { call: (c) => c.listCryptoDepositAddresses({ currencyChannelId: 43 }), method: 'GET', path: '/api/v1/crypto-deposit-addresses', auth: true, perm: 'Crypto Asset Withdrawal', raw: true },
    { call: (c) => c.getCryptoDepositAddress({ id: 10 }), method: 'GET', path: '/api/v1/crypto-deposit-addresses/10', auth: true, perm: 'Crypto Asset Withdrawal', raw: true },
    { call: (c) => c.listCryptoWithdrawalAddresses(), method: 'GET', path: '/api/v1/crypto-withdrawal-addresses', auth: true, perm: 'Crypto Asset Withdrawal', raw: true },
    { call: (c) => c.getCryptoWithdrawalAddress({ id: 11 }), method: 'GET', path: '/api/v1/crypto-withdrawal-addresses/11', auth: true, perm: 'Crypto Asset Withdrawal', raw: true },
    { call: (c) => c.createCryptoWithdrawal({ asset: 'BTC', amount: '0.1', address: 'bc1qxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' }), method: 'POST', path: '/api/v1/crypto-withdrawals', auth: true, perm: 'Crypto Asset Withdrawal' },
    { call: (c) => c.listCryptoWithdrawals({ uniqueTransactionId: 'b1a2c3d4-e5f6-4789-8abc-def123456789' }), method: 'GET', path: '/api/v1/crypto-withdrawals', auth: true, perm: 'Crypto Asset Withdrawal', raw: true },
    { call: (c) => c.getCryptoWithdrawal({ id: 77 }), method: 'GET', path: '/api/v1/crypto-withdrawals/77', auth: true, perm: 'Crypto Asset Withdrawal', raw: true }
  ];

  assert.equal(routes.length, 26);

  for (const r of routes) {
    let seen;
    const client = new BtcTurkGlobalClient({
      config: makeConfig(),
      rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
      fetchImpl: mockFetch((url, init) => {
        seen = { pathname: new URL(url).pathname, method: init.method, headers: init.headers };
        return { body: r.raw ? [] : { success: true, code: 0, data: {} } };
      })
    });
    await r.call(client);
    assert.equal(seen.method, r.method, `${r.path} method`);
    assert.equal(seen.pathname, r.path, `${r.path} path`);
    if (r.auth) {
      assert.ok(seen.headers['X-PCK'], `${r.path} requires X-PCK`);
      assert.ok(seen.headers['X-Signature'], `${r.path} requires X-Signature`);
    } else {
      assert.equal(seen.headers['X-PCK'], undefined, `${r.path} must be unauthenticated`);
    }

    if (r.auth && r.perm) {
      const client401 = new BtcTurkGlobalClient({
        config: makeConfig(),
        rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
        fetchImpl: mockFetch(() => ({ status: 401, body: '' }))
      });
      await assert.rejects(
        () => r.call(client401),
        (err) => err.status === 401 && err.hint.includes(r.perm)
      );
    }
  }
});

test('submitOrder omits price for market orders, normalizes trailing zeros, and preserves newOrderClientId on timeout', async () => {
  let sentBody = null;
  const clientOk = new BtcTurkGlobalClient({
    config: makeConfig(),
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
    fetchImpl: mockFetch((_url, init) => {
      sentBody = JSON.parse(init.body);
      return { body: { success: true, code: 0, data: { id: 1 } } };
    })
  });

  await clientOk.submitOrder({
    pairSymbol: 'BTCUSDT',
    orderType: 'buy',
    orderMethod: 'market',
    quantity: '12.00',
    price: '85000'
  });
  assert.equal('price' in sentBody, false);
  assert.equal(sentBody.quantity, '12');

  const clientTimeout = new BtcTurkGlobalClient({
    config: makeConfig(),
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
    requestTimeoutMs: 25,
    fetchImpl: (_url, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      })
  });

  await assert.rejects(
    () => clientTimeout.submitOrder({ pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'market', quantity: '12' }),
    (err) =>
      err.status === 503 &&
      typeof err.data?.newOrderClientId === 'string' &&
      err.data.newOrderClientId.length > 0 &&
      err.hint.includes(err.data.newOrderClientId)
  );

  await assert.rejects(
    () =>
      clientTimeout.createCryptoWithdrawal({
        asset: 'BTC',
        amount: '0.1',
        address: 'bc1qxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
      }),
    (err) =>
      err.status === 503 &&
      typeof err.data?.uniqueTransactionId === 'string' &&
      err.hint.includes(err.data.uniqueTransactionId)
  );
});

test('GET retries once on 429 when Retry-After is small, while POST never auto-retries on 429', async () => {
  const sleeps = [];
  let getCalls = 0;
  const getClient = new BtcTurkGlobalClient({
    config: makeConfig(),
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: mockFetch(() => {
      getCalls += 1;
      if (getCalls === 1) {
        return { status: 429, headers: { 'Retry-After': '1' }, body: { success: false, code: 8018, message: 'TOO_MANY_REQUESTS' } };
      }
      return { body: { success: true, code: 0, data: [{ pair: 'BTCUSDT' }] } };
    })
  });

  const ticker = await getClient.getTicker({ pairSymbol: 'BTCUSDT' });
  assert.equal(getCalls, 2);
  assert.deepEqual(sleeps, [1000]);
  assert.equal(ticker.data[0].pair, 'BTCUSDT');

  let postCalls = 0;
  const postClient = new BtcTurkGlobalClient({
    config: makeConfig(),
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
    sleepFn: async () => {},
    fetchImpl: mockFetch(() => {
      postCalls += 1;
      return { status: 429, headers: { 'Retry-After': '1' }, body: { success: false, code: 8018, message: 'TOO_MANY_REQUESTS' } };
    })
  });

  await assert.rejects(
    () => postClient.submitOrder({ pairSymbol: 'BTCUSDT', orderType: 'buy', orderMethod: 'market', quantity: '12' }),
    (err) => err.status === 429 && err.code === 8018
  );
  assert.equal(postCalls, 1);
});

test('getTradeTransactions strips empty arrays/null/"" before exclusivity checks and fails loudly on credentialError', async () => {
  let seenUrl = '';
  const client = new BtcTurkGlobalClient({
    config: makeConfig(),
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
    fetchImpl: mockFetch((url) => {
      seenUrl = url;
      return { body: { success: true, code: 0, data: [] } };
    })
  });

  await client.getTradeTransactions({ orderId: 999, type: [], symbol: [], pairSymbol: '', startDate: null });
  assert.match(seenUrl, /\?orderId=999$/);

  await assert.rejects(
    () => client.getTradeTransactions({ orderId: 123, pairSymbol: 'BTCUSDT' }),
    (err) => err.code === 1038 && err.source === 'local'
  );

  const badCfgClient = new BtcTurkGlobalClient({
    config: makeConfig({ apiKey: '', apiSecret: '', credentialError: 'Incomplete credentials in environment' }),
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 })
  });
  await assert.rejects(
    () => badCfgClient.getBalances(),
    (err) => err.status === 401 && err.source === 'local' && err.message.includes('Incomplete credentials')
  );
});

test('SlidingWindowRateLimiter enforces short window (3/500ms) separately from min spacing (200ms)', async () => {
  let fakeNow = 1000;
  const shortDelays = [];
  const shortLimiter = new SlidingWindowRateLimiter({
    shortWindowMs: 500,
    shortMax: 3,
    longWindowMs: 10000,
    longMax: 60,
    minSpacingMs: 0,
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      shortDelays.push(ms);
      fakeNow += ms;
    }
  });

  await shortLimiter.acquire();
  await shortLimiter.acquire();
  await shortLimiter.acquire();
  await shortLimiter.acquire(); // Must hit 3/500ms window and wait 501ms
  assert.deepEqual(shortDelays, [501]);

  let fakeNow2 = 1000;
  const spacingDelays = [];
  const spacingLimiter = new SlidingWindowRateLimiter({
    minSpacingMs: 200,
    nowFn: () => fakeNow2,
    sleepFn: async (ms) => {
      spacingDelays.push(ms);
      fakeNow2 += ms;
    }
  });
  await spacingLimiter.acquire();
  await spacingLimiter.acquire();
  await spacingLimiter.acquire();
  assert.deepEqual(spacingDelays, [200, 200]);
});

test('getExchangeInfoWithMeta adjusts serverTime using Cloudflare Age header for accurate clock skew', async () => {
  let fakeNow = 1_750_000_028_000;
  const client = new BtcTurkGlobalClient({
    config: makeConfig(),
    nowFn: () => {
      fakeNow += 20;
      return fakeNow;
    },
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
    fetchImpl: mockFetch(() => ({
      status: 200,
      headers: {
        age: '28',
        'cf-cache-status': 'HIT',
        date: new Date(1_750_000_028_000).toUTCString()
      },
      body: {
        success: true,
        code: 0,
        data: {
          serverTime: 1_750_000_000_000,
          symbols: [{ name: 'BTCUSDT' }]
        }
      }
    }))
  });

  const { timing } = await client.getExchangeInfoWithMeta({ forceRefresh: true });
  assert.equal(timing.cdnAgeSeconds, 28);
  assert.equal(timing.cfCacheStatus, 'HIT');
  assert.equal(timing.adjustedServerTimeMs, 1_750_000_028_000);
  assert.ok(Math.abs(timing.estimatedClockSkewMs) < 100, `Expected skew near 0, got ${timing.estimatedClockSkewMs}`);
});

test('X-Stamp is generated after rateLimiter.acquire() resolves so queued requests keep fresh stamps', async () => {
  let fakeNow = 1_750_000_000_000;
  let sentStamp = null;
  const queuedLimiter = {
    async acquire() {
      fakeNow += 6000; // Simulate 6s wait in rate-limit queue
    }
  };
  const client = new BtcTurkGlobalClient({
    config: makeConfig(),
    nowFn: () => fakeNow,
    rateLimiter: queuedLimiter,
    fetchImpl: mockFetch((_url, init) => {
      sentStamp = Number(init.headers['X-Stamp']);
      return { body: { success: true, code: 0, data: [] } };
    })
  });

  await client.getBalances();
  assert.equal(sentStamp, 1_750_000_006_000);
});

test('Request timeout covers response.text() body read and 401 errors preserve API body metadata', async () => {
  const stalledBodyClient = new BtcTurkGlobalClient({
    config: makeConfig(),
    requestTimeoutMs: 25,
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
    fetchImpl: async (_url, init) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: () =>
        new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => {
            const e = new Error('aborted during body');
            e.name = 'AbortError';
            reject(e);
          });
        })
    })
  });

  await assert.rejects(
    () => stalledBodyClient.getBalances(),
    (err) => err.status === 503 && err.message.includes('timed out')
  );

  const client401 = new BtcTurkGlobalClient({
    config: makeConfig(),
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
    fetchImpl: mockFetch(() => ({
      status: 401,
      body: { code: 1001, message: 'INVALID_TIMESTAMP', data: { skew: 9000 } }
    }))
  });

  await assert.rejects(
    () => client401.getBalances(),
    (err) =>
      err.status === 401 &&
      err.code === 1001 &&
      err.apiMessage === 'INVALID_TIMESTAMP' &&
      err.data?.skew === 9000 &&
      err.hint.includes('Total Funds')
  );
});
