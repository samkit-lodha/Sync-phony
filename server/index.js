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
// Long enough for a human to notice the host has gone, read the offer, and decide.
// Ten seconds was sized for "did the host's WiFi blink?"; now that someone can take
// the room over in this window, it has to be long enough to actually be used.
const ADMIN_GRACE_MS = Number(process.env.ADMIN_GRACE_MS ?? 30000);

// YouTube ids are 11 characters of an unreserved alphabet. Validated rather than
// trusted: this string is echoed to every listener and used to build a URL.
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

// ─── Handing over the host role ───────────────────────────────────────────────
const OFFER_TIMEOUT_MS = 15000;

// The host defines what the room plays, so promoting the wrong listener does not
// merely fail — it redefines the room's video to whatever that person is watching
// and drags everyone there. Enforced here rather than only in the UI: a client
// asking to be promoted is not evidence that it should be.
function canHost(peer) {
  if (!peer || peer.readyState !== 1) return false;
  if (peer.meta.client === 'mobile') return false;   // no player-state path at all
  const d = peer.meta.drift;
  if (!d || d.ready !== true) return false;
  return (Date.now() - d.at) <= REPORT_STALE_MS;
}

function clearOffer(room) {
  if (!room || !room.offer) return;
  clearTimeout(room.offer.timer);
  room.offer = null;
}

// Swap the admin slot in one step, with no moment in between where the room has no
// host. The new host is already in sync — it was a listener a line ago — so its
// position IS the room's position, and playback need not break at all.
function promote(roomCode, incoming) {
  const room = rooms.get(roomCode);
  if (!room) return false;
  const outgoing = room.admin;

  // Warned first, so listeners hold position rather than letting their watchdogs
  // fire during the changeover.
  broadcastToPeers(room, { type: 'host_changing' });
  if (outgoing && outgoing.readyState === 1) send(outgoing, { type: 'host_changing' });

  room.peers.delete(incoming);
  incoming.meta.role  = 'admin';
  incoming.meta.drift = null;      // it is no longer a listener with a drift figure
  room.admin = incoming;

  if (outgoing && outgoing.readyState === 1) {
    outgoing.meta.role = 'peer';
    room.peers.add(outgoing);
  }

  // There is a host again, so any pending close is off.
  clearTimeout(room.closeTimer);
  room.closeTimer = null;
  clearOffer(room);

  const notice = {
    type: 'host_changed',
    hostId: incoming.meta.id,
    previousHostId: outgoing ? outgoing.meta.id : null,
  };
  send(incoming, notice);
  broadcastToPeers(room, notice);
  broadcastToPeers(room, { type: 'host_status', present: true });

  room.lastSyncJson = null;   // the roster changed shape; send it in full
  console.log(`[*] Room "${roomCode}" host is now ${incoming.meta.id}` +
              (outgoing ? ` (was ${outgoing.meta.id})` : ' (claimed — no host was present)'));
  return true;
}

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

      // Only a host creates a room. A listener joining one that does not exist has
      // almost always mistyped the code, and letting them conjure an empty room
      // means they sit there apparently connected, waiting for a host who is in a
      // different room entirely, with nothing to tell them so.
      if (role !== 'admin' && !rooms.has(room)) {
        send(ws, { type: 'error', code: 'no_such_room',
                   message: `No room called "${room}". Check the code with the host.` });
        return;
      }
      if (!rooms.has(room)) rooms.set(room, { admin: null, peers: new Set(), closeTimer: null, video: null, lastSyncJson: null, offer: null });
      const r = rooms.get(room);

      if (role === 'admin') {
        if (r.admin && r.admin !== ws && r.admin.readyState === 1) {
          // Coded, because the caller can do something sensible about it: a host
          // whose connection dropped and whose room was claimed while they were
          // away should come back as a listener rather than sit there failing.
          send(ws, { type: 'error', code: 'admin_taken', message: 'Someone else is hosting this room.' });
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

    // The host offering the role to one named listener.
    case 'nominate': {
      if (ws.meta.role !== 'admin' || !ws.meta.room) return;
      const room = rooms.get(ws.meta.room);
      if (!room || room.admin !== ws) return;

      const target = [...room.peers].find(p => p.meta.id === msg.targetId);
      if (!target)        return send(ws, { type: 'error', code: 'no_such_listener', message: 'That listener is no longer in the room.' });
      if (!canHost(target)) return send(ws, { type: 'error', code: 'cannot_host', message: 'That listener cannot host yet.' });

      clearOffer(room);
      room.offer = {
        target,
        from: ws,
        timer: setTimeout(() => {
          if (!room.offer || room.offer.target !== target) return;
          if (ws.readyState === 1)     send(ws, { type: 'host_offer_expired', targetId: target.meta.id });
          if (target.readyState === 1) send(target, { type: 'host_offer_cancelled' });
          clearOffer(room);
        }, OFFER_TIMEOUT_MS),
      };
      send(target, { type: 'host_offer', fromId: ws.meta.id, expiresIn: OFFER_TIMEOUT_MS });
      break;
    }

    case 'nominate_cancel': {
      const room = rooms.get(ws.meta.room);
      if (!room || !room.offer || room.offer.from !== ws) return;
      if (room.offer.target.readyState === 1) send(room.offer.target, { type: 'host_offer_cancelled' });
      clearOffer(room);
      break;
    }

    case 'nominate_response': {
      const room = rooms.get(ws.meta.room);
      if (!room || !room.offer || room.offer.target !== ws) return;
      const from = room.offer.from;
      clearOffer(room);
      if (msg.accept !== true) {
        if (from.readyState === 1) send(from, { type: 'host_offer_declined', targetId: ws.meta.id });
        break;
      }
      if (!canHost(ws)) {
        if (from.readyState === 1) send(from, { type: 'error', code: 'cannot_host', message: 'That listener cannot host any more.' });
        break;
      }
      promote(ws.meta.room, ws);
      break;
    }

    // A listener taking over while the host is absent. Deliberate, not automatic:
    // the room should be picked up by whoever is actually at their laptop, not by
    // whichever socket the server happened to pick.
    case 'claim': {
      if (ws.meta.role !== 'peer' || !ws.meta.room) return;
      const room = rooms.get(ws.meta.room);
      if (!room) return;
      if (room.admin && room.admin.readyState === 1) {
        return send(ws, { type: 'error', code: 'host_present', message: 'The room already has a host.' });
      }
      if (!canHost(ws)) {
        return send(ws, { type: 'error', code: 'cannot_host', message: 'You cannot host yet.' });
      }
      promote(ws.meta.room, ws);   // single-threaded: a second claim now sees a host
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
      const relayMsg = JSON.stringify({ type: 'heartbeat', pos: msg.pos, state: msg.state, t: msg.t,
                                        hidden: msg.hidden === true });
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

    // Say the host has gone, and let listeners pause where they are.
    //
    // This used to send a synthetic heartbeat of {pos: 0, state: 'paused'}, which
    // every listener dutifully seeked to — throwing away the room's position. That
    // was survivable when the room simply died afterwards. Now that a listener can
    // take the room over, it meant every handover restarted the piece from the
    // beginning. The server does not track position and has no business inventing
    // one; host_status says what happened, and the clients pause in place.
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
  if (room.offer && (room.offer.target === ws || room.offer.from === ws)) {
    const other = room.offer.target === ws ? room.offer.from : room.offer.target;
    if (other && other.readyState === 1) send(other, { type: 'host_offer_cancelled' });
    clearOffer(room);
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
      canHost: canHost(peer),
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

  clearOffer(room);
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
