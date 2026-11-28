// vtls - VLESS over WebSocket, pure Node.js (no xray required).//
// Listens on $PORT, answers / and /health with "ok", and relays VLESS
// connections that arrive as WebSocket upgrades on $WS_PATH (default /vless).
// The node UUID comes from $UUID (or $VLESS_UUID).
//
// Why no xray: on hosts that run `node server.js` directly (no Docker),
// there is no xray binary to proxy to, so server.js implements the
// VLESS protocol itself: it checks the UUID in the header, then relays
// TCP (and UDP, length-framed) to the requested target.
const http = require('http');
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

function readPort(name, fallback) {
  const value = process.env[name] || fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a valid TCP port`);
  }  return port;
}function parseUuid(str) {
  const m = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i.exec(
    (str || '').trim()
  );
  if (!m) return null;
  return Buffer.from(m.slice(1).join(''), 'hex');
}
const PORT = readPort('PORT', '8080');
const WS_PATH = process.env.WS_PATH || '/vless';
const uuid = parseUuid(process.env.UUID || process.env.VLESS_UUID || '');
if (!uuid) {
  throw new Error('UUID env var is missing or not a valid UUID');}

// Try to parse a VLESS header from buf.
// Returns { status: 'need-more' } | { status: 'invalid' } |
// { status: 'ok', version, command, port, address, headerLen, payload }.
// Header layout: version(1) + uuid(16) + addonLen(1) + addon// + command(1) + port(2) + addrType(1) + address + payload.
function tryParseHeader(buf) {
  if (buf.length < 18) return { status: 'need-more' };
  const version = buf[0];
  const clientUuid = buf.subarray(1, 17);
  if (!crypto.timingSafeEqual(clientUuid, uuid)) return { status: 'invalid' };
  const addonLen = buf[17];
  let off = 18 + addonLen;
  if (buf.length < off + 4) return { status: 'need-more' };
  const command = buf[off];
  off += 1;  const port = buf.readUInt16BE(off);
  off += 2;
  const addrType = buf[off];
  off += 1;
  let address;
  if (addrType === 1) {
    // IPv4
    if (buf.length < off + 4) return { status: 'need-more' };
    address = Array.from(buf.subarray(off, off + 4)).join('.');
    off += 4;
  } else if (addrType === 2) {
    // Domain
    if (buf.length < off + 1) return { status: 'need-more' };
    const len = buf[off];
    off += 1;
    if (buf.length < off + len) return { status: 'need-more' };
    address = buf.subarray(off, off + len).toString('utf8');
    off += len;
  } else if (addrType === 3) {
    // IPv6
    if (buf.length < off + 16) return { status: 'need-more' };
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(off + i).toString(16));
    address = parts.join(':');
    off += 16;
  } else {    return { status: 'invalid' };
  }
  return {    status: 'ok',
    version,
    command,
    port,
    address,
    addrType,    headerLen: off,
    payload: buf.subarray(off),
  };
}
function handleConnection(ws) {
  let state = 'header'; // 'header' | 'tcp' | 'udp'
  let pending = Buffer.alloc(0);
  let tcp = null;
  let udpSocket = null;
  let udpTarget = null;
  let udpBuf = Buffer.alloc(0);
  let closed = false;

  function closeAll() {
    if (closed) return;
    closed = true;    try {
      ws.close();
    } catch (e) {}
    if (tcp) tcp.destroy();
    if (udpSocket) {
      try {
        udpSocket.close();
      } catch (e) {}
    }
  }

  // UDP datagrams inside the WS stream are length-framed:
  // [2-byte big-endian length][datagram] repeated. Send each one to the
  // target and keep any partial frame for the next message.
  function pumpUdp(buf) {
    udpBuf = Buffer.concat([udpBuf, buf]);
    while (udpBuf.length >= 2) {
      const n = udpBuf.readUInt16BE(0);
      if (udpBuf.length < 2 + n) break;
      const pkt = udpBuf.subarray(2, 2 + n);
      udpBuf = udpBuf.subarray(2 + n);
      if (n === 0 || !udpSocket || !udpTarget) continue;
      try {
        udpSocket.send(pkt, udpTarget.port, udpTarget.address);
      } catch (e) {}
    }
  }
  function startTcp(h) {
    tcp = net.connect(h.port, h.address);
    tcp.once('connect', () => {
      ws.send(Buffer.from([h.version, 0]));
      if (h.payload.length > 0) tcp.write(h.payload);
    });
    tcp.on('data', (data) => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    });
    tcp.on('error', closeAll);
    tcp.on('close', closeAll);
  }

  function startUdp(h) {
    udpTarget = { port: h.port, address: h.address };
    udpSocket = dgram.createSocket(h.addrType === 3 ? 'udp6' : 'udp4');
    udpSocket.on('message', (msg) => {
      if (ws.readyState === ws.OPEN) {
        const len = Buffer.alloc(2);
        len.writeUInt16BE(msg.length);
        ws.send(Buffer.concat([len, msg]));
      }
    });
    udpSocket.on('error', closeAll);
    ws.send(Buffer.from([h.version, 0]));
    if (h.payload.length > 0) pumpUdp(h.payload);
  }
  ws.on('message', (data) => {
    if (closed) return;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (state === 'header') {
      pending = Buffer.concat([pending, buf]);
      const h = tryParseHeader(pending);
      if (h.status === 'need-more') return;
      if (h.status === 'invalid') {
        closeAll();
        return;
      }
      pending = Buffer.alloc(0);
      if (h.command === 1) {
        state = 'tcp';
        startTcp(h);
      } else if (h.command === 2) {
        state = 'udp';
        startUdp(h);
      } else {
        closeAll(); // MUX (0x03) is not supported
      }
    } else if (state === 'tcp') {      if (tcp && !tcp.destroyed) tcp.write(buf);    } else if (state === 'udp') {
      pumpUdp(buf);
    }
  });

  ws.on('close', closeAll);
  ws.on('error', closeAll);
}
const server = http.createServer((req, res) => {  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('ok\n');
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found\n');});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try {    pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  } catch (e) {
    socket.destroy();
    return;
  }
  if (pathname !== WS_PATH) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', handleConnection);server.listen(PORT, '0.0.0.0', () => {
  console.log(`listening on ${PORT}, VLESS WS on ${WS_PATH}`);
});
