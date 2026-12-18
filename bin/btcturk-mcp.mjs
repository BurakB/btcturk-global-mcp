#!/usr/bin/env node
import fs from 'node:fs';
import { startServer } from '../server/index.mjs';

const args = process.argv.slice(2);

if (args.includes('--version') || args.includes('-v')) {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  process.stdout.write(`btcturk-mcp ${pkg.version}\n`);
  process.exit(0);
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    [
      'btcturk-mcp — BtcTurk Global & BtcTurk Kripto API MCP Server (stdio JSON-RPC 2.0)',
      '',
      'Usage:',
      '  btcturk-mcp             Start the MCP stdio server',
      '  btcturk-mcp --version   Print version',
      '  btcturk-mcp --help      Show help',
      '',
      'Environment variables:',
      '  BTCTURK_PLATFORM                Default platform: "global" (default) or "kripto"',
      '  BTCTURK_API_KEY                 BtcTurk Global API public key (X-PCK)',
      '  BTCTURK_API_SECRET              BtcTurk Global API private key (Base64 HMAC secret)',
      '  BTCTURK_KRIPTO_API_KEY          BtcTurk Kripto API public key (X-PCK)',
      '  BTCTURK_KRIPTO_API_SECRET       BtcTurk Kripto API private key (Base64 HMAC secret)',
      '  BTCTURK_ALLOW_TRADING           "true" (default) or "false"',
      '  BTCTURK_ALLOW_WITHDRAWALS       "false" (default) or "true"',
      '  BTCTURK_MAX_ORDER_NOTIONAL      Optional per-order cap (e.g. "100" or "USDT:100,TRY:3500")',
      '  BTCTURK_NONCE_MS                Optional X-Nonce window in ms (default 5000, max 60000)',
      '  BTCTURK_CREDENTIALS_FILE        Optional path to JSON credentials file',
      '  BTCTURK_ALLOW_INSECURE_URLS     "false" (default); set "true" only for local http/ws testing',
      '',
      'Setup helper:',
      '  node ./bin/install.mjs --target <platform> --configure [--platform global|kripto]',
      ''
    ].join('\n')
  );
  process.exit(0);
}

process.on('unhandledRejection', (reason) => {
  let msg = String(reason?.message || reason || 'unknown error');
  for (const rawSecret of [process.env.BTCTURK_API_SECRET, process.env.BTCTURK_KRIPTO_API_SECRET]) {
    const secret = (rawSecret || '').trim();
    if (secret) {
      msg = msg.split(secret).join('[REDACTED]');
    }
  }
  process.stderr.write(`[btcturk-mcp] Unhandled rejection: ${msg}\n`);
});

startServer();
