// ─── Syncphony Background Service Worker ───────────────────────────────────
// Owns the WebSocket connection. All tabs talk to this via chrome.runtime messages.

let ws = null;
let role = null;
let serverUrl = null;
let roomCode = null;
let peerCount = 0;
let lastRoomSync = null;   // most recent room-wide report, for a popup opened later
let hostPresent  = true;   // false while the host is missing but the room still stands
let roomVideo    = null;   // { videoId, title } the room is playing, per the host
let reconnectTimer = null;
let heartbeatInterval = null;
let clockSyncInterval = null;

// ─── Connect ────────────────────────────────────────────────────────────────
function connect(url, code, r) {
  // Chrome MV3 service workers cannot resolve 'localhost' — use 127.0.0.1
  url = url.replace('ws://localhost', 'ws://127.0.0.1')
           .replace('wss://localhost', 'wss://127.0.0.1');

  serverUrl = url;
  roomCode  = code;
  role      = r;

  console.log('[Syncphony] Connecting to', url);
  if (ws) { ws.onclose = null; ws.close(); }
  ws = new WebSocket(url);

  ws.onopen = () => {
    console.log('[Syncphony] WS connected');
    clearTimeout(reconnectTimer);
    send({ type: 'join', room: roomCode, role, client: 'extension' });
    hostPresent = true;
    // Drop the sample window but keep the applied offset: we can still serve a
    // usable estimate while the new one is acquired, and it slews in rather than
    // stepping. A genuinely different server trips the step threshold anyway.
    clockSamples = [];
    clockCommits = 0;
    // The minimum RTT — the whole basis of the estimate — only falls as samples
    // accumulate, so a single round is the worst floor the session will ever have.
    // Fill the window in the first seconds rather than over the first minute.
    CLOCK_ACQUIRE.forEach(d => setTimeout(syncClock, d));
    clearInterval(clockSyncInterval);   // reconnects would otherwise stack these up
    clockSyncInterval = setInterval(syncClock, CLOCK_SYNC_INTERVAL);
    broadcastToTabs({ type: 'connection_status', status: 'connected', role });
  };

  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleMessage(msg);
  };

  ws.onerror = (e) => {
    console.warn('[Syncphony] WS error - is the server running at', url, '?');
  };

  ws.onclose = (e) => {
    console.log('[Syncphony] WS closed (code:', e.code, ') reconnecting in 2s');
    broadcastToTabs({ type: 'connection_status', status: 'disconnected' });
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
    clearInterval(clockSyncInterval);
    clockSyncInterval = null;
    reconnectTimer = setTimeout(() => connect(serverUrl, roomCode, role), 2000);
  };
}

function disconnect() {
  lastRoomSync = null;
  roomVideo    = null;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  clearInterval(heartbeatInterval);
  heartbeatInterval = null;
  clearInterval(clockSyncInterval);
  clockSyncInterval = null;
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  role = null;
  broadcastToTabs({ type: 'connection_status', status: 'disconnected' });
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

// ─── Clock sync (NTP-style ping/pong) ───────────────────────────────────────
// The whole sync budget is spent here first. Every drift reading a listener takes
// is measured against this offset, so an error of X ms in the estimate is an error
// of X ms in the audio that no amount of drift correction can ever see, let alone
// remove — the listener converges confidently onto the wrong position. To hold a
// 30ms bound end to end, the estimate has to be good to a few ms.
const CLOCK_SAMPLES       = 16;      // probes per round
const CLOCK_SPACING       = 80;      // ms between probes
// Retained ACROSS rounds, not per round. The estimate is only as good as the
// least-delayed probe it ever saw, and that minimum keeps falling as the sample
// grows — three rounds of history is a far better floor than one round's worth.
const CLOCK_WINDOW        = 96;      // samples retained across rounds
const CLOCK_MAX_AGE       = 120000;  // discard samples older than this
const CLOCK_SETTLE        = 400;     // wait after the last probe before committing
const CLOCK_KEEP_FACTOR   = 1.5;     // accept samples with rtt <= bestRtt * this
const CLOCK_SYNC_INTERVAL = 15000;   // ms between rounds
const OFFSET_STEP_MAX     = 250;     // above this the clock really moved — jump
const OFFSET_SLEW_RATE    = 50;      // ms of correction applied per second
const OFFSET_DEADBAND     = 3;       // floor under the "is this change real?" test
const CLOCK_ACQUIRE       = [0, 2500, 5000];   // extra rounds on connect

let clockSamples  = [];
let clockReady    = false;
let clockCommits  = 0;
let clockRtt      = 0;      // best RTT backing the current estimate
let offsetTarget  = 0;      // where the estimate says we should be
let slewFrom      = 0;      // where we were when the slew started
let slewStart     = 0;
let slewDuration  = 0;      // 0 = not slewing, offsetTarget applies directly

function syncClock() {
  for (let i = 0; i < CLOCK_SAMPLES; i++) {
    setTimeout(() => {
      send({ type: 'ping', clientTime: Date.now() });
    }, i * CLOCK_SPACING);
  }
  setTimeout(commitClock, CLOCK_SAMPLES * CLOCK_SPACING + CLOCK_SETTLE);
}

// Rounds are committed as a whole. Applying per pong would chase an estimate that
// is still moving — mid-round the sample set is small and its minimum RTT is still
// falling — and because a change is eased in over time, each new pong would restart
// a slew that never completes.
function commitClock() {
  const est = estimateOffset();
  if (!est) return;
  const how = applyOffset(est.offset, est.uncertainty);
  clockRtt  = est.rtt;
  clockCommits++;
  if (how !== 'hold') {
    console.log(`[Syncphony] Clock offset ${est.offset}ms ±${est.uncertainty}ms (${how}, best RTT ${est.rtt}ms, ${est.n}/${clockSamples.length} samples)`);
  }
}

// Applied offset, interpolated if a correction is still easing in. Callers must
// read this at the moment they use it, never cache it.
function clockOffsetNow() {
  if (!slewDuration) return offsetTarget;
  const k = Math.min(1, (Date.now() - slewStart) / slewDuration);
  if (k >= 1) { slewDuration = 0; return offsetTarget; }
  return Math.round(slewFrom + (offsetTarget - slewFrom) * k);
}

function recordSample(rtt, offset) {
  clockSamples.push({ rtt, offset, at: Date.now() });
  const cutoff = Date.now() - CLOCK_MAX_AGE;
  clockSamples = clockSamples.filter(s => s.at >= cutoff);
  if (clockSamples.length > CLOCK_WINDOW) {
    clockSamples = clockSamples.slice(-CLOCK_WINDOW);
  }
}

// The offset formula assumes a symmetric round trip. It never is: WiFi contention
// and radio wake-up delay a packet in one direction only, and half that excess
// lands in the estimate. The skew is one-directional, so averaging every sample
// inherits it rather than cancelling it — which is why a median over all samples
// was wrong. Gate on RTT first, then average what survives: the gate removes the
// biased samples, and the average removes the jitter that a single lowest-RTT
// pick would otherwise carry at full variance.
function estimateOffset() {
  if (!clockSamples.length) return null;
  const bestRtt = clockSamples.reduce((m, s) => (s.rtt < m ? s.rtt : m), Infinity);
  const kept    = clockSamples.filter(s => s.rtt <= bestRtt * CLOCK_KEEP_FACTOR);
  const mean    = kept.reduce((sum, s) => sum + s.offset, 0) / kept.length;
  return {
    offset: Math.round(mean),
    rtt:    bestRtt,
    // Nothing can distinguish a symmetric trip from a skewed one, so half the best
    // RTT is the honest bound on how wrong this estimate could be.
    uncertainty: Math.round(bestRtt / 2),
    n: kept.length,
  };
}

// A new estimate must not be slammed into place. `expectedPos` is computed from the
// offset, so stepping it moves the target under the control loop and provokes a
// correction that answers a measurement change, not real drift. Ease it in instead,
// slowly enough to stay under the ear, and reserve the jump for a real clock change.
function applyOffset(next, uncertainty = 0) {
  const current = clockOffsetNow();
  const delta   = next - current;

  if (!clockReady || Math.abs(delta) > OFFSET_STEP_MAX) {
    offsetTarget = next;
    slewFrom     = next;
    slewDuration = 0;
    clockReady   = true;
    return 'step';
  }
    // A change no bigger than the estimate's own uncertainty is not evidence of
    // anything. Applying it injects measurement noise into playback as real motion:
    // the listener is pulled off a position it was holding correctly, and the drift
    // loop then spends seconds trimming a move that nothing in the room made.
  if (Math.abs(delta) <= Math.max(OFFSET_DEADBAND, uncertainty)) return 'hold';

  slewFrom     = current;
  offsetTarget = next;
  slewStart    = Date.now();
  slewDuration = Math.min(8000, Math.max(400, Math.abs(delta) / OFFSET_SLEW_RATE * 1000));
  return 'slew';
}

// ─── Message handler ────────────────────────────────────────────────────────
function handleMessage(msg) {
  switch (msg.type) {

    case 'pong': {
      const now    = Date.now();
      const rtt    = now - msg.clientTime;
      const offset = msg.serverTime - (msg.clientTime + rtt / 2);
      recordSample(rtt, offset);
      break;
    }

    case 'room_joined': {
      console.log('[Syncphony] Room joined, peers:', msg.peerCount);
      peerCount = msg.peerCount;
      const roomMsg = { type: 'room_joined', room: roomCode, peerCount: msg.peerCount, role };
      broadcastToTabs(roomMsg);
      sendToPopup(roomMsg);           // ← also tell the popup directly
      if (role === 'admin') startAdminHeartbeat();
      break;
    }

    // Room-wide sync report — admin only. Everything the host needs to know about
    // whether the room is actually with it.
    case 'room_sync': {
      lastRoomSync = msg;
      sendToPopup(msg);
      break;
    }

    // The room is gone. This has to be handled explicitly rather than left to the
    // socket closing: onclose reconnects after 2s and rejoins with the room code we
    // still remember, which would recreate the very room the server just removed.
    // disconnect() detaches that handler, so this stops for good.
    case 'room_closed': {
      console.log('[Syncphony] Room closed by server:', msg.reason);
      const notice = { type: 'room_closed', room: msg.room, reason: msg.reason };
      disconnect();
      roomCode    = null;    // nothing to rejoin; the popup re-supplies it on Connect
      hostPresent = true;
      roomVideo   = null;
      broadcastToTabs(notice);
      sendToPopup(notice);
      break;
    }

    // What the room is playing. Sent to a listener on join and whenever the host
    // navigates, so a late joiner is told immediately rather than after a change.
    case 'room_video': {
      roomVideo = { videoId: msg.videoId, title: msg.title || null };
      broadcastToTabs({ type: 'room_video', ...roomVideo });
      sendToPopup({ type: 'room_video', ...roomVideo });
      break;
    }

    // The host's socket dropped but the room is being held open for them.
    case 'host_status': {
      hostPresent = msg.present !== false;
      const notice = { type: 'host_status', present: hostPresent, graceMs: msg.graceMs };
      broadcastToTabs(notice);
      sendToPopup(notice);
      break;
    }

    case 'peer_count': {
      peerCount = msg.count;
      broadcastToTabs({ type: 'peer_count', count: msg.count });
      sendToPopup({ type: 'peer_count', count: msg.count }); // ← real time in popup
      break;
    }

    case 'heartbeat': {
      if (role === 'peer') {
        // msg.t is stamped in SERVER time by the admin. The content script has no
        // WebSocket of its own, so it can't know our clock offset — ship it along
        // so it can convert msg.t back into this machine's local clock. Send the
        // uncertainty too: the control loop must not chase a target that is
        // less certain than the tolerance it is trying to hold.
        broadcastToTabs({
          type: 'heartbeat', ...msg,
          clockOffset:      clockOffsetNow(),
          clockUncertainty: clockReady ? Math.round(clockRtt / 2) : null,
          // The content script holds playback until this is true — starting against
          // an unsettled estimate lands accurately on a target that is simply wrong.
          clockConfident:   clockCommits >= 2,
        });
      }
      break;
    }
  }
}

// ─── Admin heartbeat loop ───────────────────────────────────────────────────
// Sets the floor on how fast any listener can notice it has drifted: nothing can be
// detected sooner than the next heartbeat. Kept in step with HEARTBEAT_MS in
// content.js. On a LAN the cost is negligible — ~80 bytes, 10x/sec, per listener.
const HEARTBEAT_MS = 100;

function startAdminHeartbeat() {
  clearInterval(heartbeatInterval);
  heartbeatInterval = setInterval(() => {
    broadcastToTabs({ type: 'request_player_state' });
  }, HEARTBEAT_MS);
}

// ─── Runtime message bridge ──────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.type) {

    case 'connect':
      connect(msg.serverUrl, msg.roomCode, msg.role);
      sendResponse({ ok: true });
      break;

    case 'disconnect':
      disconnect();
      sendResponse({ ok: true });
      break;

    // From the host's tab: the video it is on. Also cached, so a popup opened later
    // and a tab injected later both learn it without waiting for the next change.
    case 'video_changed': {
      if (role === 'admin') {
        roomVideo = { videoId: msg.videoId, title: msg.title || null };
        send({ type: 'video', videoId: msg.videoId, title: msg.title });
        sendToPopup({ type: 'room_video', ...roomVideo });
      }
      break;
    }

    // From the content script: this tab's measured drift, on its way to the host.
    case 'drift_report': {
      if (role === 'peer') {
        send({ type: 'drift', ms: msg.ms, state: msg.state, ready: msg.ready });
      }
      break;
    }

    case 'player_state': {
      if (role === 'admin') {
        send({
          type:  'heartbeat',
          pos:   msg.pos,
          state: msg.state,
          // localT was taken alongside msg.pos in the content script; fall back to
          // now if an older content script is still loaded in the tab.
          t:     (msg.localT || Date.now()) + clockOffsetNow()
        });
      }
      break;
    }

    case 'get_status':
      sendResponse({
        connected:   ws && ws.readyState === WebSocket.OPEN,
        role,
        roomCode,
        clockOffset:      clockOffsetNow(),
        clockUncertainty: clockReady ? Math.round(clockRtt / 2) : null,
        clockReady,
        clockConfident:   clockCommits >= 2,
        peerCount,
        hostPresent,
        roomVideo,
        roomSync:         lastRoomSync
      });
      break;
  }
  return true;
});

// ─── Helpers ─────────────────────────────────────────────────────────────────
function broadcastToTabs(msg) {
  chrome.tabs.query({ url: 'https://www.youtube.com/watch*' }, async (tabs) => {
    for (const tab of tabs) {
      try {
        // Try sending directly first
        await chrome.tabs.sendMessage(tab.id, msg);
      } catch {
        // Content script not present — inject it then retry
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['content.js']
          });
          // Small delay to let the script initialise
          await new Promise(r => setTimeout(r, 200));
          await chrome.tabs.sendMessage(tab.id, msg);
        } catch (err) {
          console.warn('[Syncphony] Could not inject into tab', tab.id, err.message);
        }
      }
    }
  });
}

function sendToPopup(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {
    // popup not open — that's fine, ignore
  });
}
