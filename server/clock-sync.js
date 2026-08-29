// ─── Syncphony — Clock Sync ──────────────────────────────────────────────────
// Reference implementation of the NTP-style offset estimator.
//
// Used directly by simulate-host.js and simulate-listener.js. The browser clients
// carry line-for-line copies — extension/background.js and the inline script in
// mobile/index.html — because neither has a build step that could import a module.
// Keep the constants and the maths here and there identical; this file is the one
// to reason about and to change first.
//
// Why any of this is delicate: the offset converts the host's timestamp onto a
// listener's clock. An error of X ms in the estimate is an error of X ms in the
// audio that no drift correction can see, let alone remove — the listener converges
// confidently onto the wrong position while its drift readout says all is well. To
// hold a 30ms bound end to end, this has to be good to a few ms.

const DEFAULTS = {
  samples:      16,      // probes per round
  spacing:      80,      // ms between probes
  // Retained ACROSS rounds, not per round. The estimate is only as good as the
  // least-delayed probe it ever saw, and the minimum of a jittered sample keeps
  // falling as the sample grows — several rounds of history is a far better floor
  // than one round's worth, and costs nothing but memory.
  window:       96,
  maxAge:       120000,  // old enough samples describe a stale clock
  keepFactor:   1.5,     // accept samples with rtt <= bestRtt * this
  syncInterval: 15000,   // ms between rounds
  settleDelay:  400,     // wait this long after the last probe before committing
  stepMax:      250,     // above this the clock really moved — jump
  slewRate:     50,      // ms of correction applied per second
  deadband:     3,       // floor under the "is this change real?" test
  // The minimum RTT is the whole basis of the estimate and only falls as samples
  // accumulate, so one round is the worst floor a session will ever have. Fill the
  // window in the first seconds rather than over the first minute.
  acquire:      [0, 2500, 5000],
};

class ClockSync {
  constructor(opts = {}) {
    Object.assign(this, DEFAULTS, opts);
    this.samples_     = [];
    this.ready        = false;
    this.commits      = 0;
    this.bestRtt      = 0;
    this.offsetTarget = 0;
    this.slewFrom     = 0;
    this.slewStart    = 0;
    this.slewDuration = 0;   // 0 = not slewing, offsetTarget applies directly
  }

  // Delays at which a round's probes should be sent.
  probeDelays() {
    return Array.from({ length: this.samples }, (_, i) => i * this.spacing);
  }

  // How long after a round's probes go out before commit() should be called.
  commitDelay() { return this.samples * this.spacing + this.settleDelay; }

  // Two commits in, the estimate is worth trusting enough to correct against.
  get confident() { return this.commits >= 2; }

  get uncertainty() { return this.ready ? Math.round(this.bestRtt / 2) : null; }

  // Drop the sample window but keep the applied offset: it stays usable while a new
  // estimate is acquired, and then slews in rather than stepping. Call this on a
  // reconnect, NOT at the top of every round — clearing per round throws away
  // exactly the long baseline that makes the minimum RTT worth having.
  reset() { this.samples_ = []; }

  // Applied offset, interpolated while a correction is still easing in. Read this at
  // the moment of use, never cache it.
  offsetNow(now = Date.now()) {
    if (!this.slewDuration) return this.offsetTarget;
    const k = Math.min(1, (now - this.slewStart) / this.slewDuration);
    if (k >= 1) { this.slewDuration = 0; return this.offsetTarget; }
    return Math.round(this.slewFrom + (this.offsetTarget - this.slewFrom) * k);
  }

  // Record one pong. Deliberately does NOT apply anything: mid-round the sample set
  // is small and its minimum RTT is still falling, so applying per-pong would chase
  // a moving estimate — and because a change is slewed in over time, each new pong
  // would restart a slew that never completes. Rounds are committed as a whole.
  onPong(clientTime, serverTime, now = Date.now()) {
    const rtt    = now - clientTime;
    const offset = serverTime - (clientTime + rtt / 2);

    this.samples_.push({ rtt, offset, at: now });
    const cutoff  = now - this.maxAge;
    this.samples_ = this.samples_.filter(s => s.at >= cutoff);
    if (this.samples_.length > this.window) this.samples_ = this.samples_.slice(-this.window);
  }

  // Close a round: estimate from everything in the window and apply it once.
  // Returns {offset, rtt, uncertainty, n, how, total} or null if nothing to go on.
  commit(now = Date.now()) {
    const est = this.estimate();
    if (!est) return null;
    const how = this.apply(est.offset, est.uncertainty, now);
    this.bestRtt = est.rtt;
    this.commits++;
    return { ...est, how, total: this.samples_.length };
  }

  // The offset formula assumes a symmetric round trip. It never is: WiFi contention
  // and radio wake-up delay a packet in ONE direction only, and half that excess
  // lands in the estimate. Because the skew is one-directional every sample leans
  // the same way, so averaging them all inherits it rather than cancelling it —
  // which is why a median over every sample was wrong, and why naive statistics make
  // this worse rather than better.
  //
  // Gate on RTT first, then average what survives: the gate removes the biased
  // samples, and the average removes the jitter that a single lowest-RTT pick would
  // otherwise carry at full variance.
  estimate() {
    if (!this.samples_.length) return null;
    const bestRtt = this.samples_.reduce((m, s) => (s.rtt < m ? s.rtt : m), Infinity);
    const kept    = this.samples_.filter(s => s.rtt <= bestRtt * this.keepFactor);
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

  // A new estimate must not be slammed into place. expectedPos is computed from the
  // offset, so stepping it moves the target under the control loop and provokes a
  // correction that answers a measurement change, not real drift. Ease it in slowly
  // enough to stay under the ear, and reserve the jump for a clock that really moved.
  apply(next, uncertainty = 0, now = Date.now()) {
    const current = this.offsetNow(now);
    const delta   = next - current;

    if (!this.ready || Math.abs(delta) > this.stepMax) {
      this.offsetTarget = this.slewFrom = next;
      this.slewDuration = 0;
      this.ready        = true;
      return 'step';
    }
    // A "correction" smaller than our own uncertainty is noise being chased.
    if (Math.abs(delta) <= Math.max(this.deadband, uncertainty)) return 'hold';

    this.slewFrom     = current;
    this.offsetTarget = next;
    this.slewStart    = now;
    this.slewDuration = Math.min(8000, Math.max(400, Math.abs(delta) / this.slewRate * 1000));
    return 'slew';
  }
}

module.exports = { ClockSync, DEFAULTS };
