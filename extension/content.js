// ─── Syncphony Content Script ───────────────────────────────────────────────
// Controls the EXISTING YouTube player on the page directly —
// no hidden iframes, no secondary players, no 403 errors.

(function () {
  'use strict';

  let role          = null;
  let watchdogTimer = null;
  let nudgeTimer    = null;
  let statePoller   = null;

  const WATCHDOG_TIMEOUT = 600;
  const DRIFT_IGNORE     = 0.08;
  const DRIFT_NUDGE      = 0.50;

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
    chrome.runtime.sendMessage({ type: 'player_state', pos, state });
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
      pause();
    }, WATCHDOG_TIMEOUT);

    // `t` is server time; `clockOffset` (serverTime - ourLocalTime) comes from the
    // background worker's NTP handshake. Subtracting it puts `t` on our own clock,
    // so `elapsed` measures real staleness rather than our drift from the server.
    const { pos, state, t, clockOffset = 0 } = msg;
    const elapsed     = (Date.now() - (t - clockOffset)) / 1000;
    const expectedPos = pos + (state === 'playing' ? elapsed : 0);

    if (state === 'paused' || state === 'buffering') {
      pause();
      seekTo(pos);
      return;
    }

    const delta = expectedPos - getPos();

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
    badge.innerHTML = `<span style="width:8px;height:8px;border-radius:50%;background:${color};display:inline-block;flex-shrink:0"></span> ${label} <span id="syncphony-peer-count" style="opacity:0.5;margin-left:4px"></span>`;
    badge.style.opacity = '1';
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
