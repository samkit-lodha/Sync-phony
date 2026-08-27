// ─── Syncphony Content Script ───────────────────────────────────────────────
// Controls the EXISTING YouTube player on the page directly —
// no hidden iframes, no secondary players, no 403 errors.

(function () {
  'use strict';

  let role          = null;
  let watchdogTimer = null;
  let statePoller   = null;
  let lastState       = null;
  let lastBeat        = null;
  let starting        = false;
  let startTimer      = null;
  let startReadyTimer = null;
  let startOnTime     = true;
  let playLatency     = 120;   // ms from play() to actual sound — measured per machine
  let seekObserved    = 200;   // ms from seekTo() to the seek landing — measured too
  let trimming        = false; // currently leaning the rate to close an error
  let appliedRate     = 1;
  let breachSince     = 0;     // when the error first left SYNC_TARGET
  let lastResyncAt    = 0;
  let lastSeekAt      = 0;
  let lastDriftReport = 0;
  let reportedVideoId = null;   // last id this tab told the worker about (host)
  let roomVideoId     = null;   // what the host says the room is playing (listener)
  let lastHref        = '';
  let lastReportedState = null;
  let lastReportedReady = null;
  let lastClockConfident = true;   // updated from each heartbeat
  let lastHeartbeatAt = 0;
  let statusPoller    = null;
  let wasMismatched   = false;
  let seekSettleUntil = 0;
  let startSettleUntil = 0;

  const WATCHDOG_TIMEOUT = 600;
  // The sampling rate of the whole loop. Every correction waits at least one of
  // these to notice anything, so it sets the floor on detection latency. On a LAN
  // the extra traffic is nothing — 10/sec/listener of ~80 bytes.
  const HEARTBEAT_MS     = 100;
  // How often this listener tells the host how it is doing. Only the host sees it,
  // and at one message every two seconds it costs nothing next to the heartbeat
  // stream already flowing the other way.
  const DRIFT_REPORT_MS  = 2000;
  // The lead cannot be a constant. A start is released only once the seek has
  // landed, and sound only arrives playLatency after that — so if the lead is
  // shorter than seek + playLatency, play() is necessarily called after the instant
  // it was aiming at. The start is then structurally late, startOnTime goes false,
  // and the latency estimator stops learning: it pins at the boundary and stays
  // there however many starts follow. Size the lead from what this device actually
  // costs, and keep a floor so a fast machine still pre-buffers something.
  const MIN_START_LEAD   = 400;    // ms — floor on the pre-buffer
  const MAX_START_LEAD   = 900;    // ...and a ceiling. See the note in armStart.
  const LEAD_MARGIN      = 120;    // ms of slack above the measured costs

  // ─── Sync tolerance ───────────────────────────────────────────────────────
  // 30ms is the design bound — roughly where the ear stops fusing two sources
  // into one and starts hearing a slap. Everything below is sized to hold it.
  const SYNC_TARGET     = 0.030;  // engage correction beyond this
  const SYNC_RELEASE    = 0.010;  // disengage below this. The gap is deliberate:
                                  // equal thresholds chatter across the line
  // Correction ladder. Each tier exists because the one below it is too slow for
  // the error it would be asked to absorb: the trim ceiling is 5%, i.e. 50ms of
  // correction per second, so a 150ms error would take three seconds to walk off.
  // Deliberately high. A seek on an MSE player is not a cheap correction: outside
  // the buffered range it refetches segments, and it discards buffer on the way.
  // It is worth paying only for an error the trim genuinely cannot walk off.
  const SEEK_AT         = 0.250;
  const RESYNC_AT       = 0.300;  // beyond this, seek from cold lands badly — reschedule
  const MAX_TRIM        = 0.05;   // ±5%. The old ±8% is a 1.3-semitone stretch,
                                  // audible on sustained tones; this is a ceiling
                                  // the proportional law rarely reaches
  const TRIM_HORIZON    = 1.5;    // seconds over which a given error is erased
  const RESYNC_COOLDOWN = 4000;
  const SEEK_COOLDOWN   = 4000;   // While it blocks, the trim still runs: correction
                                  // degrades to slower, it never stops.
  const IN_BUFFER_SEEK  = 60;     // ms a seek costs when the target is already buffered
  const BUFFER_MARGIN   = 1.0;    // require this much buffered runway past the target
  const BREACH_MS       = 200;    // sustained this long before acting
  // Correction is held off for this long after a start so measureStartError can read
  // the raw error. Without the hold the trim eats the very quantity the measurement
  // exists to read, and playLatency converges to less than the truth, start after
  // start — it never learns the latency it is there to cancel.
  const START_MEASURE   = 700;

  // This machine's play() latency is a hardware/browser property, not a session
  // one — carry it across reloads so the first start of a performance is already
  // calibrated from the last.
  chrome.storage.local.get(['playLatency'], d => {
    if (typeof d.playLatency === 'number') playLatency = d.playLatency;
  });

  function getVideo() {
    return document.querySelector('video.html5-main-video') ||
           document.querySelector('video');
  }

  function getState() {
    const v = getVideo();
    if (!v) return null;
    if (v.paused) return 'paused';
    if (v.readyState < 3 && !v.paused) return 'buffering';
    return 'playing';
  }

  function getPos()        { const v = getVideo(); return v ? v.currentTime : 0; }
  function play()          { const v = getVideo(); if (v && v.paused)  v.play().catch(() => {}); }
  function pause()         { const v = getVideo(); if (v && !v.paused) v.pause(); }
  function seekTo(pos)     { const v = getVideo(); if (v) v.currentTime = pos; }

  // Writing playbackRate 4x/sec with imperceptibly different values is pointless
  // churn — only commit a real change.
  function setRate(rate) {
    const v = getVideo();
    if (!v) return;
    if (Math.abs(rate - appliedRate) < 0.002) return;
    appliedRate = rate;
    // Time-stretch, don't transpose. Chrome defaults this on, but a reference
    // track that shifts pitch under a player is useless to a musician, so state
    // it rather than inherit it.
    if ('preservesPitch'       in v) v.preservesPitch       = true;
    if ('webkitPreservesPitch' in v) v.webkitPreservesPitch = true;
    v.playbackRate = rate;
  }

  // The listener is the only party that can measure its own drift, so it is the only
  // party that can report it. Without this the host can count listeners but knows
  // nothing about whether any of them are actually with it.
  // What the host actually needs to know before starting: this listener has the
  // right video, has buffered enough to begin, and trusts its clock.
  function isReady() {
    const v = getVideo();
    if (!v) return false;
    if (!videoMatches()) return false;
    if (!lastClockConfident) return false;
    return v.readyState >= 3;
  }

  function reportDrift(ms, state) {
    const now   = Date.now();
    const ready = isReady();
    // Drift is a metric and can wait for the next tick; readiness is an event the
    // host is actively waiting on, so a change in it goes out immediately rather
    // than up to two seconds later.
    const changed = state !== lastReportedState || ready !== lastReportedReady;
    if (!changed && now - lastDriftReport < DRIFT_REPORT_MS) return;
    lastDriftReport   = now;
    lastReportedState = state;
    lastReportedReady = ready;
    try { chrome.runtime.sendMessage({ type: 'drift_report', ms, state, ready }); } catch {}
  }

  // Before the host starts anything there are no heartbeats to hang a report on, and
  // that is exactly the moment the host most wants the roster — everyone loading a
  // new piece, nobody playing yet. Report our own state on a timer instead, and step
  // aside as soon as heartbeats are driving us.
  function reportStatus() {
    if (role !== 'peer') return;
    if (Date.now() - lastHeartbeatAt < 1000) return;   // heartbeats have it covered
    const v = getVideo();
    let state;
    if (!videoMatches())        state = 'wrong-video';
    else if (!v)                state = 'loading';
    else if (!lastClockConfident) state = 'syncing';
    else if (v.readyState >= 3) state = 'ready';
    else                        state = 'loading';
    reportDrift(null, state);
  }

  // A seek is only cheap when the target is already buffered. Outside the buffered
  // range YouTube has to refetch segments over the network — that IS a rebuffer, and
  // it is exactly what the correction was supposed to prevent. Worse, seeking
  // discards buffer on the way, so repeating it compounds: each correction makes the
  // next stall more likely. Never seek blind; if the target is not already loaded,
  // leave it to the trim, which costs nothing.
  function isBuffered(v, t) {
    if (!v || !v.buffered || !v.buffered.length) return false;
    for (let i = 0; i < v.buffered.length; i++) {
      if (t >= v.buffered.start(i) + 0.05 && t <= v.buffered.end(i) - BUFFER_MARGIN) return true;
    }
    return false;
  }

  function releaseTrim() {
    if (!trimming && appliedRate === 1) return;
    trimming = false;
    setRate(1.0);
  }

  // ─── Video identity ───────────────────────────────────────────────────────
  // The protocol used to say where in a video everyone was, but never WHICH video.
  // A listener sitting on a different one therefore synced perfectly happily to the
  // host's position — right timeline, wrong piece, and nothing anywhere said so.
  function currentVideoId() {
    try { return new URL(location.href).searchParams.get('v'); } catch { return null; }
  }

  function currentVideoTitle() {
    const el = document.querySelector('#title h1 yt-formatted-string') ||
               document.querySelector('h1.ytd-watch-metadata');
    const t  = el && el.textContent.trim();
    if (t) return t;
    return document.title.replace(/\s*-\s*YouTube$/, '').trim() || null;
  }

  function reportVideo(force) {
    const id = currentVideoId();
    if (!id || (!force && id === reportedVideoId)) return;
    reportedVideoId = id;
    console.log('[Syncphony] Host video:', id, currentVideoTitle());
    chrome.runtime.sendMessage({ type: 'video_changed', videoId: id, title: currentVideoTitle() });
  }

  // YouTube is a single-page app — navigating to another video never reloads the
  // document, so a change has to be watched for rather than waited on. The event is
  // the fast path; the href check in the state poller is the backstop for when
  // YouTube renames it or stops firing it.
  document.addEventListener('yt-navigate-finish', () => {
    if (role === 'admin') { setTimeout(() => reportVideo(), 300); return; }
    if (role !== 'peer') return;
    // A listener navigating — Back, or opening something else — has just changed
    // whether it still matches the room. Reflect that immediately rather than
    // waiting for the next heartbeat, and re-assert the badge, which does not
    // reliably survive YouTube swapping the page around it.
    setTimeout(() => {
      showStatusBadge(role, true);
      if (!videoMatches()) { pause(); updateBadgeDrift(null, 'wrong video'); }
      lastHeartbeatAt = 0;   // let the status timer speak even mid-playback
      reportStatus();
    }, 300);
  });

  // A listener has no business syncing to a position in something it is not playing.
  function videoMatches() {
    if (!roomVideoId) return true;   // host has not said yet — do not block on it
    return currentVideoId() === roomVideoId;
  }

  function reportPlayerState() {
    const state = getState();
    const pos   = getPos();
    if (state === null) return;
    if (location.href !== lastHref) { lastHref = location.href; reportVideo(); }
    // Stamp the clock at the same instant we read the position. The hop to the
    // background worker is async, so timestamping there would attribute the
    // messaging delay to playback and report a position slightly in the past.
    chrome.runtime.sendMessage({ type: 'player_state', pos, state, localT: Date.now() });
  }

  function attachAdminListeners() {
    const v = getVideo();
    if (!v) { setTimeout(attachAdminListeners, 500); return; }
    console.log('[Syncphony] Admin listeners attached to video element');
    ['play', 'pause', 'seeking', 'waiting', 'canplay'].forEach(evt => {
      v.addEventListener(evt, reportPlayerState);
    });
    clearInterval(statePoller);
    statePoller = setInterval(reportPlayerState, HEARTBEAT_MS);
  }

  function applyHeartbeat(msg) {
    const v = getVideo();
    if (!v) return;

    clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      console.log('[Syncphony] Watchdog fired — pausing');
      abortStart();
      releaseTrim();
      pause();
    }, WATCHDOG_TIMEOUT);

    // Right timeline, wrong piece. Seeking this video to the host's position would
    // be actively wrong rather than merely useless, so refuse and say so.
    if (!videoMatches()) {
      abortStart();
      releaseTrim();
      breachSince = 0;
      wasMismatched = true;
      pause();
      updateBadgeDrift(null, 'wrong video');
      reportDrift(null, 'wrong-video');
      return;
    }

    // Back on the room's video. Forget everything learned while we were elsewhere:
    // the host has been playing throughout, so state has not "transitioned" and the
    // loop would otherwise treat a several-minute gap as ordinary drift and hard-seek
    // through it. Clearing this makes the next beat a fresh scheduled start.
    if (wasMismatched) {
      wasMismatched = false;
      lastState = null;
      lastBeat  = null;
      updateBadgeDrift(null, 'rejoining…');
    }

    // `t` is server time; `clockOffset` (serverTime - ourLocalTime) comes from the
    // background worker's NTP handshake. Subtracting it puts `t` on our own clock,
    // so `hostT0` is the local-clock instant that `pos` describes.
    lastHeartbeatAt = Date.now();
    const { pos, state, t, clockOffset = 0, clockConfident = true } = msg;
    lastClockConfident = clockConfident;
    const hostT0      = t - clockOffset;
    const expectedPos = pos + (state === 'playing' ? (Date.now() - hostT0) / 1000 : 0);

    lastBeat = { pos, state, hostT0 };

    if (!clockConfident) {
      // Starting playback against a clock estimate that has not settled is the one
      // error the drift loop cannot talk its way out of: it lands accurately on a
      // target that is simply wrong, and then holds there, reporting no drift. One
      // round is the worst estimate the session will ever have, so wait for a
      // second. The host is usually still talking to the room anyway.
      abortStart();
      releaseTrim();
      pause();
      lastState = null;   // first beat after it settles reads as a fresh transition
      updateBadgeDrift(null, 'syncing…');
      reportDrift(null, 'syncing');
      return;
    }

    const transitioned = state !== lastState;
    lastState = state;

    if (state === 'paused' || state === 'buffering') {
      abortStart();
      releaseTrim();
      breachSince = seekSettleUntil = 0;
      pause();
      // Only if we are actually somewhere else. This runs on every heartbeat, so an
      // unguarded assignment re-seeks 10x/sec for as long as the host stays paused —
      // and on MSE a seek is never free, so a paused room would sit there
      // rebuffering and then start from a cold player.
      if (Math.abs(getPos() - pos) > 0.05) seekTo(pos);
      updateBadgeDrift(null, state === 'buffering' ? 'buffering' : 'paused');
      reportDrift(null, state);
      return;
    }

    // paused → playing is a SCHEDULING problem, not a drift problem, and the two
    // need opposite treatment. Seeking to the live position and calling play()
    // races the decoder: the seek is async and the audio pipeline needs spin-up,
    // so sound arrives late by an amount nothing here ever measured. Correcting
    // that afterwards is worse still — every corrective seek pays the cold-start
    // cost again, so tightening the threshold just makes it seek in circles.
    // Instead: aim at a position slightly ahead, buffer there while paused, and
    // release at the exact moment the host reaches it.
    if (transitioned) {
      releaseTrim();
      breachSince = 0;
      armStart(pos, hostT0);
      updateBadgeDrift(null, 'starting…');
      reportDrift(null, 'starting');
      return;
    }

    if (starting) { reportDrift(null, 'starting'); return; }   // don't fight a scheduled start

    const err = expectedPos - getPos();   // positive = we are behind the host
    const mag = Math.abs(err);
    updateBadgeDrift(err * 1000);
    reportDrift(err * 1000, 'playing');

    if (Date.now() < startSettleUntil) return;   // let the start error stand to be measured
    if (Date.now() < seekSettleUntil)  return;   // a seek is still landing

    // One reading is not evidence. currentTime is quantised, and a GC pause or a
    // single late heartbeat is indistinguishable from real drift — at 4 readings
    // a second, acting on one sample means acting on noise several times a second.
    // Held in time rather than a count of readings, so the heartbeat rate can change
    // without silently changing how long the loop waits before it acts.
    if (mag > SYNC_TARGET) { if (!breachSince) breachSince = Date.now(); }
    else breachSince = 0;
    const breached = breachSince && Date.now() - breachSince >= BREACH_MS;

    // Too far to trim: 5% needs six seconds to close 300ms. Re-run the start
    // scheduler instead — it pre-buffers and releases on time, so it lands where
    // it aimed, where a bare seek-and-play pays the decoder cold-start cost blind
    // and leaves an error nothing measured.
    if (mag > RESYNC_AT && breached && Date.now() - lastResyncAt > RESYNC_COOLDOWN) {
      console.log('[Syncphony] Resync, error:', err.toFixed(3));
      lastResyncAt = Date.now();
      releaseTrim();
      breachSince = 0;
      armStart(pos, hostT0);
      updateBadgeDrift(null, 'resyncing…');
      return;
    }

    // Middle tier: too big to walk off, too small to be worth a silent re-buffer.
    // One seek costs a single audible skip and lands immediately; trimming the same
    // error costs seconds of being audibly out. Rate-limited, because doing this on
    // every heartbeat is exactly the stutter the old code produced.
  // A seek costs real time — the player rebuffers while it lands. Seeking to where
  // the host is NOW therefore arrives exactly that far behind again, which is why
  // the original correct-by-seeking never converged and just stuttered. Aim at
  // where the host WILL be once the seek has landed, using the same measured seek
  // cost the start scheduler uses.
    // Aim ahead by what an IN-BUFFER seek costs — a small constant. It must not use
    // seekObserved: that is measured from the start scheduler, which deliberately
    // seeks into unbuffered territory and so measures a cold seek. Using it here
    // aimed hundreds of ms past the host, landing outside the buffer every time.
    if (mag > SEEK_AT && breached && Date.now() - lastSeekAt > SEEK_COOLDOWN &&
        isBuffered(v, expectedPos + IN_BUFFER_SEEK / 1000)) {
      const aim = expectedPos + IN_BUFFER_SEEK / 1000;
      console.log('[Syncphony] Micro-seek, error:', err.toFixed(3));
      lastSeekAt  = Date.now();
      releaseTrim();
      breachSince = 0;
      seekTo(aim);
      // The player rebuffers while the seek lands, so readings taken during it are
      // measuring the seek rather than drift. Acting on them fires a correction for
      // a gap that is about to close on its own.
      seekSettleUntil = Date.now() + IN_BUFFER_SEEK + 150;
      // Then keep trimming until the residue is under SYNC_RELEASE instead of
      // stopping at "under 30ms". A seek lands within spec but not precisely, and
      // banking that residue spends most of the budget for nothing — the trim that
      // removes it is inaudible, so there is no reason to keep it.
      trimming = true;
      return;
    }

    // Proportional, recomputed every heartbeat, decaying to 1.0 as the error
    // closes. The old fixed ±8%-for-1.5s was bang-bang — ~120ms of authority per
    // burst, fired open-loop the moment drift passed 80ms, so it always overshot
    // and then hunted. Here the rate follows the error, so the loop settles.
    if (trimming ? mag > SYNC_RELEASE : !!breached) {
      trimming = true;
      const trim = Math.max(-MAX_TRIM, Math.min(MAX_TRIM, err / TRIM_HORIZON));
      setRate(1 + trim);
    } else if (trimming) {
      releaseTrim();
    }

    if (v.paused) play();
  }

  // ─── Scheduled start ──────────────────────────────────────────────────────
  // Pre-buffer at a point in the near future, then release at the moment the host
  // arrives there. Starting from a seeked, ready, paused player is far quicker and
  // far more repeatable than seeking and playing in one go from cold.
  function armStart(pos, hostT0) {
    const v = getVideo();
    if (!v) return;

    abortStart();
    starting = true;
    v.pause();

    // Bounded, and deliberately NOT fed by seekObserved. The start seeks AHEAD into
    // territory that is not buffered yet, so the further ahead it aims, the longer
    // that seek takes — feeding that measurement back into the lead makes every
    // start aim further than the last, which makes it slower still. On a player
    // whose seek cost is independent of distance the loop is invisible; on MSE,
    // where cost grows with distance, it runs away and every start rebuffers.
    // playLatency is bounded and does not depend on how far we seek, so it is safe.
    const lead      = Math.min(MAX_START_LEAD,
                               Math.max(MIN_START_LEAD, playLatency + LEAD_MARGIN));
    const targetPos = pos + (Date.now() - hostT0) / 1000 + lead / 1000;
    // Wall-clock instant the host itself reaches targetPos, pulled forward by how
    // long this machine takes to turn play() into audible sound.
    const startAt   = hostT0 + (targetPos - pos) * 1000 - playLatency;

    const seekIssuedAt = Date.now();
    seekTo(targetPos);

    let released = false;

    const cleanup = () => {
      clearTimeout(startReadyTimer);
      v.removeEventListener('seeked',  onReady);
      v.removeEventListener('canplay', onReady);
    };

    const release = () => {
      if (released) return;
      released = true;
      cleanup();
      // Still measured, but only to size the post-seek settle window — never to
      // size the next seek. Clamped so one pathological start cannot poison it.
      seekObserved = Math.min(2000, seekObserved * 0.5 + (Date.now() - seekIssuedAt) * 0.5);

      const wait  = startAt - Date.now();
      startOnTime = wait > 0;   // if buffering overran we started late — see measureStartError
      startTimer  = setTimeout(() => {
        play();
        starting = false;
        startSettleUntil = Date.now() + START_MEASURE;
        setTimeout(measureStartError, START_MEASURE);
      }, Math.max(0, wait));
    };

    // Wait for the seek to actually land before trusting readyState — read straight
    // after seekTo() it still describes the position we just left, so an unbuffered
    // target would look ready and we'd release into a stall. YouTube streams via MSE,
    // so a seek outside the buffered range means a real segment fetch.
    function onReady() { if (v.readyState >= 3) release(); }

    v.addEventListener('seeked',  onReady);
    v.addEventListener('canplay', onReady);
    // Never hang if neither event lands. Scales with the lead: a device whose seeks
    // genuinely take that long would otherwise get a premature release every time,
    // which both starts late and feeds a fictitious seek time back into the lead.
    startReadyTimer = setTimeout(release, Math.max(1200, lead));
  }

  function abortStart() {
    clearTimeout(startTimer);
    clearTimeout(startReadyTimer);
    starting = false;
  }

  // Whatever error survives a start IS this machine's real play() latency — it
  // varies with hardware, browser and how warm the buffer was. Measure it once per
  // start and feed most of it back, so each start lands closer than the last.
  function measureStartError() {
    const v = getVideo();
    if (!v || v.paused || !lastBeat || lastBeat.state !== 'playing') return;
    if (!startOnTime) return;        // buffering overran; this says nothing about latency

    const expected = lastBeat.pos + (Date.now() - lastBeat.hostT0) / 1000;
    const errMs    = (expected - v.currentTime) * 1000;   // positive = we are behind
    if (Math.abs(errMs) > 2000) return;                   // a seek intervened; ignore

    playLatency = Math.max(0, Math.min(600, playLatency + errMs * 0.6));
    console.log(`[Syncphony] start error ${errMs.toFixed(0)}ms → playLatency now ${playLatency.toFixed(0)}ms`);
    chrome.storage.local.set({ playLatency });
  }

  function waitForVideo(cb, retries = 20) {
    if (getVideo()) cb();
    else if (retries > 0) setTimeout(() => waitForVideo(cb, retries - 1), 500);
    else console.warn('[Syncphony] Could not find video element');
  }

  // ─── Message handler ──────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg) => {
    switch (msg.type) {
      case 'room_joined':
        role = msg.role;
        console.log('[Syncphony] Room joined as', role);
        showStatusBadge(role, true);
        if (role === 'admin') {
          waitForVideo(attachAdminListeners);
          reportVideo(true);   // tell the room what we are on, before any heartbeat
        } else {
          clearInterval(statusPoller);
          statusPoller = setInterval(reportStatus, 1000);
          reportStatus();
        }
        break;

      // What the room is playing, according to the host.
      case 'room_video':
        roomVideoId = msg.videoId || null;
        if (role === 'peer') {
          const ok = videoMatches();
          console.log('[Syncphony] Room video:', msg.videoId, ok ? '(match)' : '(MISMATCH)');
          if (!ok) { pause(); updateBadgeDrift(null, 'wrong video'); }
          reportStatus();   // the answer just changed — say so now, not in a second
        }
        break;
      case 'heartbeat':
        if (role === 'peer') applyHeartbeat(msg);
        break;
      case 'request_player_state':
        if (role === 'admin') reportPlayerState();
        break;
      case 'peer_count':
        updateBadgePeerCount(msg.count);
        break;
      // The room no longer exists. Drop everything and stop presenting as joined.
      case 'room_closed':
        console.log('[Syncphony] Room closed:', msg.reason);
        role = null;
        roomVideoId = null;
        reportedVideoId = null;
        clearInterval(statusPoller);
        lastReportedState = lastReportedReady = null;
        showStatusBadge(null, false);
        clearInterval(statePoller);
        clearTimeout(watchdogTimer);
        abortStart();
        releaseTrim();
        breachSince = 0;
        lastState   = null;
        lastBeat    = null;
        pause();
        break;

      // Host is missing but the room is still being held for them.
      case 'host_status':
        if (role === 'peer') {
          updateBadgeDrift(null, msg.present === false ? 'host gone…' : 'host back');
        }
        break;

      case 'connection_status':
        if (msg.status === 'disconnected') {
          showStatusBadge(null, false);
          clearInterval(statePoller);
          clearTimeout(watchdogTimer);
          abortStart();
          releaseTrim();
          breachSince = 0;
          clearInterval(statusPoller);
          lastReportedState = lastReportedReady = null;
          lastState = null;   // next heartbeat counts as a fresh transition
          lastBeat  = null;
          if (role === 'peer') pause();
        }
        break;
    }
  });

  // ─── Status badge ─────────────────────────────────────────────────────────
  function showStatusBadge(r, connected) {
    let badge = document.getElementById('syncphony-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'syncphony-badge';
      Object.assign(badge.style, {
        position: 'fixed', bottom: '24px', right: '24px', zIndex: '99999',
        background: 'rgba(15,15,20,0.92)', color: '#fff',
        fontFamily: 'system-ui, sans-serif', fontSize: '13px',
        padding: '10px 16px', borderRadius: '10px', display: 'flex',
        alignItems: 'center', gap: '8px',
        boxShadow: '0 2px 12px rgba(0,0,0,0.4)',
        pointerEvents: 'none', transition: 'opacity 0.3s',
      });
      document.body.appendChild(badge);
    }
    if (!connected) { badge.style.opacity = '0'; return; }
    const color = r === 'admin' ? '#f97316' : '#22c55e';
    const label = r === 'admin' ? 'Syncphony — Admin' : 'Syncphony — Listening';
    badge.innerHTML = `<span style="width:8px;height:8px;border-radius:50%;background:${color};display:inline-block;flex-shrink:0"></span> ${label} <span id="syncphony-peer-count" style="opacity:0.5;margin-left:4px"></span><span id="syncphony-drift" style="margin-left:6px;font-variant-numeric:tabular-nums;font-weight:600"></span>`;
    badge.style.opacity = '1';
  }

  // Live drift readout. Costs nothing meaningful: `delta` is already computed on
  // every heartbeat, and this only writes textContent on a position:fixed element —
  // no layout of the page behind it. Deliberately on-page rather than console.log,
  // which at 4/sec would pile up ~14k retained entries an hour in DevTools.
  function updateBadgeDrift(ms, label) {
    const el = document.getElementById('syncphony-drift');
    if (!el) return;
    if (label) { el.textContent = label; el.style.color = '#94a3b8'; return; }
    if (ms === null) { el.textContent = ''; return; }
    const a = Math.abs(ms);
    el.textContent  = `${ms > 0 ? '+' : ''}${ms.toFixed(0)}ms`;
    // 30ms is roughly where the ear starts hearing two sources instead of one.
    el.style.color  = a <= 30 ? '#22c55e' : a <= 80 ? '#f59e0b' : '#ef4444';
  }

  function updateBadgePeerCount(count) {
    const el = document.getElementById('syncphony-peer-count');
    if (el) el.textContent = count > 0 ? `· ${count} listener${count !== 1 ? 's' : ''}` : '';
  }

  // ─── Restore on tab reload ─────────────────────────────────────────────────
  chrome.runtime.sendMessage({ type: 'get_status' }, (status) => {
    if (chrome.runtime.lastError) return;
    if (!status || !status.connected) return;

    role = status.role;
    showStatusBadge(role, true);

    // room_video is a one-shot push, sent when the host reports. A content script
    // that loads AFTER that — a reload, or a navigation that reloads the document —
    // never sees it, and a null roomVideoId means "no opinion", so the listener
    // would sync happily to whatever it happened to be on. Pull it instead of
    // relying on having been present for the broadcast.
    if (status.roomVideo && status.roomVideo.videoId) {
      roomVideoId = status.roomVideo.videoId;
    }

    if (role === 'admin') {
      waitForVideo(attachAdminListeners);
    } else if (role === 'peer') {
      clearInterval(statusPoller);
      statusPoller = setInterval(reportStatus, 1000);
      if (!videoMatches()) { pause(); updateBadgeDrift(null, 'wrong video'); }
      reportStatus();
    }
    console.log('[Syncphony] Restored session as', role,
                roomVideoId ? `(room video ${roomVideoId}, ${videoMatches() ? 'match' : 'MISMATCH'})` : '');
  });

})();
