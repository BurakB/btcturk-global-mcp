import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { buildWsAuthMessage, createStampGenerator, defaultStampGenerator } from './auth.mjs';
import { BtcTurkApiError } from './errors.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const DEFAULT_MAX_WS_FRAME_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_WS_HANDSHAKE_HEADER_BYTES = 16 * 1024; // 16 KiB

const MAX_WS_JSON_DEPTH = 32;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenOrDeepKeys(value, depth = 0) {
  if (depth > MAX_WS_JSON_DEPTH) {
    return true;
  }
  if (value === null || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasForbiddenOrDeepKeys(value[i], depth + 1)) {
        return true;
      }
    }
    return false;
  }
  const keys = Object.getOwnPropertyNames(value);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (FORBIDDEN_KEYS.has(k) || hasForbiddenOrDeepKeys(value[k], depth + 1)) {
      return true;
    }
  }
  return false;
}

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
  428: 'tradingView',
  431: 'orderBook',
  432: 'orderBookDifference',
  441: 'orderMatched',
  451: 'orderInserted',
  452: 'orderCancelled',
  453: 'orderUpdated',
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
  if (typeof rawText !== 'string' || rawText.length > DEFAULT_MAX_WS_MESSAGE_BYTES) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== 'number' ||
    !Number.isFinite(parsed[0]) ||
    typeof parsed[1] !== 'object' ||
    parsed[1] === null ||
    hasForbiddenOrDeepKeys(parsed[1])
  ) {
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
   *   authenticate?: boolean,
   *   allowInsecureWs?: boolean,
   *   allowInsecureUrls?: boolean,
   *   maxFrameBytes?: number,
   *   maxMessageBytes?: number,
   *   nonceMs?: number,
   *   connectTimeoutMs?: number,
   *   nowFn?: () => number,
   *   nextStamp?: () => number,
   *   tlsConnect?: typeof tls.connect,
   *   socketFactory?: (opts: { host: string, port: number, isTls: boolean, tlsOptions: tls.ConnectionOptions | null }) => import('node:stream').Duplex
   * }} options
   */
  constructor(options) {
    if (!options || typeof options.url !== 'string' || !options.url.trim()) {
      throw new BtcTurkApiError('WebSocket URL is required.', { status: 400, source: 'local' });
    }
    if (options.url.length > 2048) {
      throw new BtcTurkApiError('WebSocket URL exceeds maximum length of 2048 characters.', { status: 400, source: 'local' });
    }
    try {
      this.url = new URL(options.url);
    } catch {
      throw new BtcTurkApiError('Invalid WebSocket URL.', { status: 400, source: 'local' });
    }
    if (this.url.username || this.url.password) {
      throw new BtcTurkApiError('WebSocket URL must not include embedded credentials.', { status: 400, source: 'local' });
    }

    this.apiKey = options.apiKey || '';
    this.apiSecret = options.apiSecret || '';
    this.authIntended = Boolean(options.authenticate);
    this.allowInsecureWs = Boolean(options.allowInsecureWs || options.allowInsecureUrls);
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_WS_FRAME_BYTES;
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_WS_MESSAGE_BYTES;
    this.nonceMs = options.nonceMs;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 8_000;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.tlsConnect = options.tlsConnect ?? tls.connect;
    this.socketFactory = options.socketFactory ?? null;
    this.nextStamp = options.nextStamp ?? (options.nowFn ? createStampGenerator(this.nowFn) : defaultStampGenerator);

    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.upgraded = false;
    this.closed = false;
    this.lastError = null;
    this.fragments = [];
    this.fragmentBytes = 0;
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
      throw new BtcTurkApiError(`Unsupported WebSocket protocol: ${this.url.protocol}`, { status: 400, source: 'local' });
    }
    if (!isTls && !this.allowInsecureWs && (this.authIntended || Boolean(this.apiSecret))) {
      throw new BtcTurkApiError(
        'Refusing plaintext ws:// connection when authentication or apiSecret is provided. Use wss:// or set allowInsecureWs: true.',
        { status: 400, source: 'local' }
      );
    }

    const rawHostname = this.url.hostname;
    const connectHost =
      rawHostname.startsWith('[') && rawHostname.endsWith(']')
        ? rawHostname.slice(1, -1)
        : rawHostname;
    const port = this.url.port ? Number(this.url.port) : (isTls ? 443 : 80);
    if (!connectHost || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new BtcTurkApiError('Invalid WebSocket host or port.', { status: 400, source: 'local' });
    }
    const requestPath = `${this.url.pathname || '/'}${this.url.search || ''}`;
    if (/[\x00-\x1f\x7f]/.test(rawHostname) || /[\x00-\x1f\x7f]/.test(connectHost) || /[\x00-\x1f\x7f]/.test(requestPath)) {
      throw new BtcTurkApiError('Invalid control characters in WebSocket URL.', { status: 400, source: 'local' });
    }

    const wsKey = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
    const tlsOptions = isTls
      ? {
          host: connectHost,
          port,
          ...(net.isIP(connectHost) === 0 ? { servername: connectHost } : {}),
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          ALPNProtocols: ['http/1.1']
        }
      : null;

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.close();
          reject(new BtcTurkApiError(`WebSocket connection timed out after ${this.connectTimeoutMs}ms`, { status: 504 }));
        }
      }, this.connectTimeoutMs);

      const failHandshake = (apiErr) => {
        this.lastError = apiErr;
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          this.close();
          reject(apiErr);
        } else {
          this.close();
        }
      };

      const onError = (err) => {
        this.lastError = err;
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          this.close();
          reject(new BtcTurkApiError(`WebSocket error: ${err?.message || 'socket failure'}`, { status: 503 }));
        } else {
          this.close();
        }
      };

      const onPrematureClose = () => {
        this.closed = true;
        if (!settled && !this.upgraded) {
          settled = true;
          clearTimeout(timeout);
          this.close();
          reject(
            new BtcTurkApiError('WebSocket connection closed before HTTP 101 upgrade completed.', {
              status: 502,
              source: 'local'
            })
          );
        }
      };

      let socket;
      try {
        socket = this.socketFactory
          ? this.socketFactory({ host: connectHost, port, isTls, tlsOptions })
          : isTls
            ? this.tlsConnect(tlsOptions)
            : net.connect({ host: connectHost, port });
      } catch (syncErr) {
        onError(syncErr);
        return;
      }

      this.socket = socket;
      socket.on('error', onError);
      socket.on('end', onPrematureClose);
      socket.on('close', onPrematureClose);

      const sendHandshake = () => {
        if (!this.socketFactory && isTls && socket.authorized === false) {
          onError(socket.authorizationError || new Error('TLS peer certificate was not authorized'));
          return;
        }
        const hostHeader = (isTls && port === 443) || (!isTls && port === 80) ? rawHostname : `${rawHostname}:${port}`;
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

      const maxRawBufferAllowance =
        Math.max(this.maxFrameBytes, this.maxMessageBytes) + MAX_WS_HANDSHAKE_HEADER_BYTES + 65536;

      socket.on('data', (chunk) => {
        if (this.closed) {
          return;
        }
        const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

        if (!this.upgraded) {
          // Guard pre-101 header buffer growth BEFORE allocating unbounded buffers.
          if (this.buffer.length + incoming.length > maxRawBufferAllowance) {
            this.buffer = Buffer.alloc(0);
            failHandshake(new BtcTurkApiError('WebSocket handshake response exceeded maximum allowed size.', { status: 502 }));
            return;
          }
          this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);
          const headerEnd = this.buffer.indexOf('\r\n\r\n');
          if (headerEnd === -1) {
            if (this.buffer.length > MAX_WS_HANDSHAKE_HEADER_BYTES) {
              this.buffer = Buffer.alloc(0);
              failHandshake(new BtcTurkApiError('WebSocket handshake headers exceeded 16 KiB limit.', { status: 502 }));
            }
            return;
          }
          if (headerEnd > MAX_WS_HANDSHAKE_HEADER_BYTES) {
            this.buffer = Buffer.alloc(0);
            failHandshake(new BtcTurkApiError('WebSocket handshake headers exceeded 16 KiB limit.', { status: 502 }));
            return;
          }

          const headerText = this.buffer.subarray(0, headerEnd).toString('utf8');
          this.buffer =
            this.buffer.length === headerEnd + 4 ? Buffer.alloc(0) : this.buffer.subarray(headerEnd + 4);

          const lines = headerText.split('\r\n');
          const statusLine = lines[0] || '';
          if (!/^HTTP\/1\.1\s+101(?:\s|$)/i.test(statusLine)) {
            failHandshake(new BtcTurkApiError(`WebSocket upgrade failed: ${statusLine.slice(0, 128)}`, { status: 502 }));
            return;
          }

          const headers = Object.create(null);
          let acceptCount = 0;
          for (const line of lines.slice(1)) {
            const sep = line.indexOf(':');
            if (sep > 0) {
              const name = line.slice(0, sep).trim().toLowerCase();
              const value = line.slice(sep + 1).trim();
              if (name === 'sec-websocket-accept') {
                acceptCount += 1;
              }
              headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
            }
          }

          if (acceptCount !== 1 || headers['sec-websocket-accept'] !== expectedAccept) {
            failHandshake(new BtcTurkApiError('Invalid Sec-WebSocket-Accept header from server.', { status: 502 }));
            return;
          }
          if ('upgrade' in headers && !/\bwebsocket\b/i.test(headers.upgrade)) {
            failHandshake(new BtcTurkApiError('Invalid Upgrade header in WebSocket 101 response.', { status: 502 }));
            return;
          }
          if ('connection' in headers && !/\bupgrade\b/i.test(headers.connection)) {
            failHandshake(new BtcTurkApiError('Invalid Connection header in WebSocket 101 response.', { status: 502 }));
            return;
          }
          if ('sec-websocket-extensions' in headers && headers['sec-websocket-extensions'] !== '') {
            failHandshake(new BtcTurkApiError('Unsolicited Sec-WebSocket-Extensions header from server.', { status: 502 }));
            return;
          }
          if ('sec-websocket-protocol' in headers && headers['sec-websocket-protocol'] !== '') {
            failHandshake(new BtcTurkApiError('Unsolicited Sec-WebSocket-Protocol header from server.', { status: 502 }));
            return;
          }

          this.upgraded = true;
          settled = true;
          clearTimeout(timeout);
          resolve();
          this.#drainFrames();
        } else {
          if (this.buffer.length + incoming.length > maxRawBufferAllowance) {
            this.#failProtocol(
              `WebSocket receive buffer exceeded maximum of ${this.maxFrameBytes} bytes.`,
              1009
            );
            return;
          }
          this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);
          this.#drainFrames();
        }
      });
    });
  }

  #failProtocol(message, closeCode = 1002) {
    const err = new BtcTurkApiError(message, { status: 502, source: 'local' });
    this.lastError = err;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = null;
    if (!this.closed) {
      this.closed = true;
      if (this.socket && !this.socket.destroyed) {
        try {
          if (this.upgraded && closeCode) {
            const codeBuf = Buffer.alloc(2);
            codeBuf.writeUInt16BE(closeCode, 0);
            this.socket.write(encodeClientFrame(0x8, codeBuf));
          }
        } catch {
          // Ignore socket write errors when tearing down malformed stream
        }
        this.socket.end();
        this.socket.destroy();
      }
    }
  }

  #drainFrames() {
    while (this.buffer.length >= 2 && !this.closed) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;

      // RFC 6455 §5.2: RSV1, RSV2, RSV3 MUST be 0 unless an extension was negotiated.
      if (rsv !== 0) {
        this.#failProtocol('WebSocket protocol error: non-zero RSV bits without negotiated extension.', 1002);
        return;
      }

      // RFC 6455 §5.1: Server-to-client frames MUST NOT be masked.
      if (masked) {
        this.#failProtocol('WebSocket protocol error: server-to-client frames must not be masked.', 1002);
        return;
      }

      const isKnownOpcode =
        opcode === 0x0 || opcode === 0x1 || opcode === 0x2 || opcode === 0x8 || opcode === 0x9 || opcode === 0xA;
      if (!isKnownOpcode) {
        this.#failProtocol(`WebSocket protocol error: unsupported opcode 0x${opcode.toString(16)}.`, 1002);
        return;
      }

      let payloadLen = b1 & 0x7f;
      // RFC 6455 §5.5: Control frames MUST NOT be fragmented and MUST have payload <= 125 bytes.
      if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
        this.#failProtocol('WebSocket protocol error: control frames cannot be fragmented or exceed 125 bytes.', 1002);
        return;
      }

      let offset = 2;
      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        // RFC 6455 §5.2: Most significant bit of 64-bit length MUST be 0.
        if ((bigLen & 0x8000000000000000n) !== 0n) {
          this.#failProtocol('WebSocket protocol error: invalid 64-bit frame length MSB.', 1002);
          return;
        }
        // Check max frame size BEFORE converting to Number or buffering payload bytes.
        if (bigLen > BigInt(this.maxFrameBytes)) {
          this.#failProtocol(
            `WebSocket frame payload (${bigLen.toString()} bytes) exceeds maximum of ${this.maxFrameBytes} bytes.`,
            1009
          );
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxFrameBytes) {
        this.#failProtocol(
          `WebSocket frame payload (${payloadLen} bytes) exceeds maximum of ${this.maxFrameBytes} bytes.`,
          1009
        );
        return;
      }

      // Check cumulative fragmented message limit BEFORE waiting for more bytes.
      if (opcode === 0x0) {
        if (this.fragmentOpcode === null) {
          this.#failProtocol('WebSocket protocol error: unexpected continuation frame.', 1002);
          return;
        }
        if (this.fragmentBytes + payloadLen > this.maxMessageBytes) {
          this.#failProtocol(
            `WebSocket fragmented message exceeds maximum of ${this.maxMessageBytes} bytes.`,
            1009
          );
          return;
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragmentOpcode !== null) {
          this.#failProtocol(
            'WebSocket protocol error: received new data frame before fragmented message completed.',
            1002
          );
          return;
        }
        if (payloadLen > this.maxMessageBytes) {
          this.#failProtocol(
            `WebSocket message payload (${payloadLen} bytes) exceeds maximum of ${this.maxMessageBytes} bytes.`,
            1009
          );
          return;
        }
      }

      if (this.buffer.length < offset + payloadLen) {
        return;
      }

      const payload = this.buffer.subarray(offset, offset + payloadLen);
      this.buffer =
        this.buffer.length === offset + payloadLen
          ? Buffer.alloc(0)
          : this.buffer.subarray(offset + payloadLen);

      if (opcode === 0x8) {
        // RFC 6455 §5.5.1: Close frame body must be 0 bytes or >= 2 bytes (2-byte status code + optional UTF-8 reason).
        if (payloadLen === 1) {
          this.#failProtocol('WebSocket protocol error: invalid 1-byte close frame payload.', 1002);
          return;
        }
        if (!this.closed) {
          // Mark closed BEFORE replying so subsequent close() calls never emit a duplicate close frame.
          this.closed = true;
          if (this.socket && !this.socket.destroyed) {
            try {
              this.socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
            } catch {
              // Ignore write errors during close
            }
            this.socket.end();
            this.socket.destroy();
          }
        }
        return;
      }

      if (opcode === 0x9) {
        // Ping -> Pong
        if (!this.closed && this.socket && !this.socket.destroyed) {
          try {
            this.socket.write(encodeClientFrame(0xA, payload));
          } catch {
            // Ignore write errors on closing socket
          }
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
          this.fragments = [Buffer.from(payload)];
          this.fragmentBytes = payloadLen;
        }
      } else if (opcode === 0x0) {
        this.fragments.push(Buffer.from(payload));
        this.fragmentBytes += payloadLen;
        if (fin) {
          const full = Buffer.concat(this.fragments, this.fragmentBytes);
          this.fragments = [];
          this.fragmentBytes = 0;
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
    for (const listener of [...this.listeners]) {
      try {
        listener(decoded);
      } catch (err) {
        this.lastError = err instanceof Error ? err : new Error(String(err));
      }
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
      if (!this.socket || !this.upgraded || this.closed) {
        throw new BtcTurkApiError('WebSocket is not connected.', { status: 503 });
      }
      const encoded = encodeClientFrame(0x1, Buffer.from(JSON.stringify(messageTuple), 'utf8'));
      this.socket.write(encoded);
      this.lastSendAt = this.nowFn();
    });
    this.sendQueue = task.catch(() => {});
    return task;
  }

  async authenticate() {
    if (this.url.protocol !== 'wss:' && !this.allowInsecureWs) {
      throw new BtcTurkApiError(
        'Refusing to send WebSocket credentials over plaintext ws://. Use wss:// or set allowInsecureWs: true.',
        { status: 400, source: 'local' }
      );
    }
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
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = null;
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
 *   allowInsecureWs?: boolean,
 *   allowInsecureUrls?: boolean,
 *   maxFrameBytes?: number,
 *   maxMessageBytes?: number,
 *   subscriptions?: Array<{ channel: string, event: string }>,
 *   durationMs?: number,
 *   maxMessages?: number,
 *   tlsConnect?: typeof tls.connect,
 *   socketFactory?: (opts: { host: string, port: number, isTls: boolean, tlsOptions: tls.ConnectionOptions | null }) => import('node:stream').Duplex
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

  const authRequested = Boolean(options.authenticate);
  const allowInsecureWs = Boolean(options.allowInsecureWs || options.allowInsecureUrls);

  const client = new BtcTurkWebSocketClient({
    url: options.wsUrl,
    apiKey: options.apiKey,
    apiSecret: options.apiSecret,
    authenticate: authRequested,
    allowInsecureWs,
    maxFrameBytes: options.maxFrameBytes,
    maxMessageBytes: options.maxMessageBytes,
    nonceMs: options.nonceMs,
    nextStamp: options.nextStamp,
    tlsConnect: options.tlsConnect,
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
    if (authRequested) {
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
