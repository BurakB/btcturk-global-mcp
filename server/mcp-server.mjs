import fs from 'node:fs';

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

export const DEFAULT_MAX_LINE_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_BATCH_SIZE = 50;
const MAX_JSON_DEPTH = 32;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeLogToken(value, maxLen = 128) {
  return String(value ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .slice(0, maxLen);
}

function hasOwnForbiddenKey(obj) {
  const keys = Object.getOwnPropertyNames(obj);
  for (let i = 0; i < keys.length; i += 1) {
    if (FORBIDDEN_KEYS.has(keys[i])) {
      return true;
    }
  }
  return false;
}

function inspectNestedValue(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) {
    return 'exceeds maximum nesting depth';
  }
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const violation = inspectNestedValue(value[i], depth + 1);
      if (violation) {
        return violation;
      }
    }
    return null;
  }
  const keys = Object.getOwnPropertyNames(value);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (FORBIDDEN_KEYS.has(key)) {
      return `forbidden property "${key}" is not allowed`;
    }
    const violation = inspectNestedValue(value[key], depth + 1);
    if (violation) {
      return violation;
    }
  }
  return null;
}

function isValidRpcId(id) {
  if (id === null) {
    return true;
  }
  if (typeof id === 'string') {
    return id.length <= 1024;
  }
  return typeof id === 'number' && Number.isFinite(id);
}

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
 *   maxLineBytes?: number,
 *   maxBatchSize?: number,
 *   onClose?: () => void
 * }} options
 */
export function startMcpStdioServer({
  toolRegistry,
  resourceRegistry,
  input = process.stdin,
  output = process.stdout,
  errOutput = process.stderr,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  maxBatchSize = DEFAULT_MAX_BATCH_SIZE,
  onClose
}) {
  let outputClosed = false;
  if (typeof output?.on === 'function') {
    output.on('error', (err) => {
      outputClosed = true;
      if (err?.code !== 'EPIPE') {
        errOutput.write(`[btcturk-global-mcp] Output stream error: ${sanitizeLogToken(err?.code || 'ERR_STREAM')}\n`);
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
    if (!isPlainObj) {
      return makeError(null, -32600, 'Invalid Request');
    }
    if (hasOwnForbiddenKey(msg)) {
      return makeError(null, -32600, 'Invalid Request');
    }

    if (!('method' in msg) && ('result' in msg || 'error' in msg)) {
      // JSON-RPC responses sent by the client never receive a server reply.
      return null;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    if (hasId && !isValidRpcId(msg.id)) {
      return makeError(null, -32600, 'Invalid Request');
    }
    const safeId = hasId ? msg.id : null;

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || msg.method.length === 0 || msg.method.length > 256) {
      return makeError(safeId, -32600, 'Invalid Request');
    }

    const { id, method, params } = msg;
    const isNotification = !hasId;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || isNotification) {
      return null;
    }

    if (params !== undefined && params !== null) {
      if (typeof params !== 'object' || Array.isArray(params)) {
        return makeError(id, -32602, 'Invalid params: expected object');
      }
      const paramViolation = inspectNestedValue(params, 0);
      if (paramViolation) {
        return makeError(id, -32602, `Invalid params: ${paramViolation}`);
      }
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
          if (!toolName || typeof toolName !== 'string' || toolName.length > 128) {
            return makeError(id, -32602, 'Invalid params: tools/call requires string "name"');
          }
          if (
            params?.arguments !== undefined &&
            (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))
          ) {
            return makeError(id, -32602, 'Invalid params: tools/call "arguments" must be an object');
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
            let payload;
            if (typeof toolErr?.toJSON === 'function') {
              payload = toolErr.toJSON();
            } else {
              errOutput.write(
                `[btcturk-global-mcp] Unexpected error executing tool ${sanitizeLogToken(toolName)}: ${sanitizeLogToken(toolErr?.name || 'Error')}\n`
              );
              payload = { error: true, source: 'local', message: 'Internal tool error' };
            }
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
          if (!uri || typeof uri !== 'string' || uri.length > 512) {
            return makeError(id, -32602, 'Invalid params: resources/read requires string "uri"');
          }
          const resource = resourceRegistry.readResource(uri);
          if (!resource) {
            return makeError(id, -32002, `Resource not found: ${sanitizeLogToken(uri, 128)}`);
          }
          return makeResult(id, resource);
        }

        case 'prompts/list':
          return makeResult(id, { prompts: resourceRegistry.listPrompts() });

        case 'prompts/get': {
          const promptName = params?.name;
          if (!promptName || typeof promptName !== 'string' || promptName.length > 128) {
            return makeError(id, -32602, 'Invalid params: prompts/get requires string "name"');
          }
          if (
            params?.arguments !== undefined &&
            (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))
          ) {
            return makeError(id, -32602, 'Invalid params: prompts/get "arguments" must be an object');
          }
          const prompt = resourceRegistry.getPrompt(promptName, params?.arguments ?? {});
          if (!prompt) {
            return makeError(id, -32602, `Prompt not found: ${sanitizeLogToken(promptName, 128)}`);
          }
          return makeResult(id, prompt);
        }

        default:
          return makeError(id, -32601, `Method not found: ${sanitizeLogToken(method, 128)}`);
      }
    } catch (err) {
      errOutput.write(
        `[btcturk-global-mcp] Internal error handling ${sanitizeLogToken(method)}: ${sanitizeLogToken(err?.name || 'Error')}\n`
      );
      return makeError(id, -32603, 'Internal error');
    }
  }

  async function dispatchParsed(parsed) {
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeMessage(makeError(null, -32600, 'Invalid Request'));
        return;
      }
      if (parsed.length > maxBatchSize) {
        errOutput.write(`[btcturk-global-mcp] Batch size ${parsed.length} exceeds maximum ${maxBatchSize}\n`);
        writeMessage(makeError(null, -32600, `Invalid Request: batch size exceeds maximum of ${maxBatchSize}`));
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

  const inFlight = new Set();

  function handleLine(rawLine) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      errOutput.write(`[btcturk-global-mcp] Parse error: ${sanitizeLogToken(err?.message || 'Invalid JSON')}\n`);
      writeMessage(makeError(null, -32700, 'Parse error'));
      return;
    }

    const pending = dispatchParsed(parsed)
      .catch((err) => {
        errOutput.write(`[btcturk-global-mcp] Unhandled request error: ${sanitizeLogToken(err?.name || 'Error')}\n`);
      })
      .finally(() => {
        inFlight.delete(pending);
      });
    inFlight.add(pending);
  }

  let pendingChunks = [];
  let pendingBytes = 0;
  let discardingOversizedLine = false;
  let inputStopped = false;
  let closeNotified = false;

  function emitOversizedLineError() {
    errOutput.write(`[btcturk-global-mcp] Incoming JSON-RPC line exceeded maximum size of ${maxLineBytes} bytes\n`);
    writeMessage(makeError(null, -32600, `Invalid Request: message exceeds maximum size of ${maxLineBytes} bytes`));
  }

  function onData(chunk) {
    if (inputStopped) {
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    let offset = 0;

    while (offset < buf.length) {
      const nlIdx = buf.indexOf(0x0a, offset);
      if (nlIdx === -1) {
        const remLen = buf.length - offset;
        if (!discardingOversizedLine) {
          // Allow +1 byte slack in partial chunks so a line of `maxLineBytes` followed by `\r\n` split across chunks is accepted.
          if (pendingBytes + remLen > maxLineBytes + 1) {
            pendingChunks = [];
            pendingBytes = 0;
            discardingOversizedLine = true;
            emitOversizedLineError();
          } else {
            pendingChunks.push(buf.subarray(offset));
            pendingBytes += remLen;
          }
        }
        break;
      }

      const segLen = nlIdx - offset;
      if (discardingOversizedLine) {
        discardingOversizedLine = false;
        offset = nlIdx + 1;
        continue;
      }

      const totalBytes = pendingBytes + segLen;
      let hasTrailingCr = false;
      if (segLen > 0) {
        hasTrailingCr = buf[nlIdx - 1] === 0x0d;
      } else if (pendingChunks.length > 0) {
        const lastChunk = pendingChunks[pendingChunks.length - 1];
        hasTrailingCr = lastChunk[lastChunk.length - 1] === 0x0d;
      }
      const effectiveBytes = hasTrailingCr ? totalBytes - 1 : totalBytes;

      if (effectiveBytes > maxLineBytes) {
        pendingChunks = [];
        pendingBytes = 0;
        emitOversizedLineError();
        offset = nlIdx + 1;
        continue;
      }

      let lineBuf;
      if (pendingChunks.length === 0) {
        lineBuf = buf.subarray(offset, hasTrailingCr ? nlIdx - 1 : nlIdx);
      } else {
        if (segLen > 0) {
          pendingChunks.push(buf.subarray(offset, nlIdx));
        }
        const full = Buffer.concat(pendingChunks, totalBytes);
        pendingChunks = [];
        pendingBytes = 0;
        lineBuf = hasTrailingCr ? full.subarray(0, full.length - 1) : full;
      }

      offset = nlIdx + 1;
      handleLine(lineBuf.toString('utf8'));
    }
  }

  function flushRemainder() {
    if (discardingOversizedLine) {
      discardingOversizedLine = false;
      pendingChunks = [];
      pendingBytes = 0;
      return;
    }
    if (pendingBytes > 0) {
      const full = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes);
      pendingChunks = [];
      pendingBytes = 0;
      const lineBuf = full.length > 0 && full[full.length - 1] === 0x0d ? full.subarray(0, full.length - 1) : full;
      if (lineBuf.length > maxLineBytes) {
        emitOversizedLineError();
      } else {
        handleLine(lineBuf.toString('utf8'));
      }
    }
  }

  function finalizeClose() {
    if (closeNotified) {
      return;
    }
    closeNotified = true;
    inputStopped = true;
    input.off?.('data', onData);
    input.off?.('end', onEnd);
    input.off?.('close', onInputClose);
    input.off?.('error', onInputError);
    Promise.allSettled([...inFlight]).then(() => {
      onClose?.();
    });
  }

  function onEnd() {
    flushRemainder();
    finalizeClose();
  }

  function onInputClose() {
    flushRemainder();
    finalizeClose();
  }

  function onInputError(err) {
    errOutput.write(`[btcturk-global-mcp] Input stream error: ${sanitizeLogToken(err?.code || 'ERR_INPUT')}\n`);
    pendingChunks = [];
    pendingBytes = 0;
    finalizeClose();
  }

  input.on('data', onData);
  input.on('end', onEnd);
  input.on('close', onInputClose);
  input.on('error', onInputError);
  if (typeof input.resume === 'function') {
    input.resume();
  }

  return {
    close() {
      pendingChunks = [];
      pendingBytes = 0;
      discardingOversizedLine = false;
      finalizeClose();
    }
  };
}
