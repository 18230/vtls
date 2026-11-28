'use strict';
// vtls - VLESS over WebSocket, pure Node.js.
//
// 监听 $PORT：/ 和 /health 返回 ok；$WS_PATH 上的 WebSocket 升级走 VLESS。
// TLS 由前面的 Caddy / Nginx 负责，本进程只处理明文 WebSocket。
//
// 相比旧版的改进：
//   - 双向背压（不会因为一端慢把内存撑爆）
//   - 支持 Xray 风格 early data（路径带 ?ed=2048 时首包随握手发出，省一个 RTT）
//   - TCP_NODELAY、keepalive、连接超时、空闲超时
//   - WebSocket 心跳，清理半死连接
//   - 默认拒绝访问内网 / 本机地址（防止被当跳板打内网）
//   - 优雅退出、简单连接计数日志
//   - DNS 用 c-ares 异步解析 + TTL 缓存，不占 libuv 线程池
//   - 可选安装 bufferutil，WebSocket 掩码运算走 C++

const http = require('http');
const net = require('net');
const dgram = require('dgram');
const dns = require('dns');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// ---------- 配置 ----------
function readInt(name, fallback, min, max) {
  const raw = process.env[name];
  const v = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return v;
}

function parseUuid(str) {
  const m = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i.exec(
    (str || '').trim()
  );
  return m ? Buffer.from(m.slice(1).join(''), 'hex') : null;
}

const PORT = readInt('PORT', 8080, 1, 65535);
const HOST = process.env.HOST || '0.0.0.0';
const WS_PATH = process.env.WS_PATH || '/vless';
const UUID = parseUuid(process.env.UUID || process.env.VLESS_UUID || '');
const CONNECT_TIMEOUT = readInt('CONNECT_TIMEOUT_MS', 10000, 1000, 120000);
const IDLE_TIMEOUT = readInt('IDLE_TIMEOUT_MS', 300000, 10000, 3600000);
const ALLOW_PRIVATE = /^(1|true|yes)$/i.test(process.env.ALLOW_PRIVATE || '');
const LOG_LEVEL = (process.env.LOG_LEVEL || 'info').toLowerCase();

if (!UUID) throw new Error('UUID env var is missing or not a valid UUID');
if (!WS_PATH.startsWith('/')) throw new Error('WS_PATH must start with /');

const HIGH_WATER = 1 << 20; // 1 MiB：WebSocket 发送缓冲超过它就暂停读 TCP
const LOW_WATER = 256 << 10; // 256 KiB：降到它以下再恢复
const MAX_HEADER = 1024; // VLESS 头不可能更长，超出直接断开

const log = {
  debug: (...a) => LOG_LEVEL === 'debug' && console.log(new Date().toISOString(), ...a),
  info: (...a) => LOG_LEVEL !== 'warn' && console.log(new Date().toISOString(), ...a),
  warn: (...a) => console.warn(new Date().toISOString(), ...a),
};

// ---------- 地址过滤 ----------
const blockList = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 4],
  ['240.0.0.0', 4],
].forEach(([a, p]) => blockList.addSubnet(a, p, 'ipv4'));
[
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
].forEach(([a, p]) => blockList.addSubnet(a, p, 'ipv6'));

function isBlocked(ip) {
  if (ALLOW_PRIVATE) return false;
  const fam = net.isIP(ip);
  if (fam === 0) return true;
  // IPv4-mapped IPv6，例如 ::ffff:127.0.0.1
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (m) return blockList.check(m[1], 'ipv4');
  return blockList.check(ip, fam === 4 ? 'ipv4' : 'ipv6');
}

// ---------- DNS：异步解析 + 内存缓存 ----------
// dns.lookup 走 libuv 线程池（默认 4 线程），并发高时会排队；
// dns.promises.Resolver 走 c-ares 异步，不占线程池。再加一层按 TTL 的缓存。
const resolver = new dns.promises.Resolver({ timeout: 3000, tries: 2 });
if (process.env.DNS_SERVERS) resolver.setServers(process.env.DNS_SERVERS.split(',').map((x) => x.trim()));
const DNS_MIN_TTL = 30;
const DNS_MAX_TTL = 600;
const DNS_CACHE_MAX = 5000;
const dnsCache = new Map(); // host -> { ips, expires }
const dnsInflight = new Map(); // host -> Promise，合并同一域名的并发查询

async function resolveHost(host) {
  const hit = dnsCache.get(host);
  if (hit && hit.expires > Date.now()) return hit.ips;
  if (dnsInflight.has(host)) return dnsInflight.get(host);
  const p = (async () => {
    const [v4, v6] = await Promise.allSettled([
      resolver.resolve4(host, { ttl: true }),
      resolver.resolve6(host, { ttl: true }),
    ]);
    let recs = [
      ...(v4.status === 'fulfilled' ? v4.value : []),
      ...(v6.status === 'fulfilled' ? v6.value : []),
    ];
    if (!recs.length) {
      // 兜底：/etc/hosts 等只有 lookup 能查到的情况
      const list = await dns.promises.lookup(host, { all: true });
      recs = list.map((x) => ({ address: x.address, ttl: DNS_MIN_TTL }));
    }
    const ttl = Math.min(DNS_MAX_TTL, Math.max(DNS_MIN_TTL, Math.min(...recs.map((r) => r.ttl || DNS_MIN_TTL))));
    const ips = recs.map((r) => r.address);
    if (dnsCache.size >= DNS_CACHE_MAX) dnsCache.delete(dnsCache.keys().next().value);
    dnsCache.set(host, { ips, expires: Date.now() + ttl * 1000 });
    return ips;
  })().finally(() => dnsInflight.delete(host));
  dnsInflight.set(host, p);
  return p;
}

// 解析目标并做内网检查；返回可连接的 IP（优先 IPv4）
function resolveTarget(address, cb) {
  if (net.isIP(address)) {
    return cb(isBlocked(address) ? new Error(`blocked ${address}`) : null, address);
  }
  resolveHost(address).then(
    (ips) => {
      const ok = ips.filter((ip) => !isBlocked(ip));
      const pick = ok.find((ip) => net.isIPv4(ip)) || ok[0];
      if (!pick) return cb(new Error(`blocked ${address}`));
      cb(null, pick);
    },
    (err) => cb(err)
  );
}

// ---------- VLESS 头解析 ----------
// version(1) uuid(16) addonLen(1) addon cmd(1) port(2) atyp(1) addr payload
function tryParseHeader(buf) {
  if (buf.length < 18) return { status: 'need-more' };
  if (!crypto.timingSafeEqual(buf.subarray(1, 17), UUID)) return { status: 'invalid' };
  let off = 18 + buf[17];
  if (buf.length < off + 4) return { status: 'need-more' };
  const command = buf[off++];
  const port = buf.readUInt16BE(off);
  off += 2;
  const atyp = buf[off++];
  let address;
  if (atyp === 1) {
    if (buf.length < off + 4) return { status: 'need-more' };
    address = Array.from(buf.subarray(off, off + 4)).join('.');
    off += 4;
  } else if (atyp === 2) {
    if (buf.length < off + 1) return { status: 'need-more' };
    const len = buf[off++];
    if (buf.length < off + len) return { status: 'need-more' };
    address = buf.subarray(off, off + len).toString('utf8');
    off += len;
  } else if (atyp === 3) {
    if (buf.length < off + 16) return { status: 'need-more' };
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(off + i).toString(16));
    address = parts.join(':');
    off += 16;
  } else {
    return { status: 'invalid' };
  }
  return { status: 'ok', version: buf[0], command, port, address, atyp, payload: buf.subarray(off) };
}

// ---------- 单个连接 ----------
let active = 0;
let total = 0;

function handleConnection(ws, req, earlyData) {
  active++;
  total++;
  const peer = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  const raw = ws._socket; // 底层 TCP socket，用于 WS->TCP 背压
  let state = 'header';
  let pending = Buffer.alloc(0);
  let tcp = null;
  let udp = null;
  let udpTarget = null;
  let udpBuf = Buffer.alloc(0);
  let tcpPaused = false;
  let closed = false;
  let idleTimer = null;

  function touch() {
    if (idleTimer) idleTimer.refresh();
  }
  idleTimer = setTimeout(() => closeAll('idle'), IDLE_TIMEOUT);

  function closeAll(reason) {
    if (closed) return;
    closed = true;
    active--;
    clearTimeout(idleTimer);
    if (reason) log.debug('close', peer, reason);
    try { ws.terminate(); } catch (e) {}
    if (tcp) tcp.destroy();
    if (udp) { try { udp.close(); } catch (e) {} }
  }

  // TCP/UDP -> WS，带背压
  function sendToWs(data) {
    if (ws.readyState !== ws.OPEN) return;
    touch();
    ws.send(data, { binary: true }, (err) => {
      if (err) return closeAll('ws send error');
      if (tcpPaused && ws.bufferedAmount < LOW_WATER && tcp) {
        tcpPaused = false;
        tcp.resume();
      }
    });
    if (tcp && !tcpPaused && ws.bufferedAmount > HIGH_WATER) {
      tcpPaused = true;
      tcp.pause();
    }
  }

  function startTcp(h) {
    resolveTarget(h.address, (err, ip) => {
      if (closed) return;
      if (err) return closeAll(err.message);
      tcp = net.connect({ host: ip, port: h.port });
      tcp.setNoDelay(true);
      tcp.setKeepAlive(true, 30000);
      tcp.setTimeout(CONNECT_TIMEOUT, () => closeAll('connect timeout'));
      tcp.once('connect', () => {
        tcp.setTimeout(0);
        log.debug('tcp', peer, '->', `${h.address}:${h.port}`);
      });
      // VLESS 响应头：version + addonLen(0)，可以先发，不必等连接成功
      sendToWs(Buffer.from([h.version, 0]));
      if (h.payload.length) tcp.write(h.payload);
      if (pending.length) { tcp.write(pending); pending = Buffer.alloc(0); }
      tcp.on('data', sendToWs);
      tcp.on('drain', () => raw && raw.resume());
      tcp.on('error', (e) => closeAll(`tcp ${e.code || e.message}`));
      tcp.on('close', () => closeAll('tcp closed'));
    });
  }

  // UDP 帧格式：[2 字节长度][数据] 重复
  function pumpUdp(buf) {
    udpBuf = udpBuf.length ? Buffer.concat([udpBuf, buf]) : buf;
    while (udpBuf.length >= 2) {
      const n = udpBuf.readUInt16BE(0);
      if (udpBuf.length < 2 + n) break;
      const pkt = udpBuf.subarray(2, 2 + n);
      udpBuf = udpBuf.subarray(2 + n);
      if (n && udp && udpTarget) udp.send(pkt, udpTarget.port, udpTarget.ip, () => {});
    }
  }

  function startUdp(h) {
    resolveTarget(h.address, (err, ip) => {
      if (closed) return;
      if (err) return closeAll(err.message);
      udpTarget = { ip, port: h.port };
      udp = dgram.createSocket(net.isIPv6(ip) ? 'udp6' : 'udp4');
      udp.on('message', (msg) => {
        const len = Buffer.allocUnsafe(2);
        len.writeUInt16BE(msg.length);
        sendToWs(Buffer.concat([len, msg]));
      });
      udp.on('error', (e) => closeAll(`udp ${e.code || e.message}`));
      sendToWs(Buffer.from([h.version, 0]));
      const first = pending.length ? Buffer.concat([h.payload, pending]) : h.payload;
      pending = Buffer.alloc(0);
      if (first.length) pumpUdp(first);
    });
  }

  function onData(buf) {
    if (closed) return;
    touch();
    if (state === 'header') {
      pending = pending.length ? Buffer.concat([pending, buf]) : buf;
      const h = tryParseHeader(pending);
      if (h.status === 'need-more') {
        if (pending.length > MAX_HEADER) closeAll('header too long');
        return;
      }
      if (h.status === 'invalid') return closeAll('bad header');
      pending = Buffer.alloc(0);
      if (h.command === 1) { state = 'tcp'; startTcp(h); }
      else if (h.command === 2) { state = 'udp'; startUdp(h); }
      else closeAll('unsupported command'); // 0x03 Mux 不支持
      return;
    }
    if (state === 'tcp') {
      if (!tcp) { pending = pending.length ? Buffer.concat([pending, buf]) : buf; return; }
      if (!tcp.destroyed && !tcp.write(buf) && raw) raw.pause();
    } else if (state === 'udp') {
      if (!udp) { pending = pending.length ? Buffer.concat([pending, buf]) : buf; return; }
      pumpUdp(buf);
    }
  }

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data) => onData(Buffer.isBuffer(data) ? data : Buffer.from(data)));
  ws.on('close', () => closeAll('ws closed'));
  ws.on('error', (e) => closeAll(`ws ${e.message}`));
  if (earlyData && earlyData.length) onData(earlyData);
}

// ---------- HTTP / WebSocket 服务 ----------
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('ok\n');
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found\n');
});
server.keepAliveTimeout = 65000;

const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false, // 压缩只会拖慢已加密的流量
  maxPayload: 4 << 20,
  // early data 放在 Sec-WebSocket-Protocol 里，需要原样回显
  handleProtocols: (protocols) => (protocols.size ? protocols.values().next().value : false),
});

function decodeEarlyData(req) {
  const proto = req.headers['sec-websocket-protocol'];
  if (!proto || proto.includes(',')) return null;
  try {
    const buf = Buffer.from(proto.trim(), 'base64url');
    return buf.length >= 18 ? buf : null;
  } catch (e) {
    return null;
  }
}

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://x').pathname;
  } catch (e) {
    return socket.destroy();
  }
  if (pathname !== WS_PATH) return socket.destroy();
  socket.setNoDelay(true);
  wss.handleUpgrade(req, socket, head, (ws) => handleConnection(ws, req, decodeEarlyData(req)));
});

// 心跳：30 秒没回 pong 的连接直接断开
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }
}, 30000);

const stats = setInterval(() => log.info(`active=${active} total=${total}`), 600000);

server.listen(PORT, HOST, () => log.info(`listening on ${HOST}:${PORT}, VLESS WS on ${WS_PATH}`));

function shutdown(sig) {
  log.info(`${sig} received, shutting down`);
  clearInterval(heartbeat);
  clearInterval(stats);
  server.close();
  for (const ws of wss.clients) ws.terminate();
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => log.warn('uncaught', e));
