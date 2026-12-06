#!/usr/bin/env node
import fs from 'node:fs';
import { startServer } from '../server/index.mjs';

const args = process.argv.slice(2);

if (args.includes('--version') || args.includes('-v')) {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  process.stdout.write(`btcturk-global-mcp ${pkg.version}\n`);
  process.exit(0);
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    [
      'btcturk-global-mcp — BtcTurk Global API MCP Server (stdio JSON-RPC 2.0)',
      '',
      'Usage:',
      '  btcturk-global-mcp             Start the MCP stdio server',
      '  btcturk-global-mcp --version   Print version',
      '  btcturk-global-mcp --help      Show help',
      '',
      'Environment variables:',
      '  BTCTURK_API_KEY               BtcTurk Global API public key (X-PCK)',
      '  BTCTURK_API_SECRET            BtcTurk Global API private key (Base64 HMAC secret)',
      '  BTCTURK_ALLOW_TRADING         "true" (default) or "false"',
      '  BTCTURK_ALLOW_WITHDRAWALS     "false" (default) or "true"',
      '  BTCTURK_MAX_ORDER_NOTIONAL    Optional per-order cap (e.g. "100" or "USDT:100,TRY:3500")',
      '  BTCTURK_NONCE_MS              Optional X-Nonce window in ms (default 5000, max 60000)',
      '  BTCTURK_CREDENTIALS_FILE      Optional path to JSON credentials file',
      '  BTCTURK_ALLOW_INSECURE_URLS   "false" (default); set "true" only for local http/ws testing',
      '',
      'Setup helper:',
      '  node ./bin/install.mjs --target <platform> --configure',
      ''
    ].join('\n')
  );
  process.exit(0);
}

process.on('unhandledRejection', (reason) => {
  const secret = (process.env.BTCTURK_API_SECRET || '').trim();
  const raw = String(reason?.message || reason || 'unknown error');
  const safe = secret ? raw.split(secret).join('[REDACTED]') : raw;
  process.stderr.write(`[btcturk-global-mcp] Unhandled rejection: ${safe}\n`);
});

startServer();
