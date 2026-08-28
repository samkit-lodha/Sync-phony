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
const REPORT_STALE_MS = Number(process.env.REPORT_STALE_MS ?? 6000);   // older than this describes nothing current
let nextClientId = 1;

// ─── Room lifetime ────────────────────────────────────────────────────────────
// A room exists to serve its host, so it ends when the host does. But not the
// instant the socket drops: an MV3 service worker can be terminated by Chrome, and
// a WiFi blip disconnects for a couple of seconds — clients reconnect on their own
// within ~2s. Ending the room on every such flicker would eject a whole audience
// mid-performance and make everyone rejoin by hand, which is worse than the stale
// state it fixes. Hold the room briefly, tell the listeners the host is missing,
// and only close if the host really does not come back. Set to 0 for immediate.
const ADMIN_GRACE_MS = Number(process.env.ADMIN_GRACE_MS ?? 10000);

// YouTube ids are 11 characters of an unreserved alphabet. Validated rather than
// trusted: this string is echoed to every listener and used to build a URL.
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

// ─── HTTP server ──────────────────────────────────────────────────────────────
const http = createServer((req, res) => {

  // Health check
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok', rooms: rooms.size, uptime: process.uptime(),
      adminGraceMs: ADMIN_GRACE_MS, reportStaleMs: REPORT_STALE_MS,
    }));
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

      if (!rooms.has(room)) rooms.set(room, { admin: null, peers: new Set(), closeTimer: null, video: null, lastSyncJson: null });
      const r = rooms.get(room);

      if (role === 'admin') {
        if (r.admin && r.admin !== ws && r.admin.readyState === 1) {
          send(ws, { type: 'error', message: 'Room already has an admin' });
          return;
        }
        r.admin = ws;
        // The host came back inside the grace window — call off the close and tell
        // the listeners, who have been sitting paused waiting to hear either way.
        if (r.closeTimer) {
          clearTimeout(r.closeTimer);
          r.closeTimer = null;
          console.log(`[*] Admin returned to "${room}" — close cancelled`);
          broadcastToPeers(r, { type: 'host_status', present: true });
        }
      } else {
        r.peers.add(ws);
      }

      ws.meta.room = room;
      ws.meta.role = role;

      send(ws, { type: 'room_joined', room, role, peerCount: r.peers.size, id: ws.meta.id });
      // A listener joining mid-session needs to know what is playing straight away,
      // not whenever the host next happens to change video.
      if (role !== 'admin' && r.video) send(ws, { type: 'room_video', ...r.video });
      broadcastPeerCount(room);
      r.lastSyncJson = null;   // a new admin gets the roster in full
      console.log(`[*] Room "${room}" — admin: ${!!r.admin}, peers: ${r.peers.size}`);
      break;
    }

    // The host saying what the room is playing. Until this existed the protocol
    // described where in a video everyone was but never which video, so a listener
    // on a different one synced happily to the host's position — right timeline,
    // wrong piece, and nothing anywhere said so.
    case 'video': {
      if (ws.meta.role !== 'admin' || !ws.meta.room) return;
      const room = rooms.get(ws.meta.room);
      if (!room) return;

      const videoId = typeof msg.videoId === 'string' && VIDEO_ID_RE.test(msg.videoId)
        ? msg.videoId : null;
      if (!videoId) return;

      const title = typeof msg.title === 'string' ? msg.title.slice(0, 200) : null;
      if (room.video && room.video.videoId === videoId && room.video.title === title) return;

      room.video = { videoId, title };
      broadcastToPeers(room, { type: 'room_video', videoId, title });
      console.log(`[*] Room "${ws.meta.room}" video: ${videoId}${title ? ' — ' + title : ''}`);
      break;
    }

    // The host ending the session outright, as opposed to merely disconnecting.
    // Leaving is provisional — the room is held in case they come straight back;
    // this is not. Everyone is evicted and the room ceases to exist, so joining the
    // same code afterwards builds a genuinely new room rather than rejoining a
    // half-remembered one with someone else's video still set on it.
    case 'close_room': {
      if (ws.meta.role !== 'admin' || !ws.meta.room) return;
      const room = rooms.get(ws.meta.room);
      if (!room || room.admin !== ws) return;   // only the room's own host
      closeRoom(ws.meta.room, 'closed by host');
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
        // Reported by the client rather than inferred here: only it knows whether
        // its player is actually loaded, on the right video, and — on a phone —
        // unlocked for audio. The server counts; it does not judge.
        ready: msg.ready === true,
        at:    Date.now(),
      };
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
    if (room.admin !== ws) return;   // a stale socket losing a slot it no longer holds
    room.admin = null;

    // Pause everyone immediately — that part should not wait for the grace window.
    broadcastToPeers(room, { type: 'heartbeat', pos: 0, state: 'paused', t: Date.now() });
    // ...and say why, so listeners can show "waiting for host" instead of going on
    // looking healthily connected to a room that no longer has one.
    broadcastToPeers(room, { type: 'host_status', present: false, graceMs: ADMIN_GRACE_MS });

    if (ADMIN_GRACE_MS > 0) {
      console.log(`[!] Admin left room "${roomCode}" — closing in ${ADMIN_GRACE_MS}ms unless they return`);
      clearTimeout(room.closeTimer);
      room.closeTimer = setTimeout(() => closeRoom(roomCode, 'host disconnected'), ADMIN_GRACE_MS);
    } else {
      closeRoom(roomCode, 'host disconnected');
      return;
    }
  } else {
    room.peers.delete(ws);
  }

  if (!room.admin && room.peers.size === 0) {
    clearTimeout(room.closeTimer);   // nothing left to close, and the timer would
    rooms.delete(roomCode);          // otherwise hold this room object alive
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
      ready:  d ? d.ready === true : false,
      stale:  d ? (now - d.at) > REPORT_STALE_MS : true,
    });
  });

  // Readiness and sync tolerance are different questions. A listener can be ready
  // to start without playing yet, which is exactly the state the host is waiting on
  // before a piece begins, and it must not be confused with being out of sync.
  const present  = listeners.filter(l => !l.stale);
  const readyN   = present.filter(l => l.ready).length;
  const blocked  = present.filter(l => !l.ready)
                          .reduce((acc, l) => { acc[l.state] = (acc[l.state] || 0) + 1; return acc; }, {});

  const live  = listeners.filter(l => !l.stale && l.state === 'playing' && l.ms !== null);
  const worst = live.length
    ? live.reduce((m, l) => (Math.abs(l.ms) > Math.abs(m) ? l.ms : m), 0)
    : null;

  const payload = {
    type:      'room_sync',
    listeners,
    total:     listeners.length,
    live:      live.length,
    inSpec:    live.filter(l => Math.abs(l.ms) <= SYNC_TARGET_MS).length,
    worst,
    targetMs:  SYNC_TARGET_MS,
    present:   present.length,
    ready:     readyN,
    allReady:  present.length > 0 && readyN === present.length,
    blocked,
  };

  // Compare rather than track a dirty flag. A listener going SILENT is the state
  // change that matters most here, and silence sets no flag — which is exactly why
  // a listener who closed the tab sat on the host's roster as "playing" forever.
  // Staleness was computed correctly, in a function nothing called any more.
  const json = JSON.stringify(payload);
  if (json === room.lastSyncJson) return;
  room.lastSyncJson = json;
  room.admin.send(json);
}

// One timer for every room rather than one per listener report: N listeners each
// reporting would otherwise fan out into N sends to the admin.
const reportFlush = setInterval(() => {
  rooms.forEach((room, code) => {
    if (!room.admin || room.admin.readyState !== 1) return;
    sendRoomSync(code);
  });
}, REPORT_FLUSH_MS);

function broadcastToPeers(room, obj) {
  const raw = JSON.stringify(obj);
  room.peers.forEach(peer => { if (peer.readyState === 1) peer.send(raw); });
}

// End a room and evict everyone in it. Listeners are told explicitly rather than
// just being disconnected: every client reconnects automatically after a drop and
// rejoins with the room code it remembers, so closing their sockets would have them
// reappear seconds later and recreate the very room this is trying to remove.
// room_closed is the signal to stop and forget the session, not to retry.
function closeRoom(roomCode, reason) {
  const room = rooms.get(roomCode);
  if (!room) return;

  clearTimeout(room.closeTimer);
  room.closeTimer = null;

  const notice = { type: 'room_closed', room: roomCode, reason };
  broadcastToPeers(room, notice);
  if (room.admin && room.admin.readyState === 1) send(room.admin, notice);

  // Clear membership so a socket that stays open is genuinely in no room, rather
  // than holding a reference to one that has been deleted.
  room.peers.forEach(peer => { peer.meta.room = null; peer.meta.role = null; peer.meta.drift = null; });
  if (room.admin) { room.admin.meta.room = null; room.admin.meta.role = null; }

  room.peers.clear();
  room.admin = null;
  rooms.delete(roomCode);
  console.log(`[*] Room "${roomCode}" closed (${reason})`);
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
