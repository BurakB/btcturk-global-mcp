import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BtcTurkGlobalClient } from '../server/client.mjs';
import { loadConfig } from '../server/config.mjs';
import { startMcpStdioServer } from '../server/mcp-server.mjs';
import { SlidingWindowRateLimiter } from '../server/rate-limiter.mjs';
import { createResourcesAndPrompts } from '../server/resources.mjs';
import { createTools } from '../server/tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('MCP stdio server uses compact JSON without redundant structuredContent and preserves stdout purity', async () => {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.mjs')], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      BTCTURK_API_KEY: '',
      BTCTURK_API_SECRET: '',
      BTCTURK_DISABLE_KEYCHAIN: 'true',
      BTCTURK_CREDENTIALS_FILE: path.join(REPO_ROOT, 'test', 'nonexistent-credentials.json')
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const responses = [];
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const parsed = JSON.parse(line);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    assert.ok(items.every((item) => item.jsonrpc === '2.0'));
    responses.push(parsed);
  });

  function send(obj) {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  async function waitForCount(n) {
    const deadline = Date.now() + 5000;
    while (responses.length < n && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(responses.length >= n, `Expected at least ${n} responses, got ${responses.length}`);
  }

  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test-harness', version: '1.0' } }
    });
    await waitForCount(1);
    assert.equal(responses[0].result.protocolVersion, '2025-11-25');
    assert.equal(responses[0].result.serverInfo.name, 'btcturk-global-mcp');

    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
    send({ jsonrpc: '2.0', id: 4, method: 'prompts/list' });
    send({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'btcturk://docs/error-codes' } });
    send({ jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'market-overview', arguments: { pairSymbol: 'BTCUSDT' } } });
    send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'btcturk_account_status', arguments: { checkServerTime: false } } });
    send({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'btcturk_create_crypto_withdrawal',
        arguments: {
          asset: 'TRC20USDT',
          amount: '10',
          address: 'TXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX'
        }
      }
    });

    await waitForCount(8);

    const toolsList = responses.find((r) => r.id === 2).result.tools;
    assert.equal(toolsList.length, 29);
    assert.ok(toolsList.every((t) => t.annotations && typeof t.annotations.readOnlyHint === 'boolean'));

    const resourcesList = responses.find((r) => r.id === 3).result.resources;
    assert.equal(resourcesList.length, 3);

    const promptsList = responses.find((r) => r.id === 4).result.prompts;
    assert.equal(promptsList.length, 4);

    const errorDoc = responses.find((r) => r.id === 5).result.contents[0].text;
    assert.match(errorDoc, /DUPLICATE_CLIENT_ORDER_ID/);

    const promptRes = responses.find((r) => r.id === 6).result;
    assert.match(promptRes.messages[0].content.text, /BTCUSDT/);

    const statusRes = responses.find((r) => r.id === 7).result;
    assert.equal(statusRes.isError, false);
    assert.equal('structuredContent' in statusRes, false);
    assert.equal(statusRes.content[0].text.includes('\n'), false, 'Tool output must be compact JSON');
    const parsedStatus = JSON.parse(statusRes.content[0].text);
    assert.equal(parsedStatus.configured, false);
    assert.equal(parsedStatus.allowWithdrawals, false);

    const withdrawRes = responses.find((r) => r.id === 8).result;
    assert.equal(withdrawRes.isError, true);
    assert.match(withdrawRes.content[0].text, /BTCTURK_ALLOW_WITHDRAWALS/);

    // H1: Non-object primitive JSON lines must return -32600 without crashing the server.
    const countBeforePrimitives = responses.length;
    child.stdin.write('5\n"hello"\ntrue\nnull\n');
    send({ jsonrpc: '2.0', id: 9, method: 'ping' });
    await waitForCount(countBeforePrimitives + 5);
    const pingRes = responses.find((r) => r.id === 9);
    assert.deepEqual(pingRes.result, {});
    const invalidErrors = responses.slice(countBeforePrimitives, countBeforePrimitives + 4);
    assert.ok(invalidErrors.every((r) => r.error?.code === -32600 && r.id === null));

    // M12: Incoming client JSON-RPC response must receive NO reply; batch requests return array; [] -> -32600.
    const countBeforeBatch = responses.length;
    send({ jsonrpc: '2.0', id: 99, result: {} });
    child.stdin.write(
      JSON.stringify([
        { jsonrpc: '2.0', id: 10, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 11, method: 'unknown/method' }
      ]) + '\n'
    );
    child.stdin.write('[]\n');
    await waitForCount(countBeforeBatch + 2);
    assert.equal(responses.find((r) => r.id === 99), undefined);
    const batchReply = responses.slice(countBeforeBatch).find((r) => Array.isArray(r));
    const emptyBatchErr = responses.slice(countBeforeBatch).find((r) => !Array.isArray(r));
    assert.ok(Array.isArray(batchReply) && batchReply.length === 2);
    assert.equal(batchReply[0].id, 10);
    assert.equal(batchReply[1].error.code, -32601);
    assert.equal(emptyBatchErr?.error?.code, -32600);
  } finally {
    rl.close();
    child.stdin.end();
    child.kill();
  }
});

test('Tools enforce BTCTURK_MAX_ORDER_NOTIONAL, compute live market fill estimate, and support summaryOnly exchangeinfo', async () => {
  const config = loadConfig({
    BTCTURK_API_KEY: 'pk_test',
    BTCTURK_API_SECRET: Buffer.from('sec_test').toString('base64'),
    BTCTURK_MAX_ORDER_NOTIONAL: 'USDT:100,TRY:3500',
    BTCTURK_DISABLE_KEYCHAIN: 'true',
    BTCTURK_CREDENTIALS_FILE: '/nonexistent'
  });

  let orderPostAttempted = false;
  const client = new BtcTurkGlobalClient({
    config,
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
    fetchImpl: async (url, init) => {
      if (url.includes('/api/v2/server/exchangeinfo')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: {
              timeZone: 'UTC',
              serverTime: 1735866257711,
              symbols: [
                {
                  name: 'BTCUSDT',
                  status: 'TRADING',
                  numerator: 'BTC',
                  denominator: 'USDT',
                  numeratorScale: 8,
                  denominatorScale: 0,
                  orderMethods: ['MARKET', 'LIMIT'],
                  filters: [{ filterType: 'PRICE_FILTER', minPrice: '50000', maxPrice: '150000', minExchangeValue: '10' }]
                }
              ],
              currencies: [{ symbol: 'BTC' }, { symbol: 'USDT' }]
            }
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v2/orderbook')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: {
              bids: [['80000', '1']],
              asks: [['80100', '1']]
            }
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v1/order') && init.method === 'POST') {
        orderPostAttempted = true;
        return new Response(JSON.stringify({ success: true, code: 0, data: { id: 55 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
    }
  });

  const tools = createTools({ client, config });

  const summary = await tools.callTool('btcturk_get_exchange_info', {});
  assert.equal(summary.data.currencies, undefined);
  assert.equal(summary.data.symbols[0].minExchangeValue, '10');
  assert.match(summary.data.note, /compact summary/i);

  const fullInfo = await tools.callTool('btcturk_get_exchange_info', { full: true });
  assert.ok(Array.isArray(fullInfo.data.currencies));
  assert.equal(fullInfo.data.currencies.length, 2);

  const val = await tools.callTool('btcturk_validate_order', {
    pairSymbol: 'BTCUSDT',
    orderType: 'sell',
    orderMethod: 'market',
    quantity: '0.002'
  });
  assert.equal(val.marketEstimate.estimatedQuoteAmount, '160');
  assert.equal(val.notionalCap.withinLimit, false);
  assert.ok(val.warnings.some((w) => w.includes('BTCTURK_MAX_ORDER_NOTIONAL')));

  await assert.rejects(
    () =>
      tools.callTool('btcturk_submit_order', {
        pairSymbol: 'BTCUSDT',
        orderType: 'sell',
        orderMethod: 'market',
        quantity: '0.002'
      }),
    (err) => err.status === 403 && err.source === 'local'
  );
  assert.equal(orderPostAttempted, false);

  // Market sell exceeding visible 1 BTC depth (and cap) must also fail closed.
  await assert.rejects(
    () =>
      tools.callTool('btcturk_submit_order', {
        pairSymbol: 'BTCUSDT',
        orderType: 'sell',
        orderMethod: 'market',
        quantity: '2'
      }),
    (err) => err.status === 403 && err.source === 'local'
  );
  assert.equal(orderPostAttempted, false);

  // M7: validateBeforeSubmit=false still computes limit/market-buy estimatedTotal for cap enforcement.
  const okLimitNoVal = await tools.callTool('btcturk_submit_order', {
    pairSymbol: 'BTCUSDT',
    orderType: 'buy',
    orderMethod: 'limit',
    quantity: '0.0005',
    price: '80000',
    validateBeforeSubmit: false
  });
  assert.equal(okLimitNoVal.success, true);

  await assert.rejects(
    () =>
      tools.callTool('btcturk_submit_order', {
        pairSymbol: 'BTCUSDT',
        orderType: 'buy',
        orderMethod: 'limit',
        quantity: '0.002',
        price: '80000',
        validateBeforeSubmit: false
      }),
    (err) => err.status === 403 && err.source === 'local'
  );

  const okRes = await tools.callTool('btcturk_submit_order', {
    pairSymbol: 'BTCUSDT',
    orderType: 'buy',
    orderMethod: 'market',
    quantity: '50'
  });
  assert.equal(orderPostAttempted, true);
  assert.equal(okRes.success, true);
});

test('Notional cap fails closed on partial market sell below cap, and stdio handles batch/EPIPE/close', async () => {
  const config = loadConfig({
    BTCTURK_API_KEY: 'pk_test',
    BTCTURK_API_SECRET: Buffer.from('sec_test').toString('base64'),
    BTCTURK_MAX_ORDER_NOTIONAL: 'USDT:100',
    BTCTURK_DISABLE_KEYCHAIN: 'true',
    BTCTURK_CREDENTIALS_FILE: '/nonexistent'
  });
  let postCount = 0;
  const client = new BtcTurkGlobalClient({
    config,
    rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
    fetchImpl: async (url) => {
      if (url.includes('/api/v2/server/exchangeinfo')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: {
              symbols: [
                {
                  name: 'ALTUSDT',
                  status: 'TRADING',
                  numerator: 'ALT',
                  denominator: 'USDT',
                  numeratorScale: 2,
                  denominatorScale: 2,
                  orderMethods: ['MARKET', 'LIMIT'],
                  filters: [{ filterType: 'PRICE_FILTER', minPrice: '1', maxPrice: '100', minExchangeValue: '10' }]
                }
              ]
            }
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v2/orderbook')) {
        // Partial book only holds 80 USDT worth of bids (< 100 cap), while order asks for 500 ALT (~500 USDT).
        return new Response(JSON.stringify({ success: true, code: 0, data: { bids: [['1', '80']], asks: [['1', '80']] } }), { status: 200 });
      }
      postCount += 1;
      return new Response(JSON.stringify({ success: true, code: 0, data: { id: 1 } }), { status: 200 });
    }
  });
  const tools = createTools({ client, config });

  await assert.rejects(
    () =>
      tools.callTool('btcturk_submit_order', {
        pairSymbol: 'ALTUSDT',
        orderType: 'sell',
        orderMethod: 'market',
        quantity: '500'
      }),
    (err) => err.status === 403 && err.message.includes('depth is insufficient')
  );
  assert.equal(postCount, 0);

  // Batch & EPIPE safety on startMcpStdioServer
  const input = new PassThrough();
  const output = new EventEmitter();
  const written = [];
  output.destroyed = false;
  output.writableEnded = false;
  output.write = (chunk) => {
    written.push(chunk);
    return true;
  };
  let closed = false;
  const server = startMcpStdioServer({
    toolRegistry: tools,
    resourceRegistry: createResourcesAndPrompts(),
    input,
    output,
    onClose: () => {
      closed = true;
    }
  });

  // Ignore response message, handle batch skipping notification, and ignore EPIPE on output
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} })}\n`);
  input.write(
    `${JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'unknown/method' }
    ])}\n`
  );
  input.write('[]\n');
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(written.length, 2);
  const parsedWrites = written.map((w) => JSON.parse(w));
  const batchOut = parsedWrites.find((x) => Array.isArray(x));
  const emptyErr = parsedWrites.find((x) => !Array.isArray(x));
  assert.ok(Array.isArray(batchOut) && batchOut.length === 2);
  assert.equal(batchOut[0].id, 1);
  assert.equal(batchOut[1].error.code, -32601);
  assert.equal(emptyErr?.error?.code, -32600);

  const epipeErr = new Error('broken pipe');
  epipeErr.code = 'EPIPE';
  output.emit('error', epipeErr);
  input.end();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(closed, true);
  server.close();
});
