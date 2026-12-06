#!/usr/bin/env node
/**
 * Live read-only smoke test against BtcTurk Global public endpoints (Idea D).
 * Never requires API keys and never performs any account/order/withdrawal calls.
 */
import { BtcTurkGlobalClient } from '../server/client.mjs';
import { loadConfig } from '../server/config.mjs';
import { createTools } from '../server/tools.mjs';

const withWs = process.argv.includes('--ws');
const pairArg = process.argv.find((a) => a.startsWith('--pair='))?.slice('--pair='.length) || 'BTCUSDT';

async function runCheck(name, fn) {
  const start = Date.now();
  try {
    const summary = await fn();
    process.stdout.write(`PASS  ${name.padEnd(28)} (${Date.now() - start}ms) ${summary}\n`);
    return true;
  } catch (err) {
    process.stdout.write(`FAIL  ${name.padEnd(28)} (${Date.now() - start}ms) ${err?.message || err}\n`);
    return false;
  }
}

async function main() {
  const config = loadConfig({ ...process.env, BTCTURK_CREDENTIALS_FILE: '/nonexistent' });
  const client = new BtcTurkGlobalClient({ config });
  const tools = createTools({ client, config });

  const results = [];
  results.push(
    await runCheck('GET exchangeinfo', async () => {
      const { info, timing } = await client.getExchangeInfoWithMeta({ forceRefresh: true });
      const symbols = info?.data?.symbols ?? [];
      if (!info?.success || symbols.length === 0) throw new Error('Empty symbols');
      return `symbols=${symbols.length}, clockSkewMs=${timing.estimatedClockSkewMs} (±${timing.uncertaintyMs}ms, cdnAge=${timing.cdnAgeSeconds ?? 0}s)`;
    })
  );

  results.push(
    await runCheck(`GET ticker (${pairArg})`, async () => {
      const res = await client.getTicker({ pairSymbol: pairArg });
      const t = res?.data?.[0];
      if (!t || typeof t.last !== 'number') throw new Error('Missing ticker item');
      return `last=${t.last}, bid=${t.bid}, ask=${t.ask}`;
    })
  );

  results.push(
    await runCheck('GET ticker/currency (USDT)', async () => {
      const res = await client.getTickerByCurrency({ symbol: 'USDT' });
      if (!Array.isArray(res?.data) || res.data.length === 0) throw new Error('Empty currency tickers');
      return `pairs=${res.data.length}`;
    })
  );

  results.push(
    await runCheck(`GET orderbook (${pairArg})`, async () => {
      const res = await client.getOrderbook({ pairSymbol: pairArg, limit: 10 });
      const bids = res?.data?.bids ?? [];
      const asks = res?.data?.asks ?? [];
      if (bids.length === 0 || asks.length === 0) throw new Error('Empty orderbook');
      return `bids=${bids.length}, asks=${asks.length}`;
    })
  );

  results.push(
    await runCheck(`GET trades (${pairArg})`, async () => {
      const res = await client.getTrades({ pairSymbol: pairArg, last: 5 });
      if (!Array.isArray(res?.data) || res.data.length === 0) throw new Error('Empty trades');
      return `trades=${res.data.length}, tidType=${typeof res.data[0].tid}`;
    })
  );

  results.push(
    await runCheck('GET pairs (raw)', async () => {
      const res = await client.getPairs();
      if (!Array.isArray(res) || res.length === 0) throw new Error('Expected raw array');
      return `count=${res.length}`;
    })
  );

  results.push(
    await runCheck('GET currencies (raw)', async () => {
      const res = await client.getCurrencies();
      if (!Array.isArray(res) || res.length === 0) throw new Error('Expected raw array');
      return `count=${res.length}`;
    })
  );

  results.push(
    await runCheck('GET currency-channels (raw)', async () => {
      const res = await client.getCurrencyChannels();
      if (!Array.isArray(res) || res.length === 0) throw new Error('Expected raw array');
      return `count=${res.length}`;
    })
  );

  results.push(
    await runCheck('GET crypto-channels (raw)', async () => {
      const res = await client.getCryptoChannels();
      if (!Array.isArray(res) || res.length === 0) throw new Error('Expected raw array');
      return `count=${res.length}`;
    })
  );

  results.push(
    await runCheck(`validate_order (${pairArg})`, async () => {
      const res = await tools.callTool('btcturk_validate_order', {
        pairSymbol: pairArg,
        orderType: 'buy',
        orderMethod: 'market',
        quantity: '25'
      });
      if (!res?.valid || !res?.marketEstimate) throw new Error('Missing marketEstimate');
      return `avgFill=${res.marketEstimate.averageFillPrice}, slippage=${res.marketEstimate.slippagePercent}%`;
    })
  );

  if (withWs) {
    results.push(
      await runCheck(`WS snapshot (${pairArg})`, async () => {
        const res = await tools.callTool('btcturk_ws_snapshot', {
          subscriptions: [{ channel: 'ticker', event: pairArg }],
          durationMs: 1500
        });
        if (!res || res.capturedCount === 0) throw new Error('No WS messages received');
        return `captured=${res.capturedCount}`;
      })
    );
  }

  const passed = results.filter(Boolean).length;
  process.stdout.write(`\nSmoke summary: ${passed}/${results.length} passed\n`);
  if (passed !== results.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`Smoke error: ${err?.message || err}\n`);
  process.exitCode = 1;
});
