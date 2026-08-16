// ─── Syncphony — Fake Host ───────────────────────────────────────────────────
// Joins a room as the admin and emits heartbeats for an imaginary video, so you
// can exercise the whole sync path from one machine — no second laptop, no
// touching your system clock.
//
//   node simulate-host.js                          # room "violin-session"
//   node simulate-host.js --room gig --skew 500    # pretend our clock is 500ms fast
//   node simulate-host.js --auto                   # unattended play/pause/seek cycle
//
// Flags:
//   --room  <code>   room to host            (default: violin-session)
//   --url   <ws://>  server                  (default: ws://127.0.0.1:3000)
//   --skew  <ms>     deliberate clock error injected into our timestamps
//   --pos   <secs>   starting position       (default: 0)
//   --auto           run a scripted cycle instead of waiting for keypresses
//
// Interactive keys (when run in a terminal):
//   space  play / pause      s  seek +30s      b  simulate 2s of buffering
//   r      seek back 10s     q  quit
//
// NOTE: the room's real admin slot is single-occupancy — the server rejects a
// second admin. Disconnect your extension Host before starting this, or use a
// different room code.

const WebSocket = require('ws');

// ─── Args ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const has = name => argv.includes(`--${name}`);

const ROOM = flag('room', 'violin-session');
const URL  = flag('url',  'ws://127.0.0.1:3000');
const SKEW = Number(flag('skew', 0));
const AUTO = has('auto');

const c = { reset:'\x1b[0m', bold:'\x1b[1m', green:'\x1b[32m', red:'\x1b[31m',
            yellow:'\x1b[33m', cyan:'\x1b[36m', gray:'\x1b[90m', orange:'\x1b[38;5;214m' };

// ─── Simulated player ────────────────────────────────────────────────────────
let position   = Number(flag('pos', 0));   // seconds into the "video"
let state      = 'paused';
let lastTick   = Date.now();

let clockOffset  = 0;
let pingSamples  = [];
const CLOCK_SAMPLES = 8;

const ws = new WebSocket(URL);

ws.on('open', () => {
  console.log(`\n${c.bold}${c.orange}  Syncphony — Fake Host${c.reset}`);
  console.log(`  ${c.gray}server: ${URL}   room: ${ROOM}${c.reset}`);
  if (SKEW) console.log(`  ${c.yellow}injecting ${SKEW > 0 ? '+' : ''}${SKEW}ms of clock skew${c.reset}`);
  ws.send(JSON.stringify({ type: 'join', room: ROOM, role: 'admin' }));
  syncClock();
  setInterval(syncClock, 30000);
});

ws.on('message', raw => {
  let msg; try { msg = JSON.parse(raw); } catch { return; }

  if (msg.type === 'pong') {
    const rtt    = Date.now() - msg.clientTime;
    const offset = msg.serverTime - (msg.clientTime + rtt / 2);
    pingSamples.push({ rtt, offset });
    if (pingSamples.length >= CLOCK_SAMPLES) {
      // Same lowest-RTT selection the real clients use.
      const best = pingSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
      clockOffset = Math.round(best.offset);
      console.log(`  ${c.gray}clock offset ${clockOffset}ms (best RTT ${best.rtt}ms)${c.reset}`);
    }
  }

  if (msg.type === 'room_joined') {
    console.log(`  ${c.green}hosting${c.reset} — ${msg.peerCount} listener(s) connected`);
    banner();
    if (AUTO) runAutoScript();
  }

  if (msg.type === 'peer_count') {
    console.log(`  ${c.cyan}listeners: ${msg.count}${c.reset}`);
  }

  if (msg.type === 'error') {
    console.log(`  ${c.red}server: ${msg.message}${c.reset}`);
    console.log(`  ${c.gray}(a real Host is already in this room — disconnect it, or pass --room <other>)${c.reset}\n`);
    process.exit(1);
  }
});

ws.on('error', e => {
  console.error(`\n  ${c.red}cannot reach ${URL} — is the server running?${c.reset}`);
  console.error(`  ${c.gray}${e.message}${c.reset}\n`);
  process.exit(1);
});

ws.on('close', () => { console.log(`\n  ${c.gray}disconnected${c.reset}\n`); process.exit(0); });

function syncClock() {
  pingSamples = [];
  for (let i = 0; i < CLOCK_SAMPLES; i++) {
    setTimeout(() => sendJSON({ type: 'ping', clientTime: Date.now() }), i * 120);
  }
}

function sendJSON(obj) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

// ─── Heartbeat loop — same 250ms cadence as the real extension host ──────────
setInterval(() => {
  const now = Date.now();
  if (state === 'playing') position += (now - lastTick) / 1000;
  lastTick = now;

  sendJSON({
    type:  'heartbeat',
    pos:   position,
    state,
    // SKEW is the whole point: it forges a wrong clock without touching the OS,
    // so you can see what a listener with a mis-set clock actually experiences.
    t:     now + clockOffset + SKEW
  });
}, 250);

// ─── Controls ────────────────────────────────────────────────────────────────
function setState(s, note) {
  state    = s;
  lastTick = Date.now();
  const colour = s === 'playing' ? c.green : s === 'buffering' ? c.yellow : c.gray;
  console.log(`  ${colour}${s}${c.reset} @ ${position.toFixed(1)}s ${note ? c.gray + note + c.reset : ''}`);
}

function banner() {
  if (AUTO) { console.log(`  ${c.gray}auto mode — scripted play/pause/seek cycle${c.reset}\n`); return; }
  console.log(`  ${c.gray}space play/pause · s seek +30 · r back 10 · b buffer 2s · q quit${c.reset}\n`);
}

if (!AUTO && process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', key => {
    const k = key.toString();
    if (k === ' ')            setState(state === 'playing' ? 'paused' : 'playing');
    else if (k === 's')     { position += 30; setState(state, '(seek +30)'); }
    else if (k === 'r')     { position = Math.max(0, position - 10); setState(state, '(seek -10)'); }
    else if (k === 'b')     { const prev = state; setState('buffering');
                              setTimeout(() => setState(prev, '(buffer over)'), 2000); }
    else if (k === 'q' || k === '') { ws.close(); process.exit(0); }
  });
}

// ─── Unattended rehearsal script ─────────────────────────────────────────────
function runAutoScript() {
  const steps = [
    [1000,  () => setState('playing')],
    [8000,  () => setState('paused',    '(hold 3s — listen for a tail)')],
    [3000,  () => setState('playing',   '(restart — listen for a gap)')],
    [6000,  () => { position += 45; setState('playing', '(seek +45)'); }],
    [6000,  () => setState('buffering', '(2s stall)')],
    [2000,  () => setState('playing')],
    [8000,  () => setState('paused',    '(cycle complete)')],
  ];
  let delay = 0;
  steps.forEach(([wait, fn]) => { delay += wait; setTimeout(fn, delay); });
  setTimeout(runAutoScript, delay + 3000);
}
