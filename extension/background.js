// ─── Syncphony Background Service Worker ───────────────────────────────────
// Owns the WebSocket connection. All tabs talk to this via chrome.runtime messages.

let ws = null;
let role = null;
let serverUrl = null;
let roomCode = null;
let clockOffset = 0;
let peerCount = 0;
let reconnectTimer = null;
let heartbeatInterval = null;
let clockSyncInterval = null;
let pingPongSamples = [];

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
    send({ type: 'join', room: roomCode, role });
    syncClock();
    clearInterval(clockSyncInterval);   // reconnects would otherwise stack these up
    clockSyncInterval = setInterval(syncClock, 30000);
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
const CLOCK_SAMPLES = 8;

function syncClock() {
  pingPongSamples = [];
  for (let i = 0; i < CLOCK_SAMPLES; i++) {
    setTimeout(() => {
      send({ type: 'ping', clientTime: Date.now() });
    }, i * 120);
  }
}

// ─── Message handler ────────────────────────────────────────────────────────
function handleMessage(msg) {
  switch (msg.type) {

    case 'pong': {
      const now    = Date.now();
      const rtt    = now - msg.clientTime;
      const offset = msg.serverTime - (msg.clientTime + rtt / 2);
      pingPongSamples.push({ rtt, offset });

      if (pingPongSamples.length >= CLOCK_SAMPLES) {
        // Keep the LOWEST-RTT sample, not the median offset. That offset formula
        // assumes the trip was symmetric; a packet held up in one direction only
        // (WiFi contention, radio wake-up) skews the estimate by half its excess.
        // Averaging can't undo that — the skew is one-directional, so every sample
        // leans the same way. The least-delayed probe is the least-skewed one.
        const best = pingPongSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
        clockOffset = Math.round(best.offset);
        console.log(`[Syncphony] Clock offset: ${clockOffset}ms (best RTT ${best.rtt}ms of ${pingPongSamples.length} samples)`);
      }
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
        // so it can convert msg.t back into this machine's local clock.
        broadcastToTabs({ type: 'heartbeat', ...msg, clockOffset });
      }
      break;
    }
  }
}

// ─── Admin heartbeat loop ───────────────────────────────────────────────────
function startAdminHeartbeat() {
  clearInterval(heartbeatInterval);
  heartbeatInterval = setInterval(() => {
    broadcastToTabs({ type: 'request_player_state' });
  }, 250);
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

    case 'player_state': {
      if (role === 'admin') {
        send({
          type:  'heartbeat',
          pos:   msg.pos,
          state: msg.state,
          // localT was taken alongside msg.pos in the content script; fall back to
          // now if an older content script is still loaded in the tab.
          t:     (msg.localT || Date.now()) + clockOffset
        });
      }
      break;
    }

    case 'get_status':
      sendResponse({
        connected:   ws && ws.readyState === WebSocket.OPEN,
        role,
        roomCode,
        clockOffset,
        peerCount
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
