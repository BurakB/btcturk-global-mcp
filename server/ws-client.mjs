import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { buildWsAuthMessage, createStampGenerator, defaultStampGenerator } from './auth.mjs';
import { BtcTurkApiError } from './errors.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const WS_MESSAGE_TYPES = {
  100: 'subscriptionResult',
  114: 'login',
  151: 'subscribe',
  201: 'balanceUpdated',
  401: 'allTickers',
  402: 'pairTicker',
  421: 'recentTrades',
  422: 'trade',
  423: 'userTrade',
  431: 'orderBook',
  432: 'orderBookDifference',
  441: 'orderMatched',
  451: 'orderInserted',
  452: 'orderCancelled',
  991: 'connectionInfo'
};

function encodeClientFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const maskKey = randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payloadBuf[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

/**
 * Decodes a BtcTurk Global WebSocket JSON array `[type, payload]`.
 * Uses `parsed[0]` as the authoritative type (required for type 423 User Trade, whose payload has no `type` field).
 * @param {string} rawText
 * @returns {{ type: number, name: string, payload: Record<string, any>, note?: string } | null}
 */
export function decodeWsMessage(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'number' || typeof parsed[1] !== 'object' || parsed[1] === null) {
    return null;
  }
  const [msgType, payload] = parsed;
  const name = WS_MESSAGE_TYPES[msgType] ?? `unknown_${msgType}`;
  const out = { type: msgType, name, payload };
  if (msgType === 201) {
    out.note = 'Balance updated signal; payload is opaque. Call btcturk_get_balances to read updated balances.';
  } else if (msgType === 451 || msgType === 452) {
    out.note = 'numLeft is unfilled base amount; denomLeft is total quote order value (not remainder).';
  }
  return out;
}

/**
 * Minimal zero-dependency RFC 6455 WebSocket client forcing HTTP/1.1 ALPN for `wss://ws.global.btcturk.com`.
 */
export class BtcTurkWebSocketClient {
  /**
   * @param {{
   *   url: string,
   *   apiKey?: string,
   *   apiSecret?: string,
   *   nonceMs?: number,
   *   connectTimeoutMs?: number,
   *   nowFn?: () => number,
   *   nextStamp?: () => number,
   *   socketFactory?: (opts: { host: string, port: number, isTls: boolean }) => import('node:stream').Duplex
   * }} options
   */
  constructor(options) {
    this.url = new URL(options.url);
    this.apiKey = options.apiKey || '';
    this.apiSecret = options.apiSecret || '';
    this.nonceMs = options.nonceMs;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 8_000;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.socketFactory = options.socketFactory ?? null;
    this.nextStamp = options.nextStamp ?? (options.nowFn ? createStampGenerator(this.nowFn) : defaultStampGenerator);

    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.upgraded = false;
    this.closed = false;
    this.lastError = null;
    this.fragments = [];
    this.fragmentOpcode = null;
    this.lastSendAt = 0;
    this.sendQueue = Promise.resolve();
    /** @type {Array<(msg: ReturnType<decodeWsMessage>) => void>} */
    this.listeners = [];
  }

  onMessage(fn) {
    this.listeners.push(fn);
  }

  async connect() {
    if (this.socket && this.upgraded && !this.closed) {
      return;
    }
    const isTls = this.url.protocol === 'wss:';
    if (!isTls && this.url.protocol !== 'ws:') {
      throw new BtcTurkApiError(`Unsupported WebSocket protocol: ${this.url.protocol}`, { status: 400 });
    }
    const host = this.url.hostname;
    const port = this.url.port ? Number(this.url.port) : (isTls ? 443 : 80);
    const requestPath = `${this.url.pathname || '/'}${this.url.search || ''}`;
    const wsKey = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.close();
          reject(new BtcTurkApiError(`WebSocket connection timed out after ${this.connectTimeoutMs}ms`, { status: 504 }));
        }
      }, this.connectTimeoutMs);

      const onError = (err) => {
        this.lastError = err;
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          this.close();
          reject(new BtcTurkApiError(`WebSocket error: ${err.message}`, { status: 503 }));
        } else {
          this.close();
        }
      };

      const socket = this.socketFactory
        ? this.socketFactory({ host, port, isTls })
        : isTls
          ? tls.connect({
              host,
              port,
              servername: host,
              ALPNProtocols: ['http/1.1']
            })
          : net.connect({ host, port });

      this.socket = socket;
      socket.on('error', onError);
      socket.on('close', () => {
        this.closed = true;
      });

      const sendHandshake = () => {
        const hostHeader = (isTls && port === 443) || (!isTls && port === 80) ? host : `${host}:${port}`;
        const reqLines = [
          `GET ${requestPath} HTTP/1.1`,
          `Host: ${hostHeader}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          '',
          ''
        ];
        socket.write(reqLines.join('\r\n'));
      };

      if (this.socketFactory) {
        queueMicrotask(sendHandshake);
      } else {
        socket.once(isTls ? 'secureConnect' : 'connect', sendHandshake);
      }

      socket.on('data', (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!this.upgraded) {
          const headerEnd = this.buffer.indexOf('\r\n\r\n');
          if (headerEnd === -1) {
            return;
          }
          const headerText = this.buffer.subarray(0, headerEnd).toString('utf8');
          this.buffer = this.buffer.subarray(headerEnd + 4);
          const lines = headerText.split('\r\n');
          const statusLine = lines[0] || '';
          if (!/^HTTP\/1\.[01]\s+101\b/i.test(statusLine)) {
            if (!settled) {
              settled = true;
              clearTimeout(timeout);
              this.close();
              reject(new BtcTurkApiError(`WebSocket upgrade failed: ${statusLine}`, { status: 502 }));
            }
            return;
          }
          const headers = {};
          for (const line of lines.slice(1)) {
            const sep = line.indexOf(':');
            if (sep > 0) {
              headers[line.slice(0, sep).trim().toLowerCase()] = line.slice(sep + 1).trim();
            }
          }
          if (headers['sec-websocket-accept'] !== expectedAccept) {
            if (!settled) {
              settled = true;
              clearTimeout(timeout);
              this.close();
              reject(new BtcTurkApiError('Invalid Sec-WebSocket-Accept header from server.', { status: 502 }));
            }
            return;
          }
          this.upgraded = true;
          settled = true;
          clearTimeout(timeout);
          resolve();
          this.#drainFrames();
        } else {
          this.#drainFrames();
        }
      });
    });
  }

  #drainFrames() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) {
        return;
      }

      let payload = this.buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      }
      this.buffer = this.buffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        // Close frame
        if (!this.closed && this.socket && !this.socket.destroyed) {
          try {
            this.socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
          } catch {
            // Ignore write errors during close
          }
        }
        this.close();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (!this.closed && this.socket && !this.socket.destroyed) {
          this.socket.write(encodeClientFrame(0xA, payload));
        }
        continue;
      }
      if (opcode === 0xA) {
        // Pong
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.#emitText(payload.toString('utf8'));
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
        }
      } else if (opcode === 0x0 && this.fragmentOpcode !== null) {
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          this.fragments = [];
          this.fragmentOpcode = null;
          this.#emitText(full.toString('utf8'));
        }
      }
    }
  }

  #emitText(text) {
    const decoded = decodeWsMessage(text);
    if (!decoded) {
      return;
    }
    for (const listener of this.listeners) {
      listener(decoded);
    }
  }

  /**
   * Sends a JSON tuple `[type, payload]` respecting the 10 messages/second WebSocket rate limit.
   * @param {[number, Record<string, unknown>]} messageTuple
   * @returns {Promise<void>}
   */
  send(messageTuple) {
    const task = this.sendQueue.then(async () => {
      if (!this.socket || !this.upgraded || this.closed) {
        throw new BtcTurkApiError('WebSocket is not connected.', { status: 503 });
      }
      const now = this.nowFn();
      const elapsed = now - this.lastSendAt;
      if (this.lastSendAt > 0 && elapsed < 110) {
        await new Promise((resolve) => setTimeout(resolve, 110 - elapsed));
      }
      const encoded = encodeClientFrame(0x1, Buffer.from(JSON.stringify(messageTuple), 'utf8'));
      this.socket.write(encoded);
      this.lastSendAt = this.nowFn();
    });
    this.sendQueue = task.catch(() => {});
    return task;
  }

  async authenticate() {
    if (!this.apiKey || !this.apiSecret) {
      throw new BtcTurkApiError('BTCTURK_API_KEY and BTCTURK_API_SECRET are required for WebSocket login (message 114).', {
        status: 401
      });
    }
    const stamp = this.nextStamp();
    const frame = buildWsAuthMessage({
      apiKey: this.apiKey,
      apiSecret: this.apiSecret,
      stamp,
      nonceMs: this.nonceMs
    });
    await this.send(frame);
  }

  async subscribe(channel, event) {
    await this.send([151, { type: 151, channel, event, join: true }]);
  }

  async unsubscribe(channel, event) {
    await this.send([151, { type: 151, channel, event, join: false }]);
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.socket && !this.socket.destroyed) {
      try {
        if (this.upgraded) {
          this.socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
        }
      } catch {
        // Ignore socket write errors on close
      }
      this.socket.end();
      this.socket.destroy();
    }
  }
}

/**
 * Connects to the BtcTurk Global WebSocket feed, optionally authenticates (type 114),
 * subscribes to requested channels (type 151), collects events for `durationMs`, and closes cleanly.
 *
 * @param {{
 *   wsUrl: string,
 *   apiKey?: string,
 *   apiSecret?: string,
 *   nonceMs?: number,
 *   nextStamp?: () => number,
 *   authenticate?: boolean,
 *   subscriptions?: Array<{ channel: string, event: string }>,
 *   durationMs?: number,
 *   maxMessages?: number,
 *   socketFactory?: (opts: { host: string, port: number, isTls: boolean }) => import('node:stream').Duplex
 * }} options
 */
export async function captureWebSocketSnapshot(options) {
  const durationMs = Math.min(Math.max(Number(options.durationMs ?? 2000), 250), 15000);
  const maxMessages = Math.min(Math.max(Number(options.maxMessages ?? 50), 1), 200);
  const subscriptions = Array.isArray(options.subscriptions) ? options.subscriptions : [];
  if (subscriptions.length > 50) {
    throw new BtcTurkApiError('BtcTurk WebSocket allows at most 50 subscriptions per connection.', {
      status: 400,
      code: 1038,
      apiMessage: 'INVALID_REQUEST_ERROR'
    });
  }

  const client = new BtcTurkWebSocketClient({
    url: options.wsUrl,
    apiKey: options.apiKey,
    apiSecret: options.apiSecret,
    nonceMs: options.nonceMs,
    nextStamp: options.nextStamp,
    socketFactory: options.socketFactory
  });

  const messages = [];
  let loginResult = null;
  const subscriptionResults = [];

  client.onMessage((msg) => {
    if (msg.type === 114) {
      loginResult = msg.payload;
    } else if (msg.type === 100) {
      subscriptionResults.push(msg.payload);
    }
    if (messages.length < maxMessages) {
      messages.push(msg);
    }
  });

  try {
    await client.connect();
    if (options.authenticate) {
      await client.authenticate();
    }
    for (const sub of subscriptions) {
      if (sub?.channel && sub?.event) {
        await client.subscribe(sub.channel, sub.event);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, durationMs));
  } finally {
    client.close();
  }

  const authRequested = Boolean(options.authenticate);
  const authenticated = authRequested && Boolean(
    loginResult &&
    (loginResult.ok === true || loginResult.success === true || loginResult.message === 'OK')
  );

  return {
    wsUrl: options.wsUrl,
    authRequested,
    authenticated,
    loginResult,
    loginMessage: loginResult?.message ?? null,
    subscriptionResults,
    lastError: client.lastError ? client.lastError.message : null,
    capturedCount: messages.length,
    messages
  };
}
