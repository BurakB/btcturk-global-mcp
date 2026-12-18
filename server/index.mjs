import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { BtcTurkClient } from './client.mjs';
import { startMcpStdioServer } from './mcp-server.mjs';
import { createResourcesAndPrompts } from './resources.mjs';
import { createTools } from './tools.mjs';

function sanitizeDiagnostic(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    const clean = typeof secret === 'string' ? secret.trim() : '';
    if (clean) {
      const hex = Buffer.from(clean, 'utf8').toString('hex');
      out = out.split(clean).join('[REDACTED]').split(hex).join('[REDACTED]');
    }
  }
  return out;
}

export function startServer(env = process.env) {
  const config = loadConfig(env);
  const secrets = [
    config.platforms?.global?.apiSecret,
    config.platforms?.kripto?.apiSecret,
    config.apiSecret
  ];
  if (config.securityWarning) {
    process.stderr.write(
      `[btcturk-mcp] Security warning: ${sanitizeDiagnostic(config.securityWarning, secrets)}\n`
    );
  }
  const clients = {
    global: new BtcTurkClient({ config, platform: 'global' }),
    kripto: new BtcTurkClient({ config, platform: 'kripto' })
  };
  const toolRegistry = createTools({
    client: clients[config.defaultPlatform] ?? clients.global,
    clients,
    config
  });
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
    const msg = sanitizeDiagnostic(reason?.message || reason, [
      process.env.BTCTURK_API_SECRET,
      process.env.BTCTURK_KRIPTO_API_SECRET
    ]);
    process.stderr.write(`[btcturk-mcp] Unhandled rejection: ${msg}\n`);
  });
  startServer();
}
