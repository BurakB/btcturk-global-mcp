import readline from 'node:readline';

const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
];

const SERVER_INFO = {
  name: 'btcturk-global-mcp',
  version: '0.9.1'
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
 *   errOutput?: NodeJS.WritableStream
 * }} options
 */
export function startMcpStdioServer({
  toolRegistry,
  resourceRegistry,
  input = process.stdin,
  output = process.stdout,
  errOutput = process.stderr
}) {
  function writeMessage(msg) {
    output.write(`${JSON.stringify(msg)}\n`);
  }

  function sendResult(id, result) {
    writeMessage({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message, data) {
    writeMessage({
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {})
      }
    });
  }

  async function handleRequest(msg) {
    const isPlainObj = msg !== null && typeof msg === 'object' && !Array.isArray(msg);
    if (!isPlainObj || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      sendError(isPlainObj && 'id' in msg ? msg.id : null, -32600, 'Invalid Request');
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    // Notifications do not expect responses.
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }
    if (isNotification) {
      return;
    }

    try {
      switch (method) {
        case 'initialize': {
          const requested = params?.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
          sendResult(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
              logging: {}
            },
            serverInfo: SERVER_INFO
          });
          return;
        }

        case 'ping': {
          sendResult(id, {});
          return;
        }

        case 'logging/setLevel': {
          sendResult(id, {});
          return;
        }

        case 'tools/list': {
          sendResult(id, { tools: toolRegistry.listTools() });
          return;
        }

        case 'tools/call': {
          const toolName = params?.name;
          if (!toolName || typeof toolName !== 'string') {
            sendError(id, -32602, 'Invalid params: tools/call requires string "name"');
            return;
          }
          try {
            const result = await toolRegistry.callTool(toolName, params?.arguments ?? {});
            sendResult(id, {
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
            sendResult(id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(payload)
                }
              ],
              isError: true
            });
          }
          return;
        }

        case 'resources/list': {
          sendResult(id, { resources: resourceRegistry.listResources() });
          return;
        }

        case 'resources/read': {
          const uri = params?.uri;
          if (!uri || typeof uri !== 'string') {
            sendError(id, -32602, 'Invalid params: resources/read requires string "uri"');
            return;
          }
          const resource = resourceRegistry.readResource(uri);
          if (!resource) {
            sendError(id, -32002, `Resource not found: ${uri}`);
            return;
          }
          sendResult(id, resource);
          return;
        }

        case 'prompts/list': {
          sendResult(id, { prompts: resourceRegistry.listPrompts() });
          return;
        }

        case 'prompts/get': {
          const promptName = params?.name;
          if (!promptName || typeof promptName !== 'string') {
            sendError(id, -32602, 'Invalid params: prompts/get requires string "name"');
            return;
          }
          const prompt = resourceRegistry.getPrompt(promptName, params?.arguments ?? {});
          if (!prompt) {
            sendError(id, -32602, `Prompt not found: ${promptName}`);
            return;
          }
          sendResult(id, prompt);
          return;
        }

        default: {
          sendError(id, -32601, `Method not found: ${method}`);
        }
      }
    } catch (err) {
      errOutput.write(`[btcturk-global-mcp] Internal error handling ${method}: ${err?.stack || err}\n`);
      sendError(id, -32603, err?.message || 'Internal error');
    }
  }

  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity
  });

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
      sendError(null, -32700, 'Parse error');
      return;
    }
    handleRequest(parsed).catch((err) => {
      errOutput.write(`[btcturk-global-mcp] Unhandled request error: ${err?.stack || err}\n`);
    });
  });

  return {
    close() {
      rl.close();
    }
  };
}
