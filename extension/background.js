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
let myId         = null;   // our own listener label, assigned by the server
let leaveAfterHandover = false;   // "Hand over & leave" asked for

// ─── Waiting for a room that does not exist yet ─────────────────────────────
// Only a host creates a room, so a listener can legitimately arrive first — the
// share link is meant to be handed out in advance, and after a host outage every
// evicted listener tries to come back at once. The join is therefore retried rather
// than failed: without this a client sits socket-connected but in no room, looking
// perfectly healthy, with nothing retrying and no way back.
const JOIN_RETRY_MS    = 3000;
const JOIN_PATIENCE_MS = 60000;   // past this, it is more likely a typo than a wait
let joinRetryTimer = null;
let waitingSince   = 0;

function startWaitingForRoom() {
  if (!waitingSince) waitingSince = Date.now();
  notifyWaiting();
  if (joinRetryTimer) return;
  joinRetryTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      send({ type: 'join', room: roomCode, role, client: 'extension' });
    }
    notifyWaiting();
  }, JOIN_RETRY_MS);
}

function stopWaitingForRoom() {
  clearInterval(joinRetryTimer);
  joinRetryTimer = null;
  waitingSince   = 0;
}

function notifyWaiting() {
  const msg = {
    type: 'waiting_for_room',
    room: roomCode,
    waitedMs: waitingSince ? Date.now() - waitingSince : 0,
    patienceMs: JOIN_PATIENCE_MS,
  };
  sendToPopup(msg);
  broadcastToTabs(msg);
}

// ─── Auto-follow ────────────────────────────────────────────────────────────
// Following the host is the whole point of joining, so a listener's tab is moved
// to whatever the host is playing. Two limits keep that from being hostile:
//
//   It fires on a HOST-DRIVEN CHANGE, never continuously. A listener who wanders
//   off deliberately is shown the warning and left alone rather than being dragged
//   back mid-click, which would be a fight nobody can win.
//
//   It gives up rather than retrying forever. A video that will not load — removed,
//   region-locked, age-gated — would otherwise put the tab in a redirect loop.
// Declared up here rather than beside broadcastToTabs: followRoomVideo uses it,
// and a const referenced above its declaration is a temporal-dead-zone trap for
// whoever calls that function earlier than events currently do.
const WATCH_URL_RE    = /^https:\/\/www\.youtube\.com\/watch/;
// Injection is a fallback for a tab whose script has not started yet. It is tried
// on every failed broadcast, and broadcasts run ten times a second — so during the
// second or so a page takes to load it would fire again and again.
const INJECT_COOLDOWN = 3000;
const injectedAt      = new Map();
const FOLLOW_COOLDOWN = 4000;
const FOLLOW_MAX      = 2;
// Give up after this many pull-backs in this window. Someone who keeps leaving
// means it; continuing to drag them back is a fight we should lose gracefully.
const PULLBACK_MAX    = 3;
const PULLBACK_WINDOW = 120000;

// Session state, deliberately NOT persisted. Unchecking it is a decision about
// right now — "let me go and look at something" — and storing it would turn one
// moment's convenience into a permanent setting that silently stops a listener
// following weeks later, with nothing on screen to explain why.
let autoFollow        = true;
let lastFollowedId    = null;
let followAttempts    = 0;
let lastFollowAt      = 0;
let pullBackTimes     = [];

// A listener has sat on the wrong video for the countdown without cancelling, so
// bring them back — unless they have done this enough times that they clearly mean
// it, in which case stop and say so rather than pulling forever.
let lastPullbackAt = 0;

function pullBackNow() {
  if (role !== 'peer' || !autoFollow) return;
  const now = Date.now();
  // Several requests for one departure are a symptom, not an instruction: they
  // should not each count against the give-up limit.
  if (now - lastPullbackAt < 3000) return;
  lastPullbackAt = now;
  pullBackTimes = pullBackTimes.filter(t => now - t < PULLBACK_WINDOW);

  if (pullBackTimes.length >= PULLBACK_MAX) {
    console.log('[Syncphony] Too many pull-backs — leaving the listener where they are');
    setAutoFollow(false, 'gave-up');
    return;
  }

  pullBackTimes.push(now);
  console.log(`[Syncphony] Pull-back ${pullBackTimes.length} of ${PULLBACK_MAX} ` +
              `(within ${PULLBACK_WINDOW / 1000}s)`);
  followAttempts = 0;
  lastFollowAt   = 0;
  followRoomVideo();
}

function setAutoFollow(value, reason) {
  autoFollow = value !== false;
  const msg = { type: 'follow_mode', autoFollow, reason: reason || null };
  broadcastToTabs(msg);
  sendToPopup(msg);
  if (autoFollow) {
    pullBackTimes  = [];
    lastPullbackAt = 0;
    followAttempts = 0;
    lastFollowAt   = 0;
    followRoomVideo();   // re-checking is itself a request to be taken back
  }
}

// ─── Presence ───────────────────────────────────────────────────────────────
// A listener who navigates to YouTube's home page, or off YouTube entirely, takes
// the content script with them — so the thing that reports readiness simply stops
// existing, and the host is left looking at whatever it last said. The worker
// outlives any page, so it reports on their behalf. It speaks only when there is no
// watch tab: while one exists, the content script owns reporting and two reporters
// would fight over the same slot.
const PRESENCE_MS = 2000;
// A content script reports at least every ~2s while it is alive. If we have heard
// from one more recently than this, it owns the slot and we say nothing.
const CONTENT_QUIET_MS = 4000;
let presenceTimer = null;
let lastContentReportAt = 0;

function startPresenceWatch() {
  clearInterval(presenceTimer);
  presenceTimer = setInterval(() => {
    if (role !== 'peer' || !ws || ws.readyState !== WebSocket.OPEN) return;
    // Arbitrate on who has actually spoken, not on what the tab list looks like.
    // The tab query races with navigation and with multiple windows, so using it
    // alone had both reporters writing to the same slot on the server — the host
    // saw the state flip between whatever the page said and 'no-tab'.
    if (Date.now() - lastContentReportAt < CONTENT_QUIET_MS) return;

    chrome.tabs.query({ url: 'https://www.youtube.com/watch*' }, (tabs) => {
      if (chrome.runtime.lastError) return;
      if (tabs && tabs.length) return;   // a page is there and may yet report
      send({ type: 'drift', ms: null, state: 'no-tab', ready: false });
    });
  }, PRESENCE_MS);
}

function stopPresenceWatch() {
  clearInterval(presenceTimer);
  presenceTimer = null;
  lastContentReportAt = 0;
}

function videoIdOf(url) {
  try { return new URL(url).searchParams.get('v'); } catch { return null; }
}

function followRoomVideo() {
  if (role !== 'peer' || !autoFollow) return;
  if (!roomVideo || !roomVideo.videoId) return;
  if (Date.now() - lastFollowAt < FOLLOW_COOLDOWN) return;

  const wanted = roomVideo.videoId;
  // Any YouTube tab, not only watch pages: a listener sitting on the home page with
  // the miniplayer running is still in the session, and should be navigated rather
  // than have a second tab opened alongside the one they are using.
  chrome.tabs.query({ url: 'https://www.youtube.com/*' }, (tabs) => {
    if (chrome.runtime.lastError) return;
    if (tabs.some(t => videoIdOf(t.url) === wanted)) { followAttempts = 0; return; }
    if (followAttempts >= FOLLOW_MAX) return;

    followAttempts++;
    lastFollowAt = Date.now();
    const url = `https://www.youtube.com/watch?v=${wanted}`;
    // The tab we are about to move is, for a moment, still on the wrong video and
    // would start its own "returning in 5…" countdown. Tell it not to bother.
    broadcastToTabs({ type: 'follow_starting', videoId: wanted });

    // Move one tab, not every YouTube tab the listener happens to have open.
    // Prefer one already on a watch page — that is the one in the session.
    const target = tabs.find(t => t.active && WATCH_URL_RE.test(t.url || ''))
                || tabs.find(t => WATCH_URL_RE.test(t.url || ''))
                || tabs.find(t => t.active)
                || tabs[0];
    if (target) chrome.tabs.update(target.id, { url });
    else chrome.tabs.create({ url, active: false });
    console.log('[Syncphony] Following host to', wanted,
                `(navigation try ${followAttempts} of ${FOLLOW_MAX})`);
  });
}
let reconnectTimer = null;
let heartbeatInterval = null;
let clockSyncInterval = null;

// ─── Session persistence ────────────────────────────────────────────────────
// An MV3 service worker is terminated whenever Chrome decides it is idle, taking
// every module-level variable and every pending setTimeout with it. Once the server
// goes away the socket closes, the worker goes quiet, Chrome kills it — and the
// reconnect that was supposed to happen in two seconds never runs, in a worker that
// no longer exists. The session is therefore written down, and a revived worker
// picks it back up. Waking is not a problem in practice: both roles have a content
// script messaging the worker every second or faster.
function saveSession() {
  chrome.storage.local.set({ session: { serverUrl, roomCode, role, active: !!role } });
}

function clearSession() {
  chrome.storage.local.set({ session: { active: false } });
}

chrome.storage.local.get(['session'], (d) => {
  const sess = d && d.session;
  if (!sess || !sess.active || !sess.serverUrl || !sess.roomCode || !sess.role) return;
  if (ws) return;                       // already connected in this worker's lifetime
  console.log('[Syncphony] Reviving session from storage:', sess.roomCode, sess.role);
  connect(sess.serverUrl, sess.roomCode, sess.role);
});

// ─── Connect ────────────────────────────────────────────────────────────────
function connect(url, code, r) {
  // Chrome MV3 service workers cannot resolve 'localhost' — use 127.0.0.1
  url = url.replace('ws://localhost', 'ws://127.0.0.1')
           .replace('wss://localhost', 'wss://127.0.0.1');

  serverUrl = url;
  roomCode  = code;
  role      = r;

  // Joining is itself a reason to check we are on the room's video, so forget what
  // was followed previously. Without this, a worker that had already followed video
  // X would skip the follow on joining a room playing X — the "has it changed?" test
  // was comparing against a decision made in an entirely different session.
  lastFollowedId = null;
  followAttempts = 0;
  lastFollowAt   = 0;
  pullBackTimes  = [];
  lastPullbackAt = 0;
  autoFollow     = true;   // every session starts following; see the note above

  saveSession();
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
    notifyStatus('connected');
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
    notifyStatus('disconnected');
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
    clearInterval(clockSyncInterval);
    clockSyncInterval = null;
    reconnectTimer = setTimeout(() => connect(serverUrl, roomCode, role), 2000);
  };
}

function disconnect() {
  clearSession();
  stopWaitingForRoom();
  lastFollowedId = null;
  stopPresenceWatch();
  lastRoomSync = null;
  roomVideo    = null;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  clearInterval(heartbeatInterval);
  heartbeatInterval = null;
  clearInterval(clockSyncInterval);
  clockSyncInterval = null;
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  role = null;
  notifyStatus('disconnected');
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
      myId = msg.id || myId;
      stopWaitingForRoom();
      peerCount = msg.peerCount;
      const roomMsg = { type: 'room_joined', room: roomCode, peerCount: msg.peerCount, role };
      broadcastToTabs(roomMsg);
      sendToPopup(roomMsg);           // ← also tell the popup directly
      if (role === 'admin') startAdminHeartbeat();
      else startPresenceWatch();
      break;
    }

    // Room-wide sync report — admin only. Everything the host needs to know about
    // whether the room is actually with it.
    case 'room_sync': {
      lastRoomSync = msg;
      sendToPopup(msg);
      broadcastToTabs(msg);   // the host's own page shows it too; that is where they are looking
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
      lastFollowedId = null;
      stopPresenceWatch();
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
      // A new video from the host is the event worth acting on. Reset the attempt
      // count with it, so giving up on one video never blocks following the next.
      if (roomVideo.videoId !== lastFollowedId) {
        lastFollowedId = roomVideo.videoId;
        followAttempts = 0;
        lastFollowAt   = 0;
        followRoomVideo();
      }
      break;
    }

    // ─── Handing over the host role ─────────────────────────────────────────
    // The swap is about to happen; tabs hold position instead of pausing.
    case 'host_changing':
      broadcastToTabs({ type: 'host_changing' });
      break;

    case 'host_changed': {
      const becameHost = msg.hostId === myId;
      const wasHost    = msg.previousHostId === myId;
      role = becameHost ? 'admin' : 'peer';
      console.log('[Syncphony] Host is now', msg.hostId, becameHost ? '(us)' : '');

      if (becameHost) {
        startAdminHeartbeat();
        stopPresenceWatch();
      } else {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
        if (wasHost) startPresenceWatch();
      }
      saveSession();   // the role is part of what a revived worker must restore

      const notice = { type: 'role_changed', role, hostId: msg.hostId,
                       previousHostId: msg.previousHostId, becameHost, wasHost };
      broadcastToTabs(notice);
      sendToPopup(notice);

      // "Hand over & leave" is finished only once the swap has actually landed.
      if (wasHost && leaveAfterHandover) {
        leaveAfterHandover = false;
        setTimeout(disconnect, 300);
      }
      break;
    }

    case 'host_offer':
    case 'host_offer_cancelled':
    case 'host_offer_expired':
    case 'host_offer_declined':
      broadcastToTabs(msg);
      sendToPopup(msg);
      break;

    case 'error': {
      // The room is not there yet. Wait for it rather than failing — see the note
      // beside startWaitingForRoom.
      if (msg.code === 'no_such_room') {
        startWaitingForRoom();
        break;
      }
      // A host whose room was claimed while they were away should come back as a
      // listener rather than sit there failing to connect.
      if (msg.code === 'admin_taken' && role === 'admin') {
        console.log('[Syncphony] Someone else is hosting — rejoining as a listener');
        role = 'peer';
        saveSession();
        send({ type: 'join', room: roomCode, role, client: 'extension' });
        startPresenceWatch();
        sendToPopup({ type: 'demoted_on_join', message: msg.message });
        broadcastToTabs({ type: 'role_changed', role, becameHost: false, wasHost: true });
      } else {
        sendToPopup(msg);
      }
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
      lastContentReportAt = Date.now();   // a page is alive and owns the slot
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
          t:     (msg.localT || Date.now()) + clockOffsetNow(),
          hidden: msg.hidden === true
        });
      }
      break;
    }

    // Listener-side opt-out: this moves someone's browser on a remote signal, so it
    // has to be declinable.
    case 'set_auto_follow': {
      setAutoFollow(msg.value, msg.reason);
      sendResponse({ ok: true, autoFollow });
      break;
    }

    // A content script's countdown ran out without being cancelled.
    case 'pullback_due': {
      pullBackNow();
      break;
    }

    // A listener asking to be taken to the host's video now, cooldown and all.
    case 'follow_now': {
      followAttempts = 0;
      lastFollowAt   = 0;
      followRoomVideo();
      sendResponse({ ok: true });
      break;
    }

    // Host ending the session for everyone. The server answers with room_closed,
    // which tears this end down through the same path as any other close; the
    // timeout is only there so a lost socket cannot leave the popup stuck.
    // From the popup: offer the role to one listener.
    case 'nominate': {
      leaveAfterHandover = msg.alsoLeave === true;
      send({ type: 'nominate', targetId: msg.targetId });
      sendResponse({ ok: true });
      break;
    }

    case 'nominate_cancel': {
      leaveAfterHandover = false;
      send({ type: 'nominate_cancel' });
      sendResponse({ ok: true });
      break;
    }

    // From the badge or popup: the nominee answering.
    case 'nominate_response': {
      send({ type: 'nominate_response', accept: msg.accept === true });
      sendResponse({ ok: true });
      break;
    }

    // From the popup: taking over a room whose host is absent.
    case 'claim': {
      send({ type: 'claim' });
      sendResponse({ ok: true });
      break;
    }

    case 'close_room': {
      if (role === 'admin') {
        send({ type: 'close_room' });
        setTimeout(() => { if (ws && ws.readyState === WebSocket.OPEN) disconnect(); }, 1500);
      }
      sendResponse({ ok: true });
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
        myId,
        waitingForRoom: waitingSince ? { room: roomCode, waitedMs: Date.now() - waitingSince,
                                         patienceMs: JOIN_PATIENCE_MS } : null,
        roomVideo,
        autoFollow,
        roomSync:         lastRoomSync
      });
      break;
  }
  // Every case that answers does so synchronously, so the channel can close with
  // the handler. Returning true promised an asynchronous reply that never came for
  // the fire-and-forget messages — player_state, drift_report, video_changed — and
  // Chrome logged "message channel closed before a response was received" for each,
  // ten times a second.
  return false;
});

// ─── Helpers ─────────────────────────────────────────────────────────────────
function broadcastToTabs(msg) {
  // Deliberately every YouTube tab, not only /watch* ones. A session survives
  // navigating to the home page — the content script is still there and, in the
  // miniplayer, still playing — but the tab stops matching /watch*, so scoping the
  // query that way silently cut off a live listener. It kept playing while receiving
  // nothing, and its own watchdog concluded the HOST had stopped.
  chrome.tabs.query({ url: 'https://www.youtube.com/*' }, async (tabs) => {
    for (const tab of tabs) {
      try {
        // Try sending directly first
        await chrome.tabs.sendMessage(tab.id, msg);
      } catch {
        // No content script listening. Only inject where the manifest says it
        // belongs: a home page that never had one is not part of the session, and
        // injecting there would attach us to whatever preview happens to be playing.
        if (!WATCH_URL_RE.test(tab.url || '')) continue;
        if (Date.now() - (injectedAt.get(tab.id) || 0) < INJECT_COOLDOWN) continue;
        injectedAt.set(tab.id, Date.now());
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

// Both audiences, always. The popup used to be told about joins and drift but never
// about the connection dropping, so an open popup went on showing a green dot and a
// live session after the server had gone away.
function notifyStatus(status) {
  const msg = { type: 'connection_status', status, role };
  broadcastToTabs(msg);
  sendToPopup(msg);
}

function sendToPopup(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {
    // popup not open — that's fine, ignore
  });
}
