#!/usr/bin/env node
/**
 * Live read-only smoke test against BtcTurk Global and/or BtcTurk Kripto public endpoints.
 * Never requires API keys and never performs any account/order/withdrawal calls.
 */
import { BtcTurkClient } from '../server/client.mjs';
import { loadConfig } from '../server/config.mjs';
import { createTools } from '../server/tools.mjs';

const withWs = process.argv.includes('--ws');
const platformArg = (process.argv.find((a) => a.startsWith('--platform='))?.slice('--platform='.length) || 'global').toLowerCase();
const pairArg = process.argv.find((a) => a.startsWith('--pair='))?.slice('--pair='.length) || '';

async function runCheck(name, fn) {
  const start = Date.now();
  try {
    const summary = await fn();
    process.stdout.write(`PASS  ${name.padEnd(32)} (${Date.now() - start}ms) ${summary}\n`);
    return true;
  } catch (err) {
    process.stdout.write(`FAIL  ${name.padEnd(32)} (${Date.now() - start}ms) ${err?.message || err}\n`);
    return false;
  }
}

async function smokePlatform(targetPlatform, config, clients, tools) {
  const client = clients[targetPlatform];
  const pair = pairArg || (targetPlatform === 'kripto' ? 'BTCTRY' : 'BTCUSDT');
  const quote = targetPlatform === 'kripto' ? 'TRY' : 'USDT';
  const results = [];

  process.stdout.write(`\n=== Smoke checks for platform="${targetPlatform}" (${pair}) ===\n`);

  results.push(
    await runCheck(`${targetPlatform}: GET exchangeinfo`, async () => {
      const { info, timing } = await client.getExchangeInfoWithMeta({ forceRefresh: true });
      const symbols = info?.data?.symbols ?? [];
      if (!info?.success || symbols.length === 0) throw new Error('Empty symbols');
      return `symbols=${symbols.length}, clockSkewMs=${timing.estimatedClockSkewMs} (±${timing.uncertaintyMs}ms, cdnAge=${timing.cdnAgeSeconds ?? 0}s)`;
    })
  );

  results.push(
    await runCheck(`${targetPlatform}: GET ticker (${pair})`, async () => {
      const res = await client.getTicker({ pairSymbol: pair });
      const t = res?.data?.[0];
      if (!t || typeof t.last !== 'number') throw new Error('Missing ticker item');
      return `last=${t.last}, bid=${t.bid}, ask=${t.ask}`;
    })
  );

  results.push(
    await runCheck(`${targetPlatform}: GET ticker/currency (${quote})`, async () => {
      const res = await client.getTickerByCurrency({ symbol: quote });
      if (!Array.isArray(res?.data) || res.data.length === 0) throw new Error('Empty currency tickers');
      return `pairs=${res.data.length}`;
    })
  );

  results.push(
    await runCheck(`${targetPlatform}: GET orderbook (${pair})`, async () => {
      const res = await client.getOrderbook({ pairSymbol: pair, limit: 10 });
      const bids = res?.data?.bids ?? [];
      const asks = res?.data?.asks ?? [];
      if (bids.length === 0 || asks.length === 0) throw new Error('Empty orderbook');
      return `bids=${bids.length}, asks=${asks.length}`;
    })
  );

  results.push(
    await runCheck(`${targetPlatform}: GET trades (${pair})`, async () => {
      const res = await client.getTrades({ pairSymbol: pair, last: 5 });
      if (!Array.isArray(res?.data) || res.data.length === 0) throw new Error('Empty trades');
      return `trades=${res.data.length}, tidType=${typeof res.data[0].tid}`;
    })
  );

  if (targetPlatform === 'global') {
    results.push(
      await runCheck(`${targetPlatform}: GET pairs (raw)`, async () => {
        const res = await client.getPairs();
        if (!Array.isArray(res) || res.length === 0) throw new Error('Expected raw array');
        return `count=${res.length}`;
      })
    );

    results.push(
      await runCheck(`${targetPlatform}: GET currencies (raw)`, async () => {
        const res = await client.getCurrencies();
        if (!Array.isArray(res) || res.length === 0) throw new Error('Expected raw array');
        return `count=${res.length}`;
      })
    );

    results.push(
      await runCheck(`${targetPlatform}: GET currency-channels`, async () => {
        const res = await client.getCurrencyChannels();
        if (!Array.isArray(res) || res.length === 0) throw new Error('Expected raw array');
        return `count=${res.length}`;
      })
    );

    results.push(
      await runCheck(`${targetPlatform}: GET crypto-channels`, async () => {
        const res = await client.getCryptoChannels();
        if (!Array.isArray(res) || res.length === 0) throw new Error('Expected raw array');
        return `count=${res.length}`;
      })
    );
  }

  if (targetPlatform === 'kripto') {
    const nowSec = Math.floor(Date.now() / 1000);
    results.push(
      await runCheck(`kripto: GET klines (${pair})`, async () => {
        const res = await client.getKlines({
          symbol: pair,
          resolution: '60',
          from: nowSec - 6 * 3600,
          to: nowSec
        });
        if (!res || res.s !== 'ok' || !Array.isArray(res.t)) throw new Error('Unexpected klines response');
        return `candles=${res.t.length}`;
      })
    );

    results.push(
      await runCheck(`kripto: GET ohlcs (${pair})`, async () => {
        const res = await client.getOhlc({
          pair,
          from: nowSec - 7 * 86400,
          to: nowSec
        });
        if (!Array.isArray(res)) throw new Error('Expected OHLC array');
        return `days=${res.length}`;
      })
    );

    results.push(
      await runCheck('kripto: GET exchanges', async () => {
        const res = await client.getExchanges();
        if (!res?.success || !Array.isArray(res?.data) || res.data.length === 0) {
          throw new Error('Expected enveloped exchanges array');
        }
        return `count=${res.data.length}`;
      })
    );
  }

  results.push(
    await runCheck(`${targetPlatform}: validate_order (${pair})`, async () => {
      const res = await tools.callTool('btcturk_validate_order', {
        platform: targetPlatform,
        pairSymbol: pair,
        orderType: 'buy',
        orderMethod: 'market',
        quantity: targetPlatform === 'kripto' ? '1000' : '25'
      });
      if (!res?.valid || !res?.marketEstimate) throw new Error('Missing marketEstimate');
      return `avgFill=${res.marketEstimate.averageFillPrice}, slippage=${res.marketEstimate.slippagePercent}%`;
    })
  );

  if (withWs) {
    results.push(
      await runCheck(`${targetPlatform}: WS snapshot (${pair})`, async () => {
        const res = await tools.callTool('btcturk_ws_snapshot', {
          platform: targetPlatform,
          subscriptions: [{ channel: 'ticker', event: pair }],
          durationMs: 1500
        });
        if (!res || res.capturedCount === 0) throw new Error('No WS messages received');
        return `captured=${res.capturedCount}`;
      })
    );
  }

  return results;
}

async function main() {
  const config = loadConfig({ ...process.env, BTCTURK_CREDENTIALS_FILE: '/nonexistent' });
  const clients = {
    global: new BtcTurkClient({ config, platform: 'global' }),
    kripto: new BtcTurkClient({ config, platform: 'kripto' })
  };
  const tools = createTools({ client: clients.global, clients, config });

  const targetPlatforms = platformArg === 'both'
    ? ['global', 'kripto']
    : platformArg === 'kripto'
      ? ['kripto']
      : ['global'];

  const results = [];
  for (const tp of targetPlatforms) {
    results.push(...(await smokePlatform(tp, config, clients, tools)));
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
