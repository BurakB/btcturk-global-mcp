import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { duplexPair } from 'node:stream';
import test from 'node:test';
import { BtcTurkWebSocketClient, captureWebSocketSnapshot } from '../server/ws-client.mjs';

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
