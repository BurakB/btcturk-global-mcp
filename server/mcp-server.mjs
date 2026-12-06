import fs from 'node:fs';
import readline from 'node:readline';

const PKG_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
).version;

const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
];

const SERVER_INFO = {
  name: 'btcturk-global-mcp',
  version: PKG_VERSION
};

/**
 * Starts a strict newline-delimited JSON-RPC 2.0 MCP server over `input` and `output`.
 * NEVER writes anything other than valid JSON-RPC messages to `output`.
 *
 * @param {{
 *   toolRegistry: ReturnType<import('./tools.mjs').createTools>,
 *   resourceRegistry: ReturnType<import('./resources.mjs').createResourcesAndPrompts>,
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 *   errOutput?: NodeJS.WritableStream,
 *   onClose?: () => void
 * }} options
 */
export function startMcpStdioServer({
  toolRegistry,
  resourceRegistry,
  input = process.stdin,
  output = process.stdout,
  errOutput = process.stderr,
  onClose
}) {
  let outputClosed = false;
  if (typeof output?.on === 'function') {
    output.on('error', (err) => {
      outputClosed = true;
      if (err?.code !== 'EPIPE') {
        errOutput.write(`[btcturk-global-mcp] Output stream error: ${err?.message || err}\n`);
      }
    });
  }

  function writeMessage(msg) {
    if (outputClosed || output.destroyed || output.writableEnded) {
      return;
    }
    try {
      output.write(`${JSON.stringify(msg)}\n`);
    } catch {
      outputClosed = true;
    }
  }

  function makeResult(id, result) {
    return { jsonrpc: '2.0', id, result };
  }

  function makeError(id, code, message, data) {
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {})
      }
    };
  }

  async function processMessage(msg) {
    const isPlainObj = msg !== null && typeof msg === 'object' && !Array.isArray(msg);
    if (isPlainObj && !('method' in msg) && ('result' in msg || 'error' in msg)) {
      // JSON-RPC responses sent by the client never receive a server reply.
      return null;
    }
    if (!isPlainObj || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return makeError(isPlainObj && 'id' in msg ? msg.id : null, -32600, 'Invalid Request');
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || isNotification) {
      return null;
    }

    try {
      switch (method) {
        case 'initialize': {
          const requested = params?.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
          return makeResult(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
              logging: {}
            },
            serverInfo: SERVER_INFO
          });
        }

        case 'ping':
          return makeResult(id, {});

        case 'logging/setLevel':
          return makeResult(id, {});

        case 'tools/list':
          return makeResult(id, { tools: toolRegistry.listTools() });

        case 'tools/call': {
          const toolName = params?.name;
          if (!toolName || typeof toolName !== 'string') {
            return makeError(id, -32602, 'Invalid params: tools/call requires string "name"');
          }
          try {
            const result = await toolRegistry.callTool(toolName, params?.arguments ?? {});
            return makeResult(id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(result)
                }
              ],
              isError: false
            });
          } catch (toolErr) {
            const payload = typeof toolErr?.toJSON === 'function'
              ? toolErr.toJSON()
              : { error: true, source: 'local', message: toolErr?.message || String(toolErr) };
            return makeResult(id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(payload)
                }
              ],
              isError: true
            });
          }
        }

        case 'resources/list':
          return makeResult(id, { resources: resourceRegistry.listResources() });

        case 'resources/read': {
          const uri = params?.uri;
          if (!uri || typeof uri !== 'string') {
            return makeError(id, -32602, 'Invalid params: resources/read requires string "uri"');
          }
          const resource = resourceRegistry.readResource(uri);
          if (!resource) {
            return makeError(id, -32002, `Resource not found: ${uri}`);
          }
          return makeResult(id, resource);
        }

        case 'prompts/list':
          return makeResult(id, { prompts: resourceRegistry.listPrompts() });

        case 'prompts/get': {
          const promptName = params?.name;
          if (!promptName || typeof promptName !== 'string') {
            return makeError(id, -32602, 'Invalid params: prompts/get requires string "name"');
          }
          const prompt = resourceRegistry.getPrompt(promptName, params?.arguments ?? {});
          if (!prompt) {
            return makeError(id, -32602, `Prompt not found: ${promptName}`);
          }
          return makeResult(id, prompt);
        }

        default:
          return makeError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      errOutput.write(`[btcturk-global-mcp] Internal error handling ${method}: ${err?.stack || err}\n`);
      return makeError(id, -32603, err?.message || 'Internal error');
    }
  }

  async function dispatchParsed(parsed) {
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeMessage(makeError(null, -32600, 'Invalid Request'));
        return;
      }
      const batchResponses = (await Promise.all(parsed.map(processMessage))).filter(Boolean);
      if (batchResponses.length > 0) {
        writeMessage(batchResponses);
      }
      return;
    }

    const response = await processMessage(parsed);
    if (response) {
      writeMessage(response);
    }
  }

  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity
  });

  const inFlight = new Set();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      errOutput.write(`[btcturk-global-mcp] Parse error: ${err?.message || err}\n`);
      writeMessage(makeError(null, -32700, 'Parse error'));
      return;
    }

    const pending = dispatchParsed(parsed)
      .catch((err) => {
        errOutput.write(`[btcturk-global-mcp] Unhandled request error: ${err?.stack || err}\n`);
      })
      .finally(() => {
        inFlight.delete(pending);
      });
    inFlight.add(pending);
  });

  rl.on('close', () => {
    Promise.allSettled([...inFlight]).then(() => {
      onClose?.();
    });
  });

  return {
    close() {
      rl.close();
    }
  };
}
