import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { BtcTurkGlobalClient } from './client.mjs';
import { startMcpStdioServer } from './mcp-server.mjs';
import { createResourcesAndPrompts } from './resources.mjs';
import { createTools } from './tools.mjs';

export function startServer(env = process.env) {
  const config = loadConfig(env);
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
    process.stderr.write(`[btcturk-global-mcp] Unhandled rejection: ${reason?.stack || reason}\n`);
  });
  startServer();
}
