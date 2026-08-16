// ─── Syncphony Content Script ───────────────────────────────────────────────
// Controls the EXISTING YouTube player on the page directly —
// no hidden iframes, no secondary players, no 403 errors.

(function () {
  'use strict';

  let role          = null;
  let watchdogTimer = null;
  let nudgeTimer    = null;
  let statePoller   = null;
  let lastState       = null;
  let lastBeat        = null;
  let starting        = false;
  let startTimer      = null;
  let startReadyTimer = null;
  let startOnTime     = true;
  let playLatency     = 120;   // ms from play() to actual sound — measured per machine

  const WATCHDOG_TIMEOUT = 600;
  const DRIFT_IGNORE     = 0.08;
  const DRIFT_NUDGE      = 0.50;
  const START_LEAD       = 0.40;   // seconds of pre-buffer before a scheduled start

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
  function setRate(rate)   { const v = getVideo(); if (v) v.playbackRate = rate; }

  function reportPlayerState() {
    const state = getState();
    const pos   = getPos();
    if (state === null) return;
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
    statePoller = setInterval(reportPlayerState, 250);
  }

  function applyHeartbeat(msg) {
    const v = getVideo();
    if (!v) return;

    clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      console.log('[Syncphony] Watchdog fired — pausing');
      abortStart();
      pause();
    }, WATCHDOG_TIMEOUT);

    // `t` is server time; `clockOffset` (serverTime - ourLocalTime) comes from the
    // background worker's NTP handshake. Subtracting it puts `t` on our own clock,
    // so `hostT0` is the local-clock instant that `pos` describes.
    const { pos, state, t, clockOffset = 0 } = msg;
    const hostT0      = t - clockOffset;
    const expectedPos = pos + (state === 'playing' ? (Date.now() - hostT0) / 1000 : 0);

    lastBeat = { pos, state, hostT0 };

    const transitioned = state !== lastState;
    lastState = state;

    if (state === 'paused' || state === 'buffering') {
      abortStart();
      pause();
      seekTo(pos);
      updateBadgeDrift(null, state === 'buffering' ? 'buffering' : 'paused');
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
      armStart(pos, hostT0);
      updateBadgeDrift(null, 'starting…');
      return;
    }

    if (starting) return;   // a start is scheduled — don't fight it with corrections

    const delta = expectedPos - getPos();
    updateBadgeDrift(delta * 1000);

    if (Math.abs(delta) > DRIFT_NUDGE) {
      console.log('[Syncphony] Hard seek, delta:', delta.toFixed(3));
      seekTo(expectedPos);
      setTimeout(() => play(), 80);
    } else if (Math.abs(delta) > DRIFT_IGNORE) {
      setRate(delta > 0 ? 1.08 : 0.92);
      clearTimeout(nudgeTimer);
      nudgeTimer = setTimeout(() => setRate(1.0), 1500);
    } else {
      setRate(1.0);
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

    const targetPos = pos + (Date.now() - hostT0) / 1000 + START_LEAD;
    // Wall-clock instant the host itself reaches targetPos, pulled forward by how
    // long this machine takes to turn play() into audible sound.
    const startAt   = hostT0 + (targetPos - pos) * 1000 - playLatency;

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

      const wait  = startAt - Date.now();
      startOnTime = wait > 0;   // if buffering overran we started late — see measureStartError
      startTimer  = setTimeout(() => {
        play();
        starting = false;
        setTimeout(measureStartError, 900);
      }, Math.max(0, wait));
    };

    // Wait for the seek to actually land before trusting readyState — read straight
    // after seekTo() it still describes the position we just left, so an unbuffered
    // target would look ready and we'd release into a stall. YouTube streams via MSE,
    // so a seek outside the buffered range means a real segment fetch.
    function onReady() { if (v.readyState >= 3) release(); }

    v.addEventListener('seeked',  onReady);
    v.addEventListener('canplay', onReady);
    startReadyTimer = setTimeout(release, 1200);   // never hang if neither event lands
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
        if (role === 'admin') waitForVideo(attachAdminListeners);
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
      case 'connection_status':
        if (msg.status === 'disconnected') {
          showStatusBadge(null, false);
          clearInterval(statePoller);
          clearTimeout(watchdogTimer);
          abortStart();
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
    if (status && status.connected) {
      role = status.role;
      showStatusBadge(role, true);
      if (role === 'admin') waitForVideo(attachAdminListeners);
      console.log('[Syncphony] Restored session as', role);
    }
  });

})();
