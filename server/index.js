// ─── Syncphony Signaling Server ──────────────────────────────────────────────
// Run with: node index.js
// Peers connect via ws://<your-local-ip>:3000
// Mobile listeners open: http://<your-local-ip>:3000

const { WebSocketServer } = require('ws');
const { createServer }    = require('http');
const fs                  = require('fs');
const path                = require('path');

const PORT = process.env.PORT || 3000;

const rooms = new Map();

// ─── Room sync reporting ──────────────────────────────────────────────────────
// Listeners each know their own drift, but until they say so nobody knows the
// room's — and the room's is the number a performer actually needs before starting.
// Peers report upstream; the server aggregates and tells the admin only.
const SYNC_TARGET_MS = 30;      // the bound the whole system is built around
const REPORT_FLUSH_MS = 1000;   // aggregate and send at most this often, per room
const REPORT_STALE_MS = 6000;   // a report older than this describes nothing current
let nextClientId = 1;

// ─── HTTP server ──────────────────────────────────────────────────────────────
const http = createServer((req, res) => {

  // Health check
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', rooms: rooms.size, uptime: process.uptime() }));
    return;
  }

  // Serve mobile web app at / or /mobile
  if (req.url === '/' || req.url === '/mobile' || req.url === '/mobile/') {
    const mobilePath = path.join(__dirname, '../mobile/index.html');
    if (fs.existsSync(mobilePath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(mobilePath));
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Mobile app not found. Make sure mobile/index.html exists.');
    }
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Syncphony server running');
});

// ─── WebSocket server ─────────────────────────────────────────────────────────
const wss = new WebSocketServer({ server: http });

wss.on('connection', (ws, req) => {
  const ip = req.socket.remoteAddress;
  console.log(`[+] Client connected from ${ip}`);

  ws.meta    = { room: null, role: null, id: 'L' + nextClientId++, client: null, drift: null };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    handleMessage(ws, msg);
  });

  ws.on('close', () => {
    console.log(`[-] Disconnected (room: ${ws.meta.room}, role: ${ws.meta.role})`);
    removeFromRoom(ws);
  });

  ws.on('error', (err) => {
    console.error('[!] WS error:', err.message);
  });
});

// ─── Message handler ──────────────────────────────────────────────────────────
function handleMessage(ws, msg) {
  switch (msg.type) {

    case 'ping':
      send(ws, { type: 'pong', clientTime: msg.clientTime, serverTime: Date.now() });
      break;

    case 'join': {
      const { room, role } = msg;
      if (!room || !role) return;
      if (typeof msg.client === 'string') ws.meta.client = msg.client.slice(0, 16);
      removeFromRoom(ws);

      if (!rooms.has(room)) rooms.set(room, { admin: null, peers: new Set(), dirty: false });
      const r = rooms.get(room);

      if (role === 'admin') {
        if (r.admin && r.admin !== ws && r.admin.readyState === 1) {
          send(ws, { type: 'error', message: 'Room already has an admin' });
          return;
        }
        r.admin = ws;
      } else {
        r.peers.add(ws);
      }

      ws.meta.room = room;
      ws.meta.role = role;

      send(ws, { type: 'room_joined', room, role, peerCount: r.peers.size, id: ws.meta.id });
      broadcastPeerCount(room);
      r.dirty = true;
      console.log(`[*] Room "${room}" — admin: ${!!r.admin}, peers: ${r.peers.size}`);
      break;
    }

    // A listener telling us how far off it is. Cheap: one message every ~2s per
    // listener, and it never goes anywhere except to that room's admin.
    case 'drift': {
      if (ws.meta.role !== 'peer' || !ws.meta.room) return;
      const room = rooms.get(ws.meta.room);
      if (!room) return;
      const ms = Number(msg.ms);
      ws.meta.drift = {
        // Clamp rather than trust: a wrong client should skew one row, not the
        // whole room's verdict.
        ms:    Number.isFinite(ms) ? Math.max(-600000, Math.min(600000, Math.round(ms))) : null,
        state: typeof msg.state === 'string' ? msg.state.slice(0, 16) : 'unknown',
        at:    Date.now(),
      };
      room.dirty = true;
      break;
    }

    case 'heartbeat': {
      if (ws.meta.role !== 'admin') return;
      const room = rooms.get(ws.meta.room);
      if (!room) return;
      const relayMsg = JSON.stringify({ type: 'heartbeat', pos: msg.pos, state: msg.state, t: msg.t });
      room.peers.forEach(peer => { if (peer.readyState === 1) peer.send(relayMsg); });
      break;
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function removeFromRoom(ws) {
  const roomCode = ws.meta.room;
  if (!roomCode || !rooms.has(roomCode)) return;
  const room = rooms.get(roomCode);

  if (ws.meta.role === 'admin') {
    room.admin = null;
    // Notify all peers to pause
    const pause = JSON.stringify({ type: 'heartbeat', pos: 0, state: 'paused', t: Date.now() });
    room.peers.forEach(peer => { if (peer.readyState === 1) peer.send(pause); });
    console.log(`[!] Admin left room "${roomCode}" — peers paused`);
  } else {
    room.peers.delete(ws);
  }
  room.dirty = true;

  if (!room.admin && room.peers.size === 0) {
    rooms.delete(roomCode);
    console.log(`[*] Room "${roomCode}" deleted (empty)`);
    return;
  }

  broadcastPeerCount(roomCode);
}

// Only listeners that are actually playing and reporting freshly count toward the
// verdict. A paused listener, one still settling its clock, or one whose reports
// have gone stale is not "out of spec" — it is not yet in the race, and folding it
// into the worst-case reading would make the indicator cry wolf.
function sendRoomSync(roomCode) {
  const room = rooms.get(roomCode);
  if (!room || !room.admin || room.admin.readyState !== 1) return;

  const now       = Date.now();
  const listeners = [];
  room.peers.forEach(peer => {
    const d = peer.meta.drift;
    listeners.push({
      id:     peer.meta.id,
      client: peer.meta.client,
      ms:     d ? d.ms : null,
      state:  d ? d.state : 'joining',
      stale:  d ? (now - d.at) > REPORT_STALE_MS : true,
    });
  });

  const live  = listeners.filter(l => !l.stale && l.state === 'playing' && l.ms !== null);
  const worst = live.length
    ? live.reduce((m, l) => (Math.abs(l.ms) > Math.abs(m) ? l.ms : m), 0)
    : null;

  send(room.admin, {
    type:      'room_sync',
    listeners,
    total:     listeners.length,
    live:      live.length,
    inSpec:    live.filter(l => Math.abs(l.ms) <= SYNC_TARGET_MS).length,
    worst,
    targetMs:  SYNC_TARGET_MS,
  });
}

// One timer for every room rather than one per listener report: N listeners each
// reporting would otherwise fan out into N sends to the admin.
const reportFlush = setInterval(() => {
  rooms.forEach((room, code) => {
    if (!room.dirty) return;
    room.dirty = false;
    sendRoomSync(code);
  });
}, REPORT_FLUSH_MS);

function broadcastPeerCount(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  const msg = JSON.stringify({ type: 'peer_count', count: room.peers.size });
  if (room.admin && room.admin.readyState === 1) room.admin.send(msg);
  room.peers.forEach(peer => { if (peer.readyState === 1) peer.send(msg); });
}

// ─── Keepalive ────────────────────────────────────────────────────────────────
const keepalive = setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 15000);

wss.on('close', () => { clearInterval(keepalive); clearInterval(reportFlush); });

// ─── Start ────────────────────────────────────────────────────────────────────
http.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════╗');
  console.log('  ║       Syncphony Server  v1.0         ║');
  console.log(`  ║   Listening on port ${PORT}             ║`);
  console.log('  ╚══════════════════════════════════════╝');
  console.log('');
  printLocalIP();
});

function printLocalIP() {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`  WebSocket : ws://${net.address}:${PORT}`);
        console.log(`  Mobile app: http://${net.address}:${PORT}`);
        console.log('');
      }
    }
  }
}
