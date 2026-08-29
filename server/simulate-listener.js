// ─── Syncphony — Fake Listener ───────────────────────────────────────────────
// Joins a room as a peer, models a video player, and runs the same sync control
// law the real clients run — then reports how far off it actually was.
//
// The point is ground truth. In a real session a listener can only report the error
// it can SEE, which is measured through its own clock offset: if that offset is
// wrong the drift readout says "+4ms" while the audio is a quarter-second late, and
// nothing on screen can tell you. Here the host, the server and the listener share
// one machine and therefore one true clock, so the true error is knowable and the
// clock-estimate error falls out as the difference between what the listener
// believes and what is actually true.
//
//   node index.js                                  # terminal 1
//   node simulate-host.js --play --room clean      # terminal 2
//   node simulate-listener.js --room clean --n 3   # terminal 3
//
// Flags:
//   --room  <code>    room to join              (default: violin-session)
//   --url   <ws://>   server                    (default: ws://127.0.0.1:3000)
//   --n     <count>   virtual listeners         (default: 1)
//   --drift <ppm>     media-clock error of the simulated device   (default: 30)
//   --warm  <ms>      TRUE latency resuming a paused, buffered player (default: 40)
//   --cold  <ms>      TRUE latency starting after a seek into new material (250)
//   --seek  <ms>      base cost of a seek outside the buffered range        (180)
//   --warm-seek <ms>  cost of a seek whose target is already buffered        (60)
//   --fill  <x>       seconds buffered per second played                     (4)
//   --stall <ms>      every 12s, freeze this listener's player for <ms>
//   --jitter <ms>     max extra ONE-DIRECTIONAL delay on outbound pings. Loopback
//                     RTT is ~0, so without this the clock estimator is never
//                     exercised; this is what WiFi power-save does to a phone.
//   --estimator <k>   gated (default) | best1 | median — swap in the estimators this
//                     replaced, to see what the RTT gate is worth
//   --preseed         start with the latency estimates already correct
//   --host-skew <ms>  --skew the host was started with, so ground truth stays right
//   --duration <s>    run this long, print a report, exit
//   --quiet           suppress the per-second line

const WebSocket     = require('ws');
const { ClockSync } = require('./clock-sync');

// ─── Args ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const has = name => argv.includes(`--${name}`);

const ROOM       = flag('room', 'violin-session');
const URL        = flag('url',  'ws://127.0.0.1:3000');
const COUNT      = Number(flag('n', 1));
const DRIFT_PPM  = Number(flag('drift', 30));
const TRUE_WARM  = Number(flag('warm', 40));
const TRUE_COLD  = Number(flag('cold', 250));
const SEEK_MS    = Number(flag('seek', 180));
const WARM_SEEK  = Number(flag('warm-seek', 60));
const FILL_RATE  = Number(flag('fill', 4));
const BUFFER_MAX = Number(flag('buffer-max', 30));
const STALL      = Number(flag('stall', 0));
const JITTER     = Number(flag('jitter', 0));
const ESTIMATOR  = flag('estimator', 'gated');
const HOST_SKEW  = Number(flag('host-skew', 0));
const DURATION   = Number(flag('duration', 0));
const PRESEED    = has('preseed');
const QUIET      = has('quiet');

const c = { reset:'\x1b[0m', bold:'\x1b[1m', green:'\x1b[32m', red:'\x1b[31m',
            yellow:'\x1b[33m', cyan:'\x1b[36m', gray:'\x1b[90m', orange:'\x1b[38;5;214m' };

// The two estimators the shipped one replaced, kept here and nowhere else so the
// claim behind the change stays checkable. `median` inherits the one-directional
// delay in full — that is the whole bug. `best1` removes the bias but keeps a single
// sample's jitter at full variance.
if (ESTIMATOR === 'median') {
  ClockSync.prototype.estimate = function () {
    if (!this.samples_.length) return null;
    const offsets = this.samples_.map(s => s.offset).sort((a, b) => a - b);
    return { offset: Math.round(offsets[Math.floor(offsets.length / 2)]),
             rtt: Math.min(...this.samples_.map(s => s.rtt)), uncertainty: 0, n: offsets.length };
  };
} else if (ESTIMATOR === 'best1') {
  ClockSync.prototype.estimate = function () {
    if (!this.samples_.length) return null;
    const best = this.samples_.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    return { offset: Math.round(best.offset), rtt: best.rtt,
             uncertainty: Math.round(best.rtt / 2), n: 1 };
  };
}

// ─── Control law — mirrors extension/content.js ──────────────────────────────
const HEARTBEAT_MS     = 100;
const WATCHDOG_TIMEOUT = 2000;
const WATCHDOG_MAX     = 9000;
const BEAT_GAPS_KEPT   = 12;
const SYNC_TARGET      = 0.030;
const SYNC_RELEASE     = 0.010;
const SEEK_AT          = 0.250;
const RESYNC_AT        = 0.300;
const MAX_TRIM         = 0.05;
const TRIM_HORIZON     = 1.5;
const BREACH_MS        = 200;
const SEEK_COOLDOWN    = 4000;
const RESYNC_COOLDOWN  = 4000;
const IN_BUFFER_SEEK   = 60;
const BUFFER_MARGIN    = 1.0;
const MIN_START_LEAD   = 400;
const MAX_START_LEAD   = 900;
const LEAD_MARGIN      = 120;
const START_MEASURE    = 700;
const FAST_START_TOL   = 0.25;
const FAST_START_LATE  = 120;

// ─── A video element that lies the way real ones do ──────────────────────────
// Three properties matter, and all three are what the start machinery exists to
// defeat: play() does not make sound immediately, a seek does not land immediately,
// and a seek OUTSIDE the buffered range costs more the further it goes and discards
// the buffer on the way. Modelling that last one as a constant once hid a genuine
// runaway — the lead fed itself and grew without bound on MSE while converging
// happily here.
class VirtualPlayer {
  constructor() {
    this.pos = 0; this.rate = 1; this.paused = true;
    this.audibleAt = 0;      // wall-clock instant sound begins after play()
    this.readyAt   = 0;      // wall-clock instant a seek has landed
    this.frozenUntil = 0;    // a stall: media clock stopped, wall clock did not
    this.bufferedAhead = 0;  // seconds buffered past the current position
    this.coldSeeks = 0;
    this.last = Date.now();
  }
  tick(now) {
    if (this.frozenUntil && now < this.frozenUntil) { this.last = now; return; }
    if (!this.paused && now >= this.audibleAt) {
      const from = Math.max(this.last, this.audibleAt);
      if (now > from) {
        const dt = (now - from) / 1000;
        this.pos += dt * this.rate * (1 + DRIFT_PPM / 1e6);
        this.bufferedAhead = Math.min(BUFFER_MAX, this.bufferedAhead + dt * (FILL_RATE - 1));
      }
    }
    this.last = now;
  }
  // Warm when resuming what we were already sitting on; cold when the decoder has
  // to start on material it has just fetched.
  play(now, warm) {
    this.tick(now);
    if (this.paused) { this.paused = false; this.audibleAt = now + (warm ? TRUE_WARM : TRUE_COLD); }
  }
  pause(now)  { this.tick(now); this.paused = true; }
  seek(now, p) {
    this.tick(now);
    const bufEnd = this.pos + this.bufferedAhead;
    const inBuf  = p >= this.pos - 0.1 && p <= bufEnd;
    const past   = Math.max(0, p - bufEnd);
    const cost   = inBuf ? WARM_SEEK : SEEK_MS + past * 1000 * 0.6;
    this.pos     = p;
    this.readyAt = now + cost;
    if (!inBuf) { this.bufferedAhead = 0; this.coldSeeks++; }
    if (!this.paused) this.frozenUntil = now + cost;
  }
  setRate(now, r) { this.tick(now); this.rate = r; }
  stall(now, ms)  { this.tick(now); this.frozenUntil = now + ms; }
  ready(now)      { return now >= this.readyAt; }
  buffered(t)     { return t >= this.pos - 0.1 && t <= this.pos + this.bufferedAhead - BUFFER_MARGIN; }
  canPlayNow()    { return this.bufferedAhead > 0.5 && Date.now() >= this.readyAt; }
  get currentTime() { return this.pos; }
}

// ─── One listener: socket, clock, player, control loop ───────────────────────
class Listener {
  constructor(id) {
    this.id = id;
    this.clock  = new ClockSync();
    this.player = new VirtualPlayer();

    this.lastState = null; this.lastBeat = null; this.lastHostState = null;
    this.starting = false; this.startOnTime = true; this.startWasWarm = false;
    this.trimming = false; this.appliedRate = 1;
    this.breachSince = 0; this.lastResyncAt = 0; this.lastSeekAt = 0;
    this.lastHeartbeatAt = 0; this.beatGaps = [];
    this.startSettleUntil = 0; this.seekSettleUntil = 0;
    this.warmLatency = PRESEED ? TRUE_WARM : 40;
    this.coldLatency = PRESEED ? TRUE_COLD : 200;
    this.starts = 0; this.fastStarts = 0; this.seeks = 0; this.resyncs = 0;
    this.hostSeeks = 0; this.lastHostSeekAt = 0;
    this.stalls = 0; this.pendingStall = 0; this.stallRecoveries = [];
    this.samples = [];
    this.timers = {};

    if (STALL) {
      setTimeout(() => setInterval(() => {
        if (this.player.paused || this.starting) return;
        this.player.stall(Date.now(), STALL);
        this.pendingStall = Date.now() + STALL;
        this.stalls++;
      }, 12000), 6000 + id * 700);
    }
    this.connect();
  }

  connect() {
    this.ws = new WebSocket(URL);
    this.ws.on('open', () => {
      this.ws.send(JSON.stringify({ type:'join', room:ROOM, role:'peer', client:'sim' }));
      this.clock.reset();
      this.clock.acquire.forEach(d => setTimeout(() => this.syncClock(), d));
      this.syncTimer = setInterval(() => this.syncClock(), this.clock.syncInterval);
    });
    this.ws.on('message', raw => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type === 'pong')      this.clock.onPong(m.clientTime, m.serverTime);
      if (m.type === 'heartbeat') this.applyHeartbeat(m);
      if (m.type === 'error')     console.error(`  ${c.red}listener ${this.id}: ${m.message}${c.reset}`);
    });
    this.ws.on('error', e => {
      console.error(`\n  ${c.red}listener ${this.id}: cannot reach ${URL}${c.reset}`);
      console.error(`  ${c.gray}${e.message}${c.reset}\n`);
      process.exit(1);
    });
    this.ws.on('close', () => clearInterval(this.syncTimer));
  }

  syncClock() {
    setTimeout(() => this.clock.commit(), this.clock.commitDelay());
    this.clock.probeDelays().forEach(d => setTimeout(() => {
      // Stamp when the client believes it sent, then hold the packet — a delay in
      // one direction only, which is what a radio wake-up is. It inflates the
      // measured RTT by D and biases that sample's offset by +D/2, so an estimator
      // that averages every sample inherits it instead of cancelling it.
      const clientTime = Date.now();
      const uplink = JITTER ? Math.random() * JITTER : 0;
      setTimeout(() => {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type:'ping', clientTime }));
        }
      }, uplink);
    }, d));
  }

  setRate(r) {
    if (Math.abs(r - this.appliedRate) < 0.002) return;
    this.appliedRate = r;
    this.player.setRate(Date.now(), r);
  }
  releaseTrim() { if (!this.trimming && this.appliedRate === 1) return; this.trimming = false; this.setRate(1); }
  abortStart()  { clearTimeout(this.timers.start); clearInterval(this.timers.poll);
                  clearTimeout(this.timers.fallback); this.starting = false; }

  // ── The control law ────────────────────────────────────────────────────────
  applyHeartbeat(msg) {
    const now = Date.now();
    this.player.tick(now);
    this.lastHostState = msg.state || null;

    clearTimeout(this.timers.watchdog);
    const beatAt = now;
    if (this.lastHeartbeatAt) {
      this.beatGaps.push(beatAt - this.lastHeartbeatAt);
      if (this.beatGaps.length > BEAT_GAPS_KEPT) this.beatGaps.shift();
    }
    this.lastHeartbeatAt = beatAt;
    // "Stopped" means much slower than the host's OWN current rate, not slower than
    // a number chosen in advance — a backgrounded tab is throttled by an amount that
    // is not a constant.
    const worstGap = this.beatGaps.length ? Math.max(...this.beatGaps) : 0;
    const patience = Math.min(WATCHDOG_MAX, Math.max(WATCHDOG_TIMEOUT, worstGap * 3));
    this.timers.watchdog = setTimeout(() => {
      this.abortStart(); this.releaseTrim(); this.player.pause(Date.now());
    }, patience);

    const { pos, state, t } = msg;
    const hostT0      = t - this.clock.offsetNow(now);
    const expectedPos = pos + (state === 'playing' ? (now - hostT0) / 1000 : 0);

    // A host seek is a discontinuity in the HOST's timeline, not a sync failure.
    if (this.lastBeat && this.lastBeat.state === 'playing' && state === 'playing') {
      const continued = this.lastBeat.pos + (t - this.lastBeat.t) / 1000;
      if (Math.abs(pos - continued) > 1.0) { this.lastHostSeekAt = now; this.hostSeeks++; }
    }
    this.lastBeat = { pos, state, hostT0, t };

    if (state !== 'playing') {
      this.abortStart(); this.releaseTrim(); this.breachSince = 0;
      this.player.pause(now);
      if (Math.abs(this.player.currentTime - pos) > 0.05) this.player.seek(now, pos);
      this.lastState = state;
      return;
    }

    const transitioned = state !== this.lastState;
    this.lastState = state;

    if (transitioned) {
      this.releaseTrim(); this.breachSince = 0;
      if (!this.fastStart(pos, hostT0)) this.armStart(pos, hostT0);
      return;
    }
    if (this.starting) return;
    if (now < this.startSettleUntil || now < this.seekSettleUntil) return;

    const err = expectedPos - this.player.currentTime;
    const mag = Math.abs(err);

    this.samples.push({
      trueErr: this.trueError(now), measErr: err,
      settled: now - this.lastStartAt > 2000 && now - this.lastHostSeekAt > 2000,
    });
    if (this.pendingStall && now > this.pendingStall) {
      const te = this.trueError(now);
      if (te !== null && Math.abs(te) <= SYNC_TARGET) {
        this.stallRecoveries.push(now - this.pendingStall);
        this.pendingStall = 0;
      }
    }

    if (mag > SYNC_TARGET) { if (!this.breachSince) this.breachSince = now; }
    else this.breachSince = 0;
    const breached = this.breachSince && now - this.breachSince >= BREACH_MS;

    if (mag > RESYNC_AT && breached && now - this.lastResyncAt > RESYNC_COOLDOWN) {
      this.lastResyncAt = now; this.releaseTrim(); this.breachSince = 0; this.resyncs++;
      this.armStart(pos, hostT0);
      return;
    }

    // Aim at where the host will be once the seek has LANDED, and only if the target
    // is already buffered — outside the buffered range a seek refetches, which is
    // the rebuffer this was meant to avoid.
    const aim = expectedPos + IN_BUFFER_SEEK / 1000;
    if (mag > SEEK_AT && breached && now - this.lastSeekAt > SEEK_COOLDOWN &&
        this.player.buffered(aim)) {
      this.lastSeekAt = now; this.releaseTrim(); this.breachSince = 0; this.seeks++;
      this.player.seek(now, aim);
      this.seekSettleUntil = now + IN_BUFFER_SEEK + 150;
      this.trimming = true;   // polish the residue rather than banking it
      return;
    }

    if (this.trimming ? mag > SYNC_RELEASE : !!breached) {
      this.trimming = true;
      this.setRate(1 + Math.max(-MAX_TRIM, Math.min(MAX_TRIM, err / TRIM_HORIZON)));
    } else if (this.trimming) {
      this.releaseTrim();
    }
    if (this.player.paused) this.player.play(now, true);
  }

  // The common start costs nothing but waiting for the right instant: on pause then
  // play nobody moved, so there is nothing to find. armStart is for a player that is
  // genuinely somewhere else.
  fastStart(pos, hostT0) {
    const delta = this.player.currentTime - pos;
    if (Math.abs(delta) > FAST_START_TOL) return false;
    if (!this.player.canPlayNow()) return false;

    const startAt = hostT0 + delta * 1000 - this.warmLatency;
    const wait    = startAt - Date.now();
    if (wait < -FAST_START_LATE) return false;

    this.abortStart();
    this.starting = true; this.startWasWarm = true;
    this.startOnTime = wait > -50;
    this.starts++; this.fastStarts++; this.lastStartAt = Date.now();
    this.timers.start = setTimeout(() => {
      this.player.play(Date.now(), true);
      this.starting = false;
      this.startSettleUntil = Date.now() + START_MEASURE;
      setTimeout(() => this.measureStartError(), START_MEASURE);
    }, Math.max(0, wait));
    return true;
  }

  armStart(pos, hostT0) {
    this.abortStart();
    this.starting = true; this.startWasWarm = false;
    this.starts++; this.lastStartAt = Date.now();
    this.player.pause(Date.now());

    // NOT fed by measured seek time: that grows with how far ahead we aim, so
    // feeding it back makes each start aim further and cost more than the last.
    const lead      = Math.min(MAX_START_LEAD, Math.max(MIN_START_LEAD, this.coldLatency + LEAD_MARGIN));
    const now       = Date.now();
    const targetPos = pos + (now - hostT0) / 1000 + lead / 1000;
    const startAt   = hostT0 + (targetPos - pos) * 1000 - this.coldLatency;
    this.player.seek(now, targetPos);

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearInterval(this.timers.poll); clearTimeout(this.timers.fallback);
      const wait = startAt - Date.now();
      this.startOnTime = wait > 0;
      this.timers.start = setTimeout(() => {
        this.player.play(Date.now(), false);
        this.starting = false;
        this.startSettleUntil = Date.now() + START_MEASURE;
        setTimeout(() => this.measureStartError(), START_MEASURE);
      }, Math.max(0, wait));
    };
    this.timers.poll     = setInterval(() => { if (this.player.ready(Date.now())) release(); }, 10);
    this.timers.fallback = setTimeout(release, 1200);
  }

  // Whatever a start leaves behind IS this machine's latency for THAT regime, so
  // credit it to the right one — a cold measurement folded into the warm estimate
  // makes the next pause-play begin hundreds of ms early.
  measureStartError() {
    const now = Date.now();
    this.player.tick(now);
    if (this.player.paused || !this.lastBeat || this.lastBeat.state !== 'playing') return;
    const polish = () => { this.trimming = true; this.breachSince = 0; };
    if (!this.startOnTime) { polish(); return; }

    const expected = this.lastBeat.pos + (now - this.lastBeat.hostT0) / 1000;
    const errMs    = (expected - this.player.currentTime) * 1000;
    if (Math.abs(errMs) > 2000) return;

    if (this.startWasWarm) this.warmLatency = Math.max(0, Math.min(400, this.warmLatency + errMs * 0.6));
    else                   this.coldLatency = Math.max(0, Math.min(900, this.coldLatency + errMs * 0.6));
    polish();
  }

  // Host, server and listener share one machine and therefore one true clock, so the
  // host's stamp is true server time plus whatever skew it was told to forge. No
  // clock estimate is involved — that is the whole point.
  trueError(now = Date.now()) {
    if (!this.lastBeat || this.lastBeat.state !== 'playing') return null;
    const trueHostT0 = this.lastBeat.t - HOST_SKEW;
    return (this.lastBeat.pos + (now - trueHostT0) / 1000) - this.player.currentTime;
  }
}

// ─── Reporting ───────────────────────────────────────────────────────────────
const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : 0);

function summarise(l) {
  const settled = l.samples.filter(s => s.settled && s.trueErr !== null);
  const abs = settled.map(s => Math.abs(s.trueErr) * 1000).sort((a, b) => a - b);
  const clk = settled.map(s => Math.abs(s.trueErr - s.measErr) * 1000).sort((a, b) => a - b);
  return {
    n: abs.length, p50: pct(abs, .5), p95: pct(abs, .95), max: abs[abs.length - 1] || 0,
    within: abs.length ? abs.filter(v => v <= 30).length / abs.length * 100 : 0,
    clockP95: pct(clk, .95),
    warm: l.warmLatency, cold: l.coldLatency,
    starts: l.starts, fast: l.fastStarts, seeks: l.seeks, resyncs: l.resyncs,
    coldSeeks: l.player.coldSeeks, stalls: l.stalls,
    stallAvg: l.stallRecoveries.length
      ? Math.round(l.stallRecoveries.reduce((a, b) => a + b, 0) / l.stallRecoveries.length) : null,
  };
}

const listeners = Array.from({ length: COUNT }, (_, i) => new Listener(i + 1));
setInterval(() => listeners.forEach(l => l.player.tick(Date.now())), 20);

if (!QUIET) {
  console.log(`\n${c.bold}${c.orange}  Syncphony — Fake Listener${c.reset}`);
  console.log(`  ${c.gray}server: ${URL}   room: ${ROOM}   listeners: ${COUNT}${c.reset}`);
  console.log(`  ${c.gray}device: ${DRIFT_PPM}ppm drift · true warm ${TRUE_WARM}ms · true cold ${TRUE_COLD}ms${c.reset}`);
  console.log(`  ${c.gray}network: ${JITTER ? JITTER + 'ms one-directional jitter' : 'loopback'}   estimator: ${ESTIMATOR}${c.reset}\n`);
  setInterval(() => {
    const row = listeners.map(l => {
      if (l.starting) return `${c.cyan}arming${c.reset}`;
      const e = l.trueError();
      if (e === null) return `${c.gray}—${c.reset}`;
      const ms = e * 1000, a = Math.abs(ms);
      const col = a <= 30 ? c.green : a <= 80 ? c.yellow : c.red;
      return `${col}${ms > 0 ? '+' : ''}${ms.toFixed(0)}ms${c.reset}`;
    }).join('  ');
    const l0 = listeners[0];
    console.log(`  true drift: ${row}   ${c.gray}offset ${l0.clock.offsetNow()}ms ±${l0.clock.uncertainty ?? '?'} · warm ${l0.warmLatency.toFixed(0)} cold ${l0.coldLatency.toFixed(0)}${c.reset}`);
  }, 1000);
}

function report() {
  console.log(`\n${c.bold}${'─'.repeat(66)}${c.reset}`);
  console.log(`${c.bold}  Steady-state accuracy vs ground truth${c.reset}`);
  console.log(`  ${c.gray}(>2s after any start or host seek, host playing)${c.reset}\n`);
  let ok = true;
  listeners.forEach(l => {
    const s = summarise(l);
    if (!s.n) { console.log(`  listener ${l.id}: ${c.yellow}no steady-state samples${c.reset}`); ok = false; return; }
    const pass = STALL ? (s.stallAvg !== null && s.stallAvg < 1000) : s.within >= 95;
    ok = ok && pass;
    console.log(`  ${c.bold}listener ${l.id}${c.reset}  ${pass ? c.green + '✓' : c.red + '✗'}${c.reset}  ` +
      `p50 ${s.p50.toFixed(0)}ms  p95 ${s.p95.toFixed(0)}ms  max ${s.max.toFixed(0)}ms  ` +
      `${pass ? c.green : c.red}${s.within.toFixed(1)}% within 30ms${c.reset} ${c.gray}(n=${s.n})${c.reset}`);
    console.log(`     ${c.gray}clock error p95 ${s.clockP95.toFixed(0)}ms · warm ${s.warm.toFixed(0)}ms (true ${TRUE_WARM}) · cold ${s.cold.toFixed(0)}ms (true ${TRUE_COLD})${c.reset}`);
    console.log(`     ${c.gray}${s.starts} starts (${s.fast} fast) · ${s.seeks} micro-seeks · ${s.resyncs} resyncs · ${s.coldSeeks} cold seeks${c.reset}`);
    if (s.stalls) console.log(`     ${c.cyan}${STALL}ms stall x${s.stalls} → back within 30ms in ${s.stallAvg === null ? 'never' : s.stallAvg + 'ms'}${c.reset}`);
  });
  const crit = STALL ? `recovers from a ${STALL}ms stall in under 1s` : 'steady state';
  console.log(`\n  ${ok ? c.green + c.bold + '✓ PASS' : c.red + c.bold + '✗ FAIL'}${c.reset}${c.gray}  (${crit})${c.reset}`);
  console.log(`${'─'.repeat(66)}\n`);
  return ok;
}

if (DURATION) setTimeout(() => process.exit(report() ? 0 : 1), DURATION * 1000);
process.on('SIGINT', () => process.exit(report() ? 0 : 1));
