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
//   --play           just play, continuously, and never stop — a steady reference for
//                    measuring drift and recovery without transitions muddying it
//
// Interactive keys (when run in a terminal):
//   space  play / pause      s  seek +30s      b  simulate 2s of buffering
//   r      seek back 10s     q  quit
//
// NOTE: the room's real admin slot is single-occupancy — the server rejects a
// second admin. Disconnect your extension Host before starting this, or use a
// different room code.

const WebSocket   = require('ws');
const { ClockSync } = require('./clock-sync');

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
const PLAY = has('play');

const c = { reset:'\x1b[0m', bold:'\x1b[1m', green:'\x1b[32m', red:'\x1b[31m',
            yellow:'\x1b[33m', cyan:'\x1b[36m', gray:'\x1b[90m', orange:'\x1b[38;5;214m' };

// ─── Simulated player ────────────────────────────────────────────────────────
let position   = Number(flag('pos', 0));   // seconds into the "video"
let state      = 'paused';
let lastTick   = Date.now();

const clock = new ClockSync();

const ws = new WebSocket(URL);

ws.on('open', () => {
  console.log(`\n${c.bold}${c.orange}  Syncphony — Fake Host${c.reset}`);
  console.log(`  ${c.gray}server: ${URL}   room: ${ROOM}${c.reset}`);
  if (SKEW) console.log(`  ${c.yellow}injecting ${SKEW > 0 ? '+' : ''}${SKEW}ms of clock skew${c.reset}`);
  ws.send(JSON.stringify({ type: 'join', room: ROOM, role: 'admin', client: 'sim-host' }));
  clock.acquire.forEach(d => setTimeout(syncClock, d));   // fill the window fast
  setInterval(syncClock, clock.syncInterval);
});

ws.on('message', raw => {
  let msg; try { msg = JSON.parse(raw); } catch { return; }

  if (msg.type === 'pong') {
    // Same estimator the real clients use — see clock-sync.js. The host's own
    // offset error shifts every listener in the same direction, so it counts
    // against the 30ms budget just as much as a listener's does.
    clock.onPong(msg.clientTime, msg.serverTime);
  }

  if (msg.type === 'room_joined') {
    console.log(`  ${c.green}hosting${c.reset} — ${msg.peerCount} listener(s) connected`);
    banner();
    if (PLAY)      setState('playing', '(continuous)');
    else if (AUTO) runAutoScript();
  }

  if (msg.type === 'peer_count') {
    console.log(`  ${c.cyan}listeners: ${msg.count}${c.reset}`);
  }

  // The room-wide sync report. This is the view a real host gets in the popup —
  // printed here so the aggregation can be watched without loading the extension.
  if (msg.type === 'room_sync') {
    const rows = msg.listeners.map(l => {
      const val = (l.stale || l.state !== 'playing' || l.ms === null)
        ? `${c.gray}${l.stale ? 'no report' : l.state}${c.reset}`
        : `${Math.abs(l.ms) <= msg.targetMs ? c.green : Math.abs(l.ms) <= msg.targetMs * 2.5 ? c.yellow : c.red}${l.ms > 0 ? '+' : ''}${l.ms}ms${c.reset}`;
      return `${c.gray}${l.id}${c.reset} ${val}`;
    }).join('  ');
    const verdict = msg.live === 0 ? `${c.gray}standing by${c.reset}`
      : msg.inSpec === msg.live ? `${c.green}${msg.live}/${msg.total} in sync${c.reset}`
      : `${c.red}${msg.inSpec}/${msg.live} in sync${c.reset}`;
    console.log(`  room: ${verdict}${msg.worst !== null ? c.gray + `  worst ${msg.worst > 0 ? '+' : ''}${msg.worst}ms` + c.reset : ''}   ${rows}`);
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
  clock.probeDelays().forEach(d =>
    setTimeout(() => sendJSON({ type: 'ping', clientTime: Date.now() }), d));
  setTimeout(() => {
    const est = clock.commit();
    if (est && est.how !== 'hold') {
      console.log(`  ${c.gray}clock offset ${est.offset}ms ±${est.uncertainty}ms (${est.how}, best RTT ${est.rtt}ms, ${est.n}/${est.total} samples)${c.reset}`);
    }
  }, clock.commitDelay());
}

function sendJSON(obj) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

// ─── Heartbeat loop — same cadence as the real extension host ────────────────
const HEARTBEAT_MS = 100;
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
    t:     now + clock.offsetNow() + SKEW
  });
}, HEARTBEAT_MS);

// ─── Controls ────────────────────────────────────────────────────────────────
function setState(s, note) {
  state    = s;
  lastTick = Date.now();
  const colour = s === 'playing' ? c.green : s === 'buffering' ? c.yellow : c.gray;
  console.log(`  ${colour}${s}${c.reset} @ ${position.toFixed(1)}s ${note ? c.gray + note + c.reset : ''}`);
}

function banner() {
  if (PLAY) { console.log(`  ${c.gray}continuous play — no transitions${c.reset}\n`); return; }
  if (AUTO) { console.log(`  ${c.gray}auto mode — scripted play/pause/seek cycle${c.reset}\n`); return; }
  console.log(`  ${c.gray}space play/pause · s seek +30 · r back 10 · b buffer 2s · q quit${c.reset}\n`);
}

if (!AUTO && !PLAY && process.stdin.isTTY) {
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
