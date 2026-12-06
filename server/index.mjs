import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { BtcTurkGlobalClient } from './client.mjs';
import { startMcpStdioServer } from './mcp-server.mjs';
import { createResourcesAndPrompts } from './resources.mjs';
import { createTools } from './tools.mjs';

function sanitizeDiagnostic(text, secret) {
  let out = String(text ?? '');
  const clean = typeof secret === 'string' ? secret.trim() : '';
  if (clean) {
    const hex = Buffer.from(clean, 'utf8').toString('hex');
    out = out.split(clean).join('[REDACTED]').split(hex).join('[REDACTED]');
  }
  return out;
}

export function startServer(env = process.env) {
  const config = loadConfig(env);
  if (config.securityWarning) {
    process.stderr.write(
      `[btcturk-global-mcp] Security warning: ${sanitizeDiagnostic(config.securityWarning, config.apiSecret)}\n`
    );
  }
  const client = new BtcTurkGlobalClient({ config });
  const toolRegistry = createTools({ client, config });
  const resourceRegistry = createResourcesAndPrompts();

  return startMcpStdioServer({
    toolRegistry,
    resourceRegistry
  });
}

let isDirectRun = false;
if (typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv[1]) {
  try {
    const entryUrl = pathToFileURL(fs.realpathSync(process.argv[1])).href;
    isDirectRun = entryUrl === import.meta.url;
  } catch {
    isDirectRun = false;
  }
}

if (isDirectRun) {
  process.on('unhandledRejection', (reason) => {
    const msg = sanitizeDiagnostic(reason?.message || reason, process.env.BTCTURK_API_SECRET);
    process.stderr.write(`[btcturk-global-mcp] Unhandled rejection: ${msg}\n`);
  });
  startServer();
}
