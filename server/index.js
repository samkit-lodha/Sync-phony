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

  ws.meta    = { room: null, role: null };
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
      removeFromRoom(ws);

      if (!rooms.has(room)) rooms.set(room, { admin: null, peers: new Set() });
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

      send(ws, { type: 'room_joined', room, role, peerCount: r.peers.size });
      broadcastPeerCount(room);
      console.log(`[*] Room "${room}" — admin: ${!!r.admin}, peers: ${r.peers.size}`);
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

  if (!room.admin && room.peers.size === 0) {
    rooms.delete(roomCode);
    console.log(`[*] Room "${roomCode}" deleted (empty)`);
    return;
  }

  broadcastPeerCount(roomCode);
}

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

wss.on('close', () => clearInterval(keepalive));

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
