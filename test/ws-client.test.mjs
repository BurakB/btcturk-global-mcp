import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { duplexPair } from 'node:stream';
import test from 'node:test';
import {
  BtcTurkWebSocketClient,
  DEFAULT_MAX_WS_FRAME_BYTES,
  DEFAULT_MAX_WS_MESSAGE_BYTES,
  MAX_WS_HANDSHAKE_HEADER_BYTES,
  captureWebSocketSnapshot,
  decodeWsMessage
} from '../server/ws-client.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeServerFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function decodeMaskedClientFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buf.length) break;
    let payload = buf.subarray(pos + maskLen, pos + maskLen + len);
    if (masked) {
      const mask = buf.subarray(pos, pos + 4);
      const out = Buffer.alloc(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = payload[i] ^ mask[i & 3];
      }
      payload = out;
    }
    frames.push({ opcode, payload });
    offset = pos + maskLen + len;
  }
  return { frames, remaining: buf.subarray(offset) };
}

test('BtcTurkWebSocketClient performs RFC 6455 handshake, Ping/Pong, 114 auth, 151 subscribe, and decodes 423 without type field', async () => {
  const receivedFrames = [];
  let pongReceived = false;

  const [clientSocket, serverSocket] = duplexPair();
  let upgraded = false;
  let rawBuf = Buffer.alloc(0);

  serverSocket.on('data', (chunk) => {
    rawBuf = Buffer.concat([rawBuf, chunk]);
    if (!upgraded) {
      const endIdx = rawBuf.indexOf('\r\n\r\n');
      if (endIdx === -1) return;
      const reqText = rawBuf.subarray(0, endIdx).toString('utf8');
      rawBuf = rawBuf.subarray(endIdx + 4);
      const keyMatch = reqText.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
      const accept = createHash('sha1').update(`${keyMatch[1].trim()}${WS_GUID}`).digest('base64');

      serverSocket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          ''
        ].join('\r\n')
      );
      upgraded = true;

      serverSocket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify([991, { type: 991, current: '1.0', min: '1.0' }]))));
      serverSocket.write(encodeServerFrame(0x9, Buffer.from('hb')));
    }

    if (upgraded && rawBuf.length > 0) {
      const { frames, remaining } = decodeMaskedClientFrames(rawBuf);
      rawBuf = remaining;
      for (const frame of frames) {
        if (frame.opcode === 0xA && frame.payload.toString('utf8') === 'hb') {
          pongReceived = true;
        } else if (frame.opcode === 0x1) {
          const parsed = JSON.parse(frame.payload.toString('utf8'));
          receivedFrames.push(parsed);
          if (parsed[0] === 114) {
            serverSocket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify([114, { type: 114, ok: true, id: 12345, message: null }]))));
            serverSocket.write(
              encodeServerFrame(
                0x1,
                Buffer.from(
                  JSON.stringify([
                    423,
                    {
                      id: '1110063842133948902',
                      orderId: 999,
                      timestamp: 1790168707937,
                      numeratorSymbol: 'BTC',
                      denominatorSymbol: 'USDT',
                      amount: '0.01',
                      price: '85400',
                      orderType: 'buy',
                      role: 'taker'
                    }
                  ])
                )
              )
            );
            serverSocket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify([201, { type: 201, userId: 12345, payload: 'opaque' }]))));
          } else if (parsed[0] === 151) {
            serverSocket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify([100, { type: 100, ok: true, message: 'join|ticker:BTCUSDT' }]))));
            serverSocket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify([402, { type: 402, channel: 'ticker', event: 'BTCUSDT', PS: 'BTCUSDT', LA: '85417' }]))));
          }
        }
      }
    }
  });

  const snap = await captureWebSocketSnapshot({
    wsUrl: 'wss://ws.global.btcturk.com',
    apiKey: 'pk_ws',
    apiSecret: Buffer.from('ws_secret').toString('base64'),
    authenticate: true,
    subscriptions: [{ channel: 'ticker', event: 'BTCUSDT' }],
    durationMs: 350,
    socketFactory: () => clientSocket
  });

  serverSocket.destroy();

  assert.equal(pongReceived, true);
  assert.equal(snap.loginResult?.ok, true);
  assert.equal(snap.subscriptionResults[0]?.ok, true);

  const userTradeMsg = snap.messages.find((m) => m.type === 423);
  assert.ok(userTradeMsg);
  assert.equal(userTradeMsg.name, 'userTrade');
  assert.equal(userTradeMsg.payload.id, '1110063842133948902');

  const balanceMsg = snap.messages.find((m) => m.type === 201);
  assert.ok(balanceMsg?.note?.includes('opaque'));
  assert.ok(receivedFrames.some((f) => f[0] === 114));
  assert.ok(receivedFrames.some((f) => f[0] === 151));
});

test('BtcTurkWebSocketClient handles multiple late socket errors after connect without crashing process', async () => {
  const [clientSocket, serverSocket] = duplexPair();
  serverSocket.on('data', (chunk) => {
    const req = chunk.toString('utf8');
    const keyMatch = req.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
    if (keyMatch) {
      const accept = createHash('sha1').update(`${keyMatch[1].trim()}${WS_GUID}`).digest('base64');
      serverSocket.write(`HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    }
  });

  const client = new BtcTurkWebSocketClient({
    url: 'wss://ws.global.btcturk.com',
    socketFactory: () => clientSocket
  });

  await client.connect();
  clientSocket.emit('error', new Error('late error 1'));
  clientSocket.emit('error', new Error('late error 2'));
  assert.equal(client.closed, true);
  assert.equal(client.lastError?.message, 'late error 2');
  serverSocket.destroy();
});

test('captureWebSocketSnapshot reports authenticated=false on failed 114 login and shares nextStamp', async () => {
  const [clientSocket, serverSocket] = duplexPair();
  let loginTimestamp = null;
  serverSocket.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    const keyMatch = text.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
    if (keyMatch) {
      const accept = createHash('sha1').update(`${keyMatch[1].trim()}${WS_GUID}`).digest('base64');
      serverSocket.write(`HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      return;
    }
    const { frames } = decodeMaskedClientFrames(chunk);
    for (const frame of frames) {
      if (frame.opcode === 0x1) {
        const parsed = JSON.parse(frame.payload.toString('utf8'));
        if (parsed[0] === 114) {
          loginTimestamp = parsed[1].timestamp;
          serverSocket.write(
            encodeServerFrame(0x1, Buffer.from(JSON.stringify([114, { type: 114, ok: false, message: 'Invalid signature' }])))
          );
        }
      }
    }
  });

  let sharedCounter = 1_750_000_000_000;
  const sharedNextStamp = () => ++sharedCounter;

  const snap = await captureWebSocketSnapshot({
    wsUrl: 'wss://ws.global.btcturk.com',
    apiKey: 'pk_ws',
    apiSecret: Buffer.from('ws_secret').toString('base64'),
    nextStamp: sharedNextStamp,
    authenticate: true,
    durationMs: 260,
    socketFactory: () => clientSocket
  });
  serverSocket.destroy();

  assert.equal(snap.authRequested, true);
  assert.equal(snap.authenticated, false);
  assert.equal(snap.loginMessage, 'Invalid signature');
  assert.equal(loginTimestamp, 1_750_000_000_001);
  assert.equal(sharedNextStamp(), 1_750_000_000_002);
});

function createUpgradedPair(clientOptions = {}) {
  const [clientSocket, serverSocket] = duplexPair();
  let upgraded = false;
  let serverRawBuf = Buffer.alloc(0);
  const clientFrames = [];

  serverSocket.on('data', (chunk) => {
    serverRawBuf = Buffer.concat([serverRawBuf, chunk]);
    if (!upgraded) {
      const endIdx = serverRawBuf.indexOf('\r\n\r\n');
      if (endIdx === -1) return;
      const reqText = serverRawBuf.subarray(0, endIdx).toString('utf8');
      serverRawBuf = serverRawBuf.subarray(endIdx + 4);
      const keyMatch = reqText.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
      const accept = createHash('sha1').update(`${keyMatch[1].trim()}${WS_GUID}`).digest('base64');
      serverSocket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          ''
        ].join('\r\n')
      );
      upgraded = true;
    }
    if (upgraded && serverRawBuf.length > 0) {
      const { frames, remaining } = decodeMaskedClientFrames(serverRawBuf);
      serverRawBuf = remaining;
      clientFrames.push(...frames);
    }
  });

  const client = new BtcTurkWebSocketClient({
    url: 'wss://ws.global.btcturk.com',
    socketFactory: () => clientSocket,
    ...clientOptions
  });

  return { client, clientSocket, serverSocket, clientFrames };
}

test('Security: enforces max frame payload & fragmented message size BEFORE allocating/growing buffers (64-bit length OOM defense)', async () => {
  assert.equal(DEFAULT_MAX_WS_FRAME_BYTES, 16 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_WS_MESSAGE_BYTES, 16 * 1024 * 1024);

  // 1) Malicious 64-bit length header claiming 1 GiB (> 16 MiB) must abort on the 10-byte header alone with close code 1009.
  const pair1 = createUpgradedPair();
  await pair1.client.connect();
  const header1GiB = Buffer.alloc(10);
  header1GiB[0] = 0x81; // FIN + text
  header1GiB[1] = 127;
  header1GiB.writeBigUInt64BE(BigInt(1024 * 1024 * 1024), 2);
  pair1.serverSocket.write(header1GiB);
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(pair1.client.closed, true);
  assert.match(pair1.client.lastError?.message ?? '', /exceeds maximum/i);
  const closeFrame1 = pair1.clientFrames.find((f) => f.opcode === 0x8);
  assert.ok(closeFrame1, 'Client must send RFC 6455 close frame on oversized header');
  assert.equal(closeFrame1.payload.readUInt16BE(0), 1009);
  pair1.serverSocket.destroy();

  // 2) Malicious 64-bit length with MSB=1 (RFC 6455 §5.2 violation) must fail with protocol error 1002.
  const pairMsb = createUpgradedPair();
  await pairMsb.client.connect();
  const headerMsb = Buffer.alloc(10);
  headerMsb[0] = 0x81;
  headerMsb[1] = 127;
  headerMsb.writeBigUInt64BE(0x8000000000000010n, 2);
  pairMsb.serverSocket.write(headerMsb);
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(pairMsb.client.closed, true);
  assert.match(pairMsb.client.lastError?.message ?? '', /MSB/i);
  assert.equal(pairMsb.clientFrames.find((f) => f.opcode === 0x8)?.payload.readUInt16BE(0), 1002);
  pairMsb.serverSocket.destroy();

  // 3) Fragmentation OOM defense: individual fragments <= maxFrameBytes (600 <= 1024) whose cumulative size (1200)
  // exceeds maxMessageBytes (1024) must be rejected before reassembly with close code 1009.
  const pairFrag = createUpgradedPair({ maxFrameBytes: 1024, maxMessageBytes: 1024 });
  const received = [];
  pairFrag.client.onMessage((m) => received.push(m));
  await pairFrag.client.connect();

  const frag1Payload = Buffer.alloc(600, 'a');
  const frag1Header = Buffer.alloc(4);
  frag1Header[0] = 0x01; // FIN=0, opcode=text
  frag1Header[1] = 126;
  frag1Header.writeUInt16BE(frag1Payload.length, 2);
  pairFrag.serverSocket.write(Buffer.concat([frag1Header, frag1Payload]));

  const frag2Payload = Buffer.alloc(600, 'b');
  const frag2Header = Buffer.alloc(4);
  frag2Header[0] = 0x80; // FIN=1, opcode=continuation
  frag2Header[1] = 126;
  frag2Header.writeUInt16BE(frag2Payload.length, 2);
  pairFrag.serverSocket.write(Buffer.concat([frag2Header, frag2Payload]));
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(pairFrag.client.closed, true);
  assert.equal(received.length, 0);
  assert.match(pairFrag.client.lastError?.message ?? '', /fragmented message exceeds maximum/i);
  assert.equal(pairFrag.clientFrames.find((f) => f.opcode === 0x8)?.payload.readUInt16BE(0), 1009);
  pairFrag.serverSocket.destroy();

  // 4) Valid fragmented message within maxMessageBytes still reassembles cleanly.
  const pairOk = createUpgradedPair({ maxFrameBytes: 1024, maxMessageBytes: 1024 });
  const okMsgs = [];
  pairOk.client.onMessage((m) => okMsgs.push(m));
  await pairOk.client.connect();
  const fullJson = Buffer.from(JSON.stringify([402, { channel: 'ticker', PS: 'BTCUSDT', LA: '90000' }]), 'utf8');
  const half = Math.floor(fullJson.length / 2);
  const f1 = Buffer.concat([Buffer.from([0x01, half]), fullJson.subarray(0, half)]);
  const f2 = Buffer.concat([Buffer.from([0x80, fullJson.length - half]), fullJson.subarray(half)]);
  pairOk.serverSocket.write(Buffer.concat([f1, f2]));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(okMsgs.length, 1);
  assert.equal(okMsgs[0].type, 402);
  pairOk.client.close();
  pairOk.serverSocket.destroy();
});

test('Security: enforces RFC 6455 §5.1 / §5.2 by rejecting server-masked frames, non-zero RSV1/RSV2/RSV3 bits, and malformed frames', async () => {
  // Server-to-client masked frame -> protocol error 1002 (prevents proxy/frame-confusion attacks).
  {
    const { client, serverSocket, clientFrames } = createUpgradedPair();
    let called = false;
    client.onMessage(() => {
      called = true;
    });
    await client.connect();

    const payload = Buffer.from(JSON.stringify([402, { PS: 'BTCUSDT' }]), 'utf8');
    const mask = Buffer.from([1, 2, 3, 4]);
    const maskedPayload = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
    const badServerFrame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, maskedPayload]);
    serverSocket.write(badServerFrame);
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(called, false, 'Masked server frame must never be dispatched to listeners');
    assert.equal(client.closed, true);
    assert.match(client.lastError?.message ?? '', /must not be masked/i);
    assert.equal(clientFrames.find((f) => f.opcode === 0x8)?.payload.readUInt16BE(0), 1002);
    serverSocket.destroy();
  }

  // Non-zero RSV1 (0x40), RSV2 (0x20), RSV3 (0x10) without negotiated extension -> protocol error 1002.
  for (const rsvBit of [0x40, 0x20, 0x10]) {
    const { client, serverSocket, clientFrames } = createUpgradedPair();
    let called = false;
    client.onMessage(() => {
      called = true;
    });
    await client.connect();

    const payload = Buffer.from(JSON.stringify([402, { PS: 'BTCUSDT' }]), 'utf8');
    serverSocket.write(Buffer.concat([Buffer.from([0x80 | rsvBit | 0x01, payload.length]), payload]));
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(called, false, `Frame with RSV bit 0x${rsvBit.toString(16)} must be rejected`);
    assert.equal(client.closed, true);
    assert.match(client.lastError?.message ?? '', /RSV/i);
    assert.equal(clientFrames.find((f) => f.opcode === 0x8)?.payload.readUInt16BE(0), 1002);
    serverSocket.destroy();
  }

  // Unexpected continuation frame (opcode 0x0 without initial fragment) -> 1002.
  {
    const { client, serverSocket, clientFrames } = createUpgradedPair();
    await client.connect();
    serverSocket.write(Buffer.from([0x80, 0x02, 0x7b, 0x7d]));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(client.closed, true);
    assert.equal(clientFrames.find((f) => f.opcode === 0x8)?.payload.readUInt16BE(0), 1002);
    serverSocket.destroy();
  }

  // decodeWsMessage rejects prototype-pollution payloads in WS messages.
  assert.equal(decodeWsMessage('[402,{"__proto__":{"polluted":true}}]'), null);
  assert.equal(decodeWsMessage('[402,{"constructor":{"prototype":{"polluted":true}}}]'), null);

  // Kripto message types 428 (tradingView) and 453 (orderUpdated) decode cleanly
  const tvMsg = decodeWsMessage('[428,{"pair":"BTCTRY","resolution":"60","close":"3100000"}]');
  assert.equal(tvMsg?.type, 428);
  assert.equal(tvMsg?.name, 'tradingView');

  const updMsg = decodeWsMessage('[453,{"id":123,"status":"Partial"}]');
  assert.equal(updMsg?.type, 453);
  assert.equal(updMsg?.name, 'orderUpdated');
});

test('Security: strictly verifies Sec-WebSocket-Accept, rejects duplicate/unsolicited 101 headers, and caps handshake header size', async () => {
  // Missing Sec-WebSocket-Accept
  {
    const [clientSocket, serverSocket] = duplexPair();
    serverSocket.on('data', () => {
      serverSocket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
    const client = new BtcTurkWebSocketClient({ url: 'wss://ws.global.btcturk.com', socketFactory: () => clientSocket });
    await assert.rejects(() => client.connect(), (err) => err.status === 502 && /Sec-WebSocket-Accept/i.test(err.message));
    serverSocket.destroy();
  }

  // Forged / mismatched Sec-WebSocket-Accept
  {
    const [clientSocket, serverSocket] = duplexPair();
    serverSocket.on('data', () => {
      serverSocket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
      );
    });
    const client = new BtcTurkWebSocketClient({ url: 'wss://ws.global.btcturk.com', socketFactory: () => clientSocket });
    await assert.rejects(() => client.connect(), (err) => err.status === 502 && /Sec-WebSocket-Accept/i.test(err.message));
    serverSocket.destroy();
  }

  // Duplicate Sec-WebSocket-Accept header smuggling (invalid + valid) must be rejected
  {
    const [clientSocket, serverSocket] = duplexPair();
    serverSocket.on('data', (chunk) => {
      const keyMatch = chunk.toString('utf8').match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
      const accept = createHash('sha1').update(`${keyMatch[1].trim()}${WS_GUID}`).digest('base64');
      serverSocket.write(
        `HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: bogus\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
    });
    const client = new BtcTurkWebSocketClient({ url: 'wss://ws.global.btcturk.com', socketFactory: () => clientSocket });
    await assert.rejects(() => client.connect(), (err) => err.status === 502 && /Sec-WebSocket-Accept/i.test(err.message));
    serverSocket.destroy();
  }

  // Unsolicited Sec-WebSocket-Extensions must be rejected
  {
    const [clientSocket, serverSocket] = duplexPair();
    serverSocket.on('data', (chunk) => {
      const keyMatch = chunk.toString('utf8').match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
      const accept = createHash('sha1').update(`${keyMatch[1].trim()}${WS_GUID}`).digest('base64');
      serverSocket.write(
        `HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n`
      );
    });
    const client = new BtcTurkWebSocketClient({ url: 'wss://ws.global.btcturk.com', socketFactory: () => clientSocket });
    await assert.rejects(() => client.connect(), (err) => err.status === 502 && /Extensions/i.test(err.message));
    serverSocket.destroy();
  }

  // Oversized pre-101 HTTP headers (> 16 KiB without \r\n\r\n) must reject promptly without OOM
  {
    const [clientSocket, serverSocket] = duplexPair();
    serverSocket.on('data', () => {
      serverSocket.write(Buffer.alloc(MAX_WS_HANDSHAKE_HEADER_BYTES + 256, 'H'));
    });
    const client = new BtcTurkWebSocketClient({ url: 'wss://ws.global.btcturk.com', socketFactory: () => clientSocket });
    await assert.rejects(() => client.connect(), (err) => err.status === 502 && /headers exceeded/i.test(err.message));
    serverSocket.destroy();
  }
});

test('Security: enforces strict TLS options on wss: and blocks credential leak over plaintext ws: unless allowInsecureWs=true', async () => {
  // 1) Verify tlsConnect receives rejectUnauthorized: true, minVersion: TLSv1.2, servername: host, ALPNProtocols: ['http/1.1']
  let capturedTlsOpts = null;
  const [clientSocket, serverSocket] = duplexPair();
  serverSocket.on('data', (chunk) => {
    const keyMatch = chunk.toString('utf8').match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
    if (keyMatch) {
      const accept = createHash('sha1').update(`${keyMatch[1].trim()}${WS_GUID}`).digest('base64');
      serverSocket.write(`HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    }
  });

  const tlsClient = new BtcTurkWebSocketClient({
    url: 'wss://ws.global.btcturk.com',
    tlsConnect: (opts) => {
      capturedTlsOpts = opts;
      clientSocket.authorized = true;
      queueMicrotask(() => clientSocket.emit('secureConnect'));
      return clientSocket;
    }
  });
  await tlsClient.connect();
  assert.deepEqual(capturedTlsOpts, {
    host: 'ws.global.btcturk.com',
    port: 443,
    servername: 'ws.global.btcturk.com',
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    ALPNProtocols: ['http/1.1']
  });
  tlsClient.close();
  serverSocket.destroy();

  // 2) Reject plaintext ws: when apiSecret or authenticate is provided unless allowInsecureWs: true
  const secretB64 = Buffer.from('ws_secret').toString('base64');
  const insecureWithSecret = new BtcTurkWebSocketClient({
    url: 'ws://ws.global.btcturk.com',
    apiKey: 'pk_ws',
    apiSecret: secretB64
  });
  await assert.rejects(
    () => insecureWithSecret.connect(),
    (err) => err.status === 400 && /plaintext ws:\/\//i.test(err.message)
  );

  await assert.rejects(
    () =>
      captureWebSocketSnapshot({
        wsUrl: 'ws://ws.global.btcturk.com',
        apiKey: 'pk_ws',
        apiSecret: secretB64,
        authenticate: true
      }),
    (err) => err.status === 400 && /plaintext ws:\/\//i.test(err.message)
  );

  // Even calling authenticate() after connecting unauthenticated over ws:// must fail closed!
  {
    const [cs, ss] = duplexPair();
    ss.on('data', (chunk) => {
      const keyMatch = chunk.toString('utf8').match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
      if (keyMatch) {
        const accept = createHash('sha1').update(`${keyMatch[1].trim()}${WS_GUID}`).digest('base64');
        ss.write(`HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      }
    });
    const plainPublic = new BtcTurkWebSocketClient({ url: 'ws://ws.global.btcturk.com', socketFactory: () => cs });
    await plainPublic.connect();
    plainPublic.apiKey = 'pk_ws';
    plainPublic.apiSecret = secretB64;
    await assert.rejects(
      () => plainPublic.authenticate(),
      (err) => err.status === 400 && /plaintext ws:\/\//i.test(err.message)
    );
    plainPublic.close();
    ss.destroy();
  }

  // Explicit opt-in allowInsecureWs: true permits local test ws:// with credentials
  {
    const [cs, ss] = duplexPair();
    ss.on('data', (chunk) => {
      const keyMatch = chunk.toString('utf8').match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
      if (keyMatch) {
        const accept = createHash('sha1').update(`${keyMatch[1].trim()}${WS_GUID}`).digest('base64');
        ss.write(`HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      }
    });
    const optInClient = new BtcTurkWebSocketClient({
      url: 'ws://127.0.0.1:18080',
      apiKey: 'pk_ws',
      apiSecret: secretB64,
      allowInsecureWs: true,
      socketFactory: () => cs
    });
    await optInClient.connect();
    await optInClient.authenticate();
    optInClient.close();
    ss.destroy();
  }

  // Reject URLs containing embedded user:pass credentials or exceeding 2048 chars
  assert.throws(
    () => new BtcTurkWebSocketClient({ url: 'wss://user:pass@ws.global.btcturk.com' }),
    (err) => err.status === 400 && /embedded credentials/i.test(err.message)
  );
  assert.throws(
    () => new BtcTurkWebSocketClient({ url: `wss://ws.global.btcturk.com/${'a'.repeat(2100)}` }),
    (err) => err.status === 400 && /maximum length/i.test(err.message)
  );

  // IPv6 bracket stripping for socket connection + bracket preservation in Host header + RFC 6066 SNI omission for IP literals
  {
    const [cs, ss] = duplexPair();
    let seenHostHeader = null;
    let seenConnectOpts = null;
    ss.on('data', (chunk) => {
      const reqText = chunk.toString('utf8');
      const hostMatch = reqText.match(/Host:\s*([^\r\n]+)/i);
      if (hostMatch) seenHostHeader = hostMatch[1].trim();
      const keyMatch = reqText.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
      if (keyMatch) {
        const accept = createHash('sha1').update(`${keyMatch[1].trim()}${WS_GUID}`).digest('base64');
        ss.write(`HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      }
    });
    const ipv6Client = new BtcTurkWebSocketClient({
      url: 'wss://[::1]:8443',
      tlsConnect: (opts) => {
        seenConnectOpts = opts;
        cs.authorized = true;
        queueMicrotask(() => cs.emit('secureConnect'));
        return cs;
      }
    });
    await ipv6Client.connect();
    assert.equal(seenConnectOpts.host, '::1');
    assert.equal(seenConnectOpts.port, 8443);
    assert.equal('servername' in seenConnectOpts, false, 'RFC 6066 forbids IP literals in TLS SNI servername');
    assert.equal(seenHostHeader, '[::1]:8443', 'HTTP Host header must preserve IPv6 brackets');
    ipv6Client.close();
    ss.destroy();
  }

  // Synchronous throw during socket creation clears connectTimeoutMs timer immediately without leaking handles
  {
    const syncThrowClient = new BtcTurkWebSocketClient({
      url: 'wss://ws.global.btcturk.com',
      connectTimeoutMs: 60_000,
      socketFactory: () => {
        throw new Error('sync socket factory failure');
      }
    });
    await assert.rejects(
      () => syncThrowClient.connect(),
      (err) => err.status === 503 && /sync socket factory failure/i.test(err.message)
    );
    assert.equal(syncThrowClient.closed, true);
  }
});

test('Security: deduplicates server close reply, rejects connect promptly on pre-101 EOF/close, and isolates throwing listeners', async () => {
  // 1) Server sends 0x8 Close frame -> client sets closed=true BEFORE replying once; calling close() sends NO duplicate frame.
  {
    const { client, serverSocket, clientFrames } = createUpgradedPair();
    await client.connect();

    const closeCode = Buffer.alloc(2);
    closeCode.writeUInt16BE(1000, 0);
    serverSocket.write(encodeServerFrame(0x8, closeCode));
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(client.closed, true);
    client.close(); // Must be a no-op now
    await new Promise((r) => setTimeout(r, 10));

    const closeReplies = clientFrames.filter((f) => f.opcode === 0x8);
    assert.equal(closeReplies.length, 1, 'Client must send at most one close frame');
    serverSocket.destroy();
  }

  // 2) Premature 'end' / 'close' before HTTP 101 upgrade completes rejects immediately instead of hanging until connectTimeoutMs.
  {
    const [clientSocket, serverSocket] = duplexPair();
    serverSocket.on('data', () => {
      serverSocket.end();
    });
    const client = new BtcTurkWebSocketClient({
      url: 'wss://ws.global.btcturk.com',
      connectTimeoutMs: 5000,
      socketFactory: () => clientSocket
    });
    const started = Date.now();
    await assert.rejects(
      () => client.connect(),
      (err) => err.status === 502 && /closed before HTTP 101/i.test(err.message)
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `Expected prompt rejection (<500ms), took ${elapsed}ms`);
    serverSocket.destroy();
  }

  // 3) Throwing onMessage listener cannot crash 'data' or prevent subsequent listeners/frames from executing.
  {
    const { client, serverSocket } = createUpgradedPair();
    const healthyMessages = [];
    client.onMessage(() => {
      throw new Error('listener boom');
    });
    client.onMessage((msg) => {
      healthyMessages.push(msg);
    });
    await client.connect();

    const m1 = encodeServerFrame(0x1, Buffer.from(JSON.stringify([402, { PS: 'BTCUSDT', LA: '85000' }])));
    const m2 = encodeServerFrame(0x1, Buffer.from(JSON.stringify([402, { PS: 'ETHUSDT', LA: '2200' }])));
    serverSocket.write(Buffer.concat([m1, m2]));
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(healthyMessages.length, 2);
    assert.equal(healthyMessages[0].payload.PS, 'BTCUSDT');
    assert.equal(healthyMessages[1].payload.PS, 'ETHUSDT');
    assert.equal(client.lastError?.message, 'listener boom');
    client.close();
    serverSocket.destroy();
  }
});
