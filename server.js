'use strict';

// ─────────────────────────────────────────────────────────────────────────────
//  y-webrtc compatible signaling server
//
//  Tiny WebSocket fan-out: clients subscribe to topics (room names), publish
//  JSON blobs to topics, and the server rebroadcasts each publish to every
//  *other* subscriber. The server does NOT inspect message contents.
//
//  Pairs with:
//    • coturn-hetzner       https://github.com/baditaflorin/coturn-hetzner
//    • turn-token-server    https://github.com/baditaflorin/turn-token-server
//    • anon-conf-poll       https://github.com/baditaflorin/anon-conf-poll
//
//  Endpoints (HTTP):
//    GET /health     → 200 { status, uptime, connections, topics }
//    GET /metrics    → 200 text/plain Prometheus exposition
//    GET /           → 200 text/plain banner
//
//  WebSocket protocol (y-webrtc):
//    { type: "subscribe",   topics: [string, ...] }
//    { type: "unsubscribe", topics: [string, ...] }
//    { type: "publish",     topic:  string, data: any }
//    { type: "ping" }      → server replies { type: "pong" }
// ─────────────────────────────────────────────────────────────────────────────

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT      = parseInt(process.env.PORT      ?? '4444', 10);
const HOST      = process.env.HOST              ?? '0.0.0.0';
const LOG_LEVEL = (process.env.LOG_LEVEL        ?? 'info').toLowerCase(); // debug|info|warn|error

const startTime = Date.now();
const topics    = new Map();    // topic → Set<ws>

// ── Metrics (Prometheus-compatible counters + gauges) ───────────────────────
const metrics = {
  connectionsTotal: 0,
  disconnectionsTotal: 0,
  messagesReceivedTotal: { subscribe: 0, unsubscribe: 0, publish: 0, ping: 0, other: 0 },
  messagesForwardedTotal: 0,          // count of (publish × delivered-subscribers)
  bytesReceivedTotal: 0,
  bytesForwardedTotal: 0,
  errorsTotal: { parse: 0, websocket: 0 },
  liveConnections: 0,
};

// ── Logging (structured JSON, one line per event) ────────────────────────────
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const levelThreshold = LEVELS[LOG_LEVEL] ?? LEVELS.info;
function log(level, msg, extra = {}) {
  if ((LEVELS[level] ?? 0) < levelThreshold) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra });
  if (level === 'error') console.error(line); else console.log(line);
}

// ── HTTP server (health + metrics + banner) ──────────────────────────────────
const server = http.createServer((req, res) => {
  const url = req.url ?? '/';

  if (url === '/health' || url === '/healthz') {
    const body = {
      status: 'ok',
      uptime_seconds: Math.round((Date.now() - startTime) / 1000),
      live_connections: metrics.liveConnections,
      topics: topics.size,
      version: process.env.npm_package_version ?? 'unknown',
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }

  if (url === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(renderPrometheus());
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`y-webrtc signaling
Health:  GET /health
Metrics: GET /metrics
WebSocket protocol: subscribe / unsubscribe / publish / ping
Source: https://github.com/baditaflorin/signaling-server
`);
});

function renderPrometheus() {
  const m = metrics;
  const lines = [
    '# HELP signaling_connections_total Total WebSocket connections accepted',
    '# TYPE signaling_connections_total counter',
    `signaling_connections_total ${m.connectionsTotal}`,
    '# HELP signaling_disconnections_total Total WebSocket disconnections',
    '# TYPE signaling_disconnections_total counter',
    `signaling_disconnections_total ${m.disconnectionsTotal}`,
    '# HELP signaling_live_connections Currently open WebSocket connections',
    '# TYPE signaling_live_connections gauge',
    `signaling_live_connections ${m.liveConnections}`,
    '# HELP signaling_topics Currently active topics (rooms with >=1 subscriber)',
    '# TYPE signaling_topics gauge',
    `signaling_topics ${topics.size}`,
    '# HELP signaling_messages_received_total Messages received from clients by type',
    '# TYPE signaling_messages_received_total counter',
    `signaling_messages_received_total{type="subscribe"}   ${m.messagesReceivedTotal.subscribe}`,
    `signaling_messages_received_total{type="unsubscribe"} ${m.messagesReceivedTotal.unsubscribe}`,
    `signaling_messages_received_total{type="publish"}     ${m.messagesReceivedTotal.publish}`,
    `signaling_messages_received_total{type="ping"}        ${m.messagesReceivedTotal.ping}`,
    `signaling_messages_received_total{type="other"}       ${m.messagesReceivedTotal.other}`,
    '# HELP signaling_messages_forwarded_total Publish messages relayed to subscribers (1 per recipient)',
    '# TYPE signaling_messages_forwarded_total counter',
    `signaling_messages_forwarded_total ${m.messagesForwardedTotal}`,
    '# HELP signaling_bytes_received_total Bytes received from clients',
    '# TYPE signaling_bytes_received_total counter',
    `signaling_bytes_received_total ${m.bytesReceivedTotal}`,
    '# HELP signaling_bytes_forwarded_total Bytes forwarded to subscribers',
    '# TYPE signaling_bytes_forwarded_total counter',
    `signaling_bytes_forwarded_total ${m.bytesForwardedTotal}`,
    '# HELP signaling_errors_total Errors encountered',
    '# TYPE signaling_errors_total counter',
    `signaling_errors_total{kind="parse"}     ${m.errorsTotal.parse}`,
    `signaling_errors_total{kind="websocket"} ${m.errorsTotal.websocket}`,
    '# HELP signaling_uptime_seconds Seconds since server start',
    '# TYPE signaling_uptime_seconds counter',
    `signaling_uptime_seconds ${Math.round((Date.now() - startTime) / 1000)}`,
    '',
  ];
  return lines.join('\n');
}

// ── WebSocket server ─────────────────────────────────────────────────────────
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 * 1024 });

wss.on('connection', (ws, req) => {
  const ip = (req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '?').toString();
  const ua = (req.headers['user-agent'] ?? '').toString().slice(0, 60);

  metrics.connectionsTotal++;
  metrics.liveConnections++;
  log('info', 'connect', { ip, ua, live: metrics.liveConnections });

  const subs = new Set();
  let isAlive = true;
  ws.on('pong', () => { isAlive = true; });

  ws.on('message', (raw) => {
    metrics.bytesReceivedTotal += raw.length ?? 0;

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      metrics.errorsTotal.parse++;
      return;
    }

    const t = typeof msg?.type === 'string' ? msg.type : 'other';

    if (t === 'subscribe') {
      metrics.messagesReceivedTotal.subscribe++;
      const list = Array.isArray(msg.topics) ? msg.topics : [];
      for (const topic of list) {
        if (typeof topic !== 'string') continue;
        let set = topics.get(topic);
        if (!set) { set = new Set(); topics.set(topic, set); }
        set.add(ws);
        subs.add(topic);
      }
      log('debug', 'subscribe', { ip, topics: list, subCount: list.map(x => topics.get(x)?.size ?? 0) });
      return;
    }

    if (t === 'unsubscribe') {
      metrics.messagesReceivedTotal.unsubscribe++;
      const list = Array.isArray(msg.topics) ? msg.topics : [];
      for (const topic of list) {
        const set = topics.get(topic);
        if (set) { set.delete(ws); if (set.size === 0) topics.delete(topic); }
        subs.delete(topic);
      }
      log('debug', 'unsubscribe', { ip, topics: list });
      return;
    }

    if (t === 'publish') {
      metrics.messagesReceivedTotal.publish++;
      const topic = msg.topic;
      if (typeof topic !== 'string') return;
      const set = topics.get(topic);
      if (!set) return;

      // CRITICAL — the Node.js `ws` library sends Buffers as BINARY frames,
      // but lib0/websocket in the browser only JSON.parses TEXT frames and
      // silently drops binary ones. Always convert to a string first.
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      const byteLen = Buffer.byteLength(text, 'utf8');

      let delivered = 0;
      for (const peer of set) {
        if (peer !== ws && peer.readyState === 1) {
          try {
            peer.send(text);
            delivered++;
            metrics.bytesForwardedTotal += byteLen;
          } catch (err) {
            metrics.errorsTotal.websocket++;
            log('warn', 'forward-error', { err: err.message });
          }
        }
      }
      metrics.messagesForwardedTotal += delivered;
      log('debug', 'publish', { topic, dataType: msg.data?.type ?? '?', subs: set.size, delivered });
      return;
    }

    if (t === 'ping') {
      metrics.messagesReceivedTotal.ping++;
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch {}
      return;
    }

    metrics.messagesReceivedTotal.other++;
  });

  ws.on('close', (code, reason) => {
    metrics.disconnectionsTotal++;
    metrics.liveConnections--;
    for (const topic of subs) {
      const set = topics.get(topic);
      if (set) { set.delete(ws); if (set.size === 0) topics.delete(topic); }
    }
    log('info', 'disconnect', { ip, code, reason: reason?.toString() || '(none)', live: metrics.liveConnections });
  });

  ws.on('error', (err) => {
    metrics.errorsTotal.websocket++;
    log('warn', 'ws-error', { ip, err: err.message });
  });
});

// ── Keepalive pings: drop sockets that stop responding to pong ──────────────
const PING_INTERVAL_MS = 30_000;
const keepalive = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws._isAlive === false) { try { ws.terminate(); } catch {} continue; }
    ws._isAlive = false;
    try { ws.ping(); } catch {}
  }
}, PING_INTERVAL_MS);
wss.on('connection', (ws) => { ws._isAlive = true; ws.on('pong', () => { ws._isAlive = true; }); });

// ── Graceful shutdown ────────────────────────────────────────────────────────
function shutdown(signal) {
  log('info', 'shutdown', { signal });
  clearInterval(keepalive);
  for (const ws of wss.clients) { try { ws.close(1001, 'server shutdown'); } catch {} }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  log('info', 'listen', { host: HOST, port: PORT, log_level: LOG_LEVEL });
});
