import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BtcTurkClient } from '../server/client.mjs';
import { loadConfig } from '../server/config.mjs';
import {
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_MAX_LINE_BYTES,
  startMcpStdioServer
} from '../server/mcp-server.mjs';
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
    assert.equal(responses[0].result.serverInfo.name, 'btcturk-mcp');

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
    assert.equal(toolsList.length, 35);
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
  const client = new BtcTurkClient({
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
  const client = new BtcTurkClient({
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

function createHarness(overrides = {}) {
  const input = new PassThrough();
  const output = new EventEmitter();
  const errChunks = [];
  const errOutput = {
    write(chunk) {
      errChunks.push(String(chunk));
      return true;
    }
  };
  const written = [];
  output.destroyed = false;
  output.writableEnded = false;
  output.write = (chunk) => {
    written.push(JSON.parse(String(chunk)));
    return true;
  };

  let toolCalls = 0;
  const toolRegistry = overrides.toolRegistry ?? {
    listTools: () => [],
    callTool: async (_name, args) => {
      toolCalls += 1;
      return { ok: true, args };
    }
  };
  const resourceRegistry = overrides.resourceRegistry ?? createResourcesAndPrompts();

  const server = startMcpStdioServer({
    toolRegistry,
    resourceRegistry,
    input,
    output,
    errOutput,
    maxLineBytes: overrides.maxLineBytes,
    maxBatchSize: overrides.maxBatchSize,
    onClose: overrides.onClose
  });

  return {
    input,
    output,
    errChunks,
    written,
    getToolCalls: () => toolCalls,
    server
  };
}

test('Security: enforces incoming JSON-RPC line byte limit before JSON.parse and bounds un-terminated partial chunks (OOM DoS defense)', async () => {
  // Default limit is 1 MiB: verify >1 MiB single line is rejected before JSON.parse without crashing, and server recovers.
  assert.equal(DEFAULT_MAX_LINE_BYTES, 1024 * 1024);
  const defHarness = createHarness();
  const hugePadding = 'x'.repeat(DEFAULT_MAX_LINE_BYTES + 64);
  defHarness.input.write(`{"jsonrpc":"2.0","id":1,"method":"ping","pad":"${hugePadding}"}\n`);
  defHarness.input.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(defHarness.written.length, 2);
  assert.equal(defHarness.written[0].error?.code, -32600);
  assert.equal(defHarness.written[0].id, null);
  assert.equal(defHarness.written[1].id, 2);
  assert.deepEqual(defHarness.written[1].result, {});
  defHarness.server.close();

  // Streaming partial chunks without newline: discards oversized partial line immediately once > maxLineBytes
  // without emitting duplicate errors for trailing chunks, then cleanly parses the next valid request.
  const smallHarness = createHarness({ maxLineBytes: 256 });
  smallHarness.input.write(Buffer.alloc(150, 'a'));
  smallHarness.input.write(Buffer.alloc(150, 'b')); // Crosses 256-byte cap before any \n
  smallHarness.input.write(Buffer.alloc(300, 'c')); // Still part of discarded oversized line
  smallHarness.input.write('\n{"jsonrpc":"2.0","id":77,"method":"ping"}\n');

  // Exact boundary check with \r\n split across two chunks: a line of exact maxLineBytes bytes must succeed.
  const prefix = '{"jsonrpc":"2.0","id":78,"method":"ping","p":"';
  const suffix = '"}';
  const exactPad = 'z'.repeat(256 - prefix.length - suffix.length);
  const exactLine = `${prefix}${exactPad}${suffix}`;
  assert.equal(Buffer.byteLength(exactLine, 'utf8'), 256);
  smallHarness.input.write(`${exactLine}\r`);
  smallHarness.input.write('\n');

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(smallHarness.written.length, 3);
  assert.equal(smallHarness.written[0].error?.code, -32600);
  assert.equal(smallHarness.written[1].id, 77);
  assert.deepEqual(smallHarness.written[1].result, {});
  assert.equal(smallHarness.written[2].id, 78);
  assert.deepEqual(smallHarness.written[2].result, {});
  smallHarness.server.close();
});

test('Security: enforces maximum JSON-RPC batch size to prevent batch amplification DoS', async () => {
  assert.equal(DEFAULT_MAX_BATCH_SIZE, 50);
  const harness = createHarness();

  // 51 items (> 50) must return -32600 immediately without invoking any tool handler.
  const oversizedBatch = Array.from({ length: DEFAULT_MAX_BATCH_SIZE + 1 }, (_, i) => ({
    jsonrpc: '2.0',
    id: i + 1,
    method: 'tools/call',
    params: { name: 'dummy_tool', arguments: {} }
  }));
  harness.input.write(`${JSON.stringify(oversizedBatch)}\n`);

  // Exactly 50 items must succeed.
  const maxAllowedBatch = Array.from({ length: DEFAULT_MAX_BATCH_SIZE }, (_, i) => ({
    jsonrpc: '2.0',
    id: 100 + i,
    method: 'ping'
  }));
  harness.input.write(`${JSON.stringify(maxAllowedBatch)}\n`);

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(harness.getToolCalls(), 0, 'No tool calls may execute in a rejected oversized batch');
  assert.equal(harness.written.length, 2);
  assert.equal(harness.written[0].error?.code, -32600);
  assert.match(harness.written[0].error?.message, /batch size/i);
  assert.ok(Array.isArray(harness.written[1]));
  assert.equal(harness.written[1].length, DEFAULT_MAX_BATCH_SIZE);
  harness.server.close();
});

test('Security: rejects prototype pollution keys (__proto__, constructor, prototype), deep nesting, and invalid rpc id/params', async () => {
  const harness = createHarness();

  const rawPayloads = [
    // Top-level __proto__ on JSON-RPC envelope -> -32600
    '{"jsonrpc":"2.0","__proto":{"polluted":true},"__proto__":{"polluted":true},"id":1,"method":"ping"}',
    // Forbidden own keys in params -> -32602
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"t","__proto__":{"polluted":true}}}',
    // Forbidden own keys in params.arguments -> -32602
    '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"t","arguments":{"__proto__":{"polluted":true}}}}',
    '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"t","arguments":{"constructor":{"prototype":{"polluted":true}}}}}',
    '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"t","arguments":{"prototype":{"polluted":true}}}}',
    // Deeply nested forbidden key inside array item -> -32602
    '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"t","arguments":{"items":[{"__proto__":{"polluted":true}}]}}}',
    // Non-object params and non-object arguments -> -32602
    '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":["bad"]}',
    '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"t","arguments":["bad"]}}',
    // Object id reflection attempt -> -32600 with id: null
    '{"jsonrpc":"2.0","id":{"injected":true},"method":"ping"}'
  ];

  // Excessive nesting depth (> 32 levels) -> -32602
  let deep = { leaf: 1 };
  for (let i = 0; i < 40; i += 1) {
    deep = { child: deep };
  }
  rawPayloads.push(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 't', arguments: deep } }));

  for (const line of rawPayloads) {
    harness.input.write(`${line}\n`);
  }
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(({}).polluted, undefined, 'Object.prototype must never be polluted');
  assert.equal(harness.getToolCalls(), 0, 'Prototype-pollution payloads must be blocked before reaching toolRegistry');
  assert.equal(harness.written.length, rawPayloads.length);

  assert.equal(harness.written[0].error?.code, -32600);
  for (const id of [2, 3, 4, 5, 6, 7, 8, 9]) {
    const resp = harness.written.find((r) => r.id === id);
    assert.equal(resp?.error?.code, -32602, `Expected -32602 for request id=${id}`);
  }
  const objIdResp = harness.written[8];
  assert.equal(objIdResp.id, null);
  assert.equal(objIdResp.error?.code, -32600);
  harness.server.close();
});

test('Security: internal errors (-32603) and unexpected tool crashes never leak stack traces or secrets to stdout', async () => {
  const fakeSecret = 'TOP_SECRET_HMAC_MATERIAL_DO_NOT_LEAK_987654';
  const harness = createHarness({
    toolRegistry: {
      listTools() {
        const err = new Error(`Unexpected crash with env=${fakeSecret}`);
        err.stack = `Error: Unexpected crash with env=${fakeSecret}\n    at secret-module.mjs:42:13`;
        throw err;
      },
      async callTool() {
        const err = new TypeError(`Raw runtime failure key=${fakeSecret}`);
        err.stack = `TypeError: Raw runtime failure key=${fakeSecret}\n    at handler.mjs:99:5`;
        throw err;
      }
    }
  });

  harness.input.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
  harness.input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"any_tool","arguments":{}}}\n');
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(harness.written.length, 2);
  const rpcInternal = harness.written.find((r) => r.id === 1);
  assert.deepEqual(rpcInternal, {
    jsonrpc: '2.0',
    id: 1,
    error: {
      code: -32603,
      message: 'Internal error'
    }
  });

  const toolInternal = harness.written.find((r) => r.id === 2);
  assert.equal(toolInternal.result.isError, true);
  const serializedStdout = JSON.stringify(harness.written);
  assert.equal(serializedStdout.includes(fakeSecret), false, 'Secret material must never appear on stdout');
  assert.equal(serializedStdout.includes('secret-module.mjs'), false, 'Stack trace paths must never appear on stdout');
  assert.equal(serializedStdout.includes('handler.mjs'), false, 'Tool stack trace paths must never appear on stdout');

  const serializedStderr = harness.errChunks.join('');
  assert.equal(serializedStderr.includes(fakeSecret), false, 'Secret material must never be dumped to stderr logs');
  harness.server.close();
});

test('Dual-platform createTools routes global vs kripto independently, rejects global on Kripto-only tools, and supports declaration dryRun', async () => {
  const config = loadConfig({
    BTCTURK_PLATFORM: 'global',
    BTCTURK_API_KEY: 'pk_glob',
    BTCTURK_API_SECRET: Buffer.from('sec_glob').toString('base64'),
    BTCTURK_KRIPTO_API_KEY: 'pk_krip',
    BTCTURK_KRIPTO_API_SECRET: Buffer.from('sec_krip').toString('base64'),
    BTCTURK_DISABLE_KEYCHAIN: 'true',
    BTCTURK_CREDENTIALS_FILE: '/nonexistent'
  });

  const seenUrls = [];
  const makeFetch = () => async (url) => {
    seenUrls.push(url);
    return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
  };

  const clients = {
    global: new BtcTurkClient({
      config,
      platform: 'global',
      rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
      fetchImpl: makeFetch()
    }),
    kripto: new BtcTurkClient({
      config,
      platform: 'kripto',
      rateLimiter: new SlidingWindowRateLimiter({ minSpacingMs: 0 }),
      fetchImpl: makeFetch()
    })
  };
  const tools = createTools({ client: clients.global, clients, config });

  // Default platform -> global
  await tools.callTool('btcturk_get_ticker', { pairSymbol: 'BTCUSDT' });
  assert.ok(seenUrls.at(-1).startsWith('https://api.global.btcturk.com/api/v2/ticker'));

  // Explicit platform: 'kripto' -> kripto REST
  await tools.callTool('btcturk_get_ticker', { platform: 'kripto', pairSymbol: 'BTCTRY' });
  assert.ok(seenUrls.at(-1).startsWith('https://api.btcturk.com/api/v2/ticker'));

  // Kripto-only tool defaults to kripto even when BTCTURK_PLATFORM=global
  await tools.callTool('btcturk_get_klines', { symbol: 'BTCTRY', resolution: '60', from: 1700000000, to: 1700003600 });
  assert.ok(seenUrls.at(-1).startsWith('https://graph-api.btcturk.com/v1/klines/history'));

  // Explicit platform: 'global' on Kripto-only tool is rejected locally
  await assert.rejects(
    () => tools.callTool('btcturk_get_fiat_transactions', { platform: 'global' }),
    (err) => err.status === 400 && err.source === 'local' && /Kripto/i.test(err.message)
  );

  // Explicit platform: 'kripto' on Global-only tool is rejected locally
  await assert.rejects(
    () => tools.callTool('btcturk_get_pairs', { platform: 'kripto' }),
    (err) => err.status === 400 && err.source === 'local' && /Global/i.test(err.message)
  );

  // Global-only tool still defaults to global even when BTCTURK_PLATFORM=kripto
  const kriptoDefaultConfig = loadConfig({
    BTCTURK_PLATFORM: 'kripto',
    BTCTURK_DISABLE_KEYCHAIN: 'true',
    BTCTURK_CREDENTIALS_FILE: '/nonexistent'
  });
  const kriptoDefaultTools = createTools({ client: clients.kripto, clients, config: kriptoDefaultConfig });
  await kriptoDefaultTools.callTool('btcturk_get_pairs', {});
  assert.ok(seenUrls.at(-1).startsWith('https://api.global.btcturk.com/api/v1/pairs'));

  // dryRun on btcturk_confirm_crypto_deposit_declaration does not hit network
  const countBeforeDry = seenUrls.length;
  const dryDecl = await tools.callTool('btcturk_confirm_crypto_deposit_declaration', {
    cryptoDepositDeclarationId: 501,
    addressType: 'Exchange',
    isSelfSender: true,
    exchangeId: 12,
    dryRun: true
  });
  assert.equal(seenUrls.length, countBeforeDry);
  assert.equal(dryDecl.dryRun, true);
  assert.equal(dryDecl.executed, false);
  assert.equal(dryDecl.platform, 'kripto');
  assert.equal(dryDecl.preparedDeclaration.exchangeId, 12);

  // btcturk_account_status reports both platforms
  const status = await tools.callTool('btcturk_account_status', { checkServerTime: false });
  assert.equal(status.defaultPlatform, 'global');
  assert.equal(status.platforms.global.configured, true);
  assert.equal(status.platforms.kripto.configured, true);
  assert.equal(status.platforms.kripto.graphBaseUrl, 'https://graph-api.btcturk.com');
});
