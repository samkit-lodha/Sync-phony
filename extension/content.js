// ─── Syncphony Content Script ───────────────────────────────────────────────
// Controls the EXISTING YouTube player on the page directly —
// no hidden iframes, no secondary players, no 403 errors.

(function () {
  'use strict';

  // Refuse to run twice in one page.
  //
  // The manifest injects this script, and the worker ALSO injects it as a fallback
  // whenever a message to the tab fails. During a page load those two race, and
  // because the worker broadcasts ten times a second, a single load could leave
  // several copies running side by side — each with its own timers, its own
  // countdown, and its own pull-back request. Content scripts from one extension
  // share an isolated world per frame, so a flag on window is enough to see it.
  if (window.__syncphonyContentLoaded) {
    console.warn('[Syncphony] content script already running in this page — second copy stopping');
    return;
  }
  window.__syncphonyContentLoaded = true;

  let role          = null;
  let watchdogTimer = null;
  let statePoller   = null;
  let lastState       = null;
  let lastBeat        = null;
  let starting        = false;
  let startTimer      = null;
  let startReadyTimer = null;
  let startOnTime     = true;
  // Two regimes, two estimates. Starting a paused, buffered player takes a few tens
  // of ms; starting one that has just seeked into a freshly loaded video takes
  // hundreds, because the decoder is cold. Both are true, and averaging them into
  // one number is wrong for both: a single cold start would drag a warm estimate of
  // 15ms up to 150ms, and the next pause-play would then begin that far early, land
  // ahead, and drag it back. Each path measures and uses its own.
  let warmLatency     = 40;    // paused and buffered — what fastStart compensates
  let coldLatency     = 200;   // after a seek into new material — what armStart does
  let startWasWarm    = false; // which one the pending start belongs to
  let seekObserved    = 200;   // ms from seekTo() to the seek landing — measured too
  let trimming        = false; // currently leaning the rate to close an error
  let appliedRate     = 1;
  let breachSince     = 0;     // when the error first left SYNC_TARGET
  let lastResyncAt    = 0;
  let lastSeekAt      = 0;
  let lastDriftReport = 0;
  let reportedVideoId = null;   // last id this tab told the worker about (host)
  let reportedTitle   = null;   // ...and the title that went with it
  let roomSync        = null;   // the room's readiness, as the host sees it
  let cancelAutoplayUntil = 0;  // window in which the next play is YouTube's, not ours
  let roomVideoId     = null;   // what the host says the room is playing (listener)
  let lastHref        = '';
  let lastKnownVideoId = null;   // last id we could positively identify
  let lastVideoEl      = null;   // and the element it belonged to
  let autoFollow       = true;   // mirrored from the worker; session state
  let lastHostState    = null;
  let countdownTimer   = null;
  let countdownEndsAt  = 0;
  let suppressUntil    = 0;      // while the worker is already moving us
  let forceStatusReport = false;

  const PULLBACK_DELAY = 5000;
  let lastReportedState = null;
  let lastReportedReady = null;
  let lastClockConfident = true;   // updated from each heartbeat
  let lastHeartbeatAt = 0;
  let statusPoller    = null;
  let wasMismatched   = false;
  let livenessTimer   = null;
  let seekSettleUntil = 0;
  let startSettleUntil = 0;

  // Deliberately patient. Chrome throttles timers in a backgrounded tab to roughly
  // once a second, so a host who switches to another app starves the heartbeat below
  // any tighter threshold — and every listener pauses, then restarts when they come
  // back. That is a normal thing for a performer to do, and it made the room stutter
  // every time.
  //
  // 600ms was chosen when this was the only way to notice a host had gone. It no
  // longer is: the server sends host_status the instant the socket drops, and the
  // host reports off-video when it navigates away. This is now the backstop for the
  // remaining case — connected, but not reporting — and can afford to wait.
  const WATCHDOG_TIMEOUT = 2000;   // floor
  const WATCHDOG_MAX     = 9000;   // ceiling — beyond this the host really has gone
  const BEAT_GAPS_KEPT   = 12;
  // The sampling rate of the whole loop. Every correction waits at least one of
  // these to notice anything, so it sets the floor on detection latency. On a LAN
  // the extra traffic is nothing — 10/sec/listener of ~80 bytes.
  const HEARTBEAT_MS     = 100;
  // How often this listener tells the host how it is doing. Only the host sees it,
  // and at one message every two seconds it costs nothing next to the heartbeat
  // stream already flowing the other way.
  const DRIFT_REPORT_MS  = 2000;
  // The lead cannot be a constant. A start is released only once the seek has
  // landed, and sound only arrives coldLatency after that — so if the lead is
  // shorter than seek + coldLatency, play() is necessarily called after the instant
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
  // exists to read, and the estimate converges to less than the truth, start after
  // start — it never learns the latency it is there to cancel.
  const START_MEASURE   = 700;
  // A start needs no seek if we are already sitting where the host is resuming
  // from. These bound "already there" and "the moment has not yet passed".
  const FAST_START_TOL  = 0.25;   // seconds of position error we can simply play into
  // How late we will still take the fast path. It has to be small enough that the
  // resulting error can be TRIMMED away, because a trim is inaudible and a seek is
  // not. At 400ms a listener with a high play latency was accepted at ~300ms behind
  // — past SEEK_AT — so it started late and then paid for an audible seek to fix it,
  // when falling back to armStart would have scheduled the start properly.
  const FAST_START_LATE = 120;

  // This machine's play() latency is a hardware/browser property, not a session
  // one — carry it across reloads so the first start of a performance is already
  // calibrated from the last.
  chrome.storage.local.get(['warmLatency', 'coldLatency'], d => {
    if (typeof d.warmLatency === 'number') warmLatency = d.warmLatency;
    if (typeof d.coldLatency === 'number') coldLatency = d.coldLatency;
    // The old single estimate is deliberately NOT carried over. It was measured
    // across both regimes and belongs to neither, so seeding from it means
    // converging away from a wrong answer rather than towards a right one from a
    // sensible default. Two or three starts either way, and the default is honest.
  });

  // Every call to the worker goes through here.
  //
  // Reloading an extension does not re-inject content scripts into open tabs: the
  // old script keeps running against a chrome.runtime that no longer exists, and
  // every call throws "Extension context invalidated". This is not only a
  // development annoyance — Chrome updates extensions in the background, so it
  // happens to real users mid-session. Unhandled, the script went on throwing on a
  // timer forever while its badge still claimed to be hosting a room.
  let orphaned = false;

  function sendToWorker(msg, cb) {
    if (orphaned) return;
    try {
      if (cb) chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) return;   // reading it suppresses the console noise
        cb(res);
      });
      else chrome.runtime.sendMessage(msg, () => void chrome.runtime.lastError);
    } catch (e) {
      if (/context invalidated|Extension context/i.test(e && e.message || '')) becomeOrphan();
      else console.warn('[Syncphony] worker call failed:', e && e.message);
    }
  }

  // Stop cleanly rather than throwing on a timer for the rest of the page's life,
  // and say what happened — the fix is a page reload, which nobody guesses.
  function becomeOrphan() {
    if (orphaned) return;
    orphaned = true;
    console.warn('[Syncphony] Extension was reloaded or updated — this page needs refreshing');
    role = null;
    clearInterval(statePoller);
    clearInterval(statusPoller);
    clearInterval(livenessTimer);
    clearTimeout(watchdogTimer);
    abortStart();
    releaseTrim();
    pause();
    showStatusBadge(null, false);
    showOrphanNotice();
  }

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
    if (state !== lastReportedState) {
      console.log('[Syncphony] state →', state, ready ? '(ready)' : '(not ready)');
    }
    lastDriftReport   = now;
    lastReportedState = state;
    lastReportedReady = ready;
    try {
      sendToWorker({ type: 'drift_report', ms, state, ready });
    } catch (e) {
      // Most often "Extension context invalidated": this script was left behind by
      // an extension reload and the tab has not been reloaded since. Nothing it can
      // do, but silence here looks exactly like a listener that stopped caring.
      console.warn('[Syncphony] could not report:', e && e.message);
    }
  }

  // Before the host starts anything there are no heartbeats to hang a report on, and
  // that is exactly the moment the host most wants the roster — everyone loading a
  // new piece, nobody playing yet. Report our own state on a timer instead, and step
  // aside as soon as heartbeats are driving us.
  function reportStatus() {
    if (role !== 'peer') return;
    const forced = forceStatusReport;
    forceStatusReport = false;
    if (!forced && Date.now() - lastHeartbeatAt < 1000) return;   // heartbeats have it covered
    const v = getVideo();
    let state;
    // On YouTube but not on a video at all — home, search, a channel page. That is
    // not the same as being on the WRONG video, and the host needs to tell them
    // apart: one is a listener who wandered off, the other is one who is genuinely
    // out of sync with the room.
    if (!currentVideoId())      state = autoFollow ? 'off-video' : 'left-deliberately';
    else if (!videoMatches())   state = autoFollow ? 'wrong-video' : 'left-deliberately';
    else if (!v)                state = 'loading';
    else if (!lastClockConfident) state = 'syncing';
    else if (v.readyState >= 3) state = 'ready';
    else                        state = 'loading';
    reportDrift(null, state);
    evaluateFollow();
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
  // The URL is the obvious source and the wrong one on its own. Navigating away from
  // a watch page can leave YouTube playing the same video in its MINIPLAYER: the
  // address bar no longer names a video, but the player element is still there and
  // still producing sound. Trusting the URL alone made a host in the miniplayer
  // report "off-video" and stall the whole room while its own audio played on.
  function idFromUrl(href) {
    try {
      const u = new URL(href, location.origin);
      const v = u.searchParams.get('v');
      if (v) return v;
      // youtu.be/<id> and /embed/<id>
      if (/^(youtu\.be)$/.test(u.hostname)) return u.pathname.slice(1) || null;
      const m = u.pathname.match(/^\/embed\/([A-Za-z0-9_-]{11})/);
      return m ? m[1] : null;
    } catch { return null; }
  }

  // Closing the miniplayer does not remove the video element: YouTube leaves it in
  // the DOM, paused and hidden. So the existence of an element says nothing about
  // whether the host is still watching anything, and only whether it is actually on
  // screen tells the two apart.
  function playerShowing() {
    const v = getVideo();
    if (!v) return false;
    const st = getComputedStyle(v);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    const r = v.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }

  function currentVideoId() {
    const v = getVideo();

    const fromUrl = idFromUrl(location.href);
    if (fromUrl) { lastKnownVideoId = fromUrl; lastVideoEl = v; return fromUrl; }

    // No id in the URL. If this is the SAME element we last identified, playback has
    // simply carried on: YouTube moves the existing player into the miniplayer rather
    // than building a new one, which is exactly why the sound never breaks. Element
    // identity says "this is the same playback" far more reliably than any markup.
    if (v && v === lastVideoEl && lastKnownVideoId) {
      // Still making sound — unambiguous, and not dependent on layout, which a
      // background tab reports unreliably.
      if (!v.paused) return lastKnownVideoId;
      // Paused: on screen means the miniplayer is open and merely paused; hidden
      // means it was closed and the element is just left over.
      if (playerShowing()) return lastKnownVideoId;
      return null;
    }

    // Otherwise ask the player that owns THIS video element — never the document at
    // large. A YouTube home page is full of preview players and recommendation
    // links, so taking the first title link on the page reported a recommended video
    // as the room's, and auto-follow sent every listener to it.
    const player = v && v.closest
      ? v.closest('#movie_player, .html5-video-player, ytd-miniplayer')
      : null;
    const link = player && player.querySelector('.ytp-title-link[href]');
    const scraped = link ? idFromUrl(link.href) : null;
    if (scraped) { lastKnownVideoId = scraped; lastVideoEl = v; return scraped; }

    // A video is playing but nothing will say which. Worth knowing about rather than
    // guessing: guessing wrong either stalls the room or sends it to the wrong video.
    if (v && !v.paused && v.duration > 0) {
      console.warn('[Syncphony] A video is playing but its id could not be read — ' +
                   'YouTube markup may have changed');
    }
    return null;
  }

  function currentVideoTitle() {
    const el = document.querySelector('#title h1 yt-formatted-string') ||
               document.querySelector('h1.ytd-watch-metadata');
    const t  = el && el.textContent.trim();
    if (t) return t;
    return document.title.replace(/\s*-\s*YouTube$/, '').trim() || null;
  }

  // The id and the title do not arrive together. YouTube updates the URL first and
  // the page title a few hundred ms later, so reporting both at the moment the URL
  // changes pairs the new id with the PREVIOUS video's title — and then, having
  // recorded the id as sent, never corrects it.
  //
  // The id is what sync depends on, so it still goes out immediately. The title is
  // cosmetic and allowed to catch up: a change in EITHER is worth re-reporting, and
  // a short burst of re-checks after a navigation gives the title time to settle.
  // `suppressHold` is for the one case where the video id changes as far as this
  // tab is concerned but nothing about the room did: taking over as host. A listener
  // has never called this, so its reportedVideoId is null, and without the flag
  // becoming host looks exactly like navigating to a new video — the room gets held
  // and every listener is restarted for no reason. A host who had held the role
  // before still had the id recorded, which is why handing back was seamless and
  // handing to a newcomer was not.
  function reportVideo(force, opts) {
    const id = currentVideoId();
    if (!id) return;
    const title = currentVideoTitle();
    if (!force && id === reportedVideoId && title === reportedTitle) return;

    // A new video, and YouTube is about to start playing it. Listeners have not
    // even been told what it is yet, let alone loaded it, so starting now
    // guarantees the room begins out of sync. Hold, and let the host start when
    // the roster says everyone is with them.
    if (role === 'admin' && id !== reportedVideoId && !(opts && opts.suppressHold)) {
      cancelAutoplayUntil = Date.now() + 4000;
      pause();
    }

    reportedVideoId = id;
    reportedTitle   = title;
    console.log('[Syncphony] Host video:', id, title);
    sendToWorker({ type: 'video_changed', videoId: id, title });
  }

  function scheduleVideoRecheck() {
    [300, 900, 2000].forEach(d => setTimeout(() => { if (role === 'admin') reportVideo(); }, d));
  }

  // YouTube is a single-page app — navigating to another video never reloads the
  // document, so a change has to be watched for rather than waited on. The event is
  // the fast path; the href check in the state poller is the backstop for when
  // YouTube renames it or stops firing it.
  document.addEventListener('visibilitychange', () => {
    if (role === 'admin') reportPlayerState();
  });

  document.addEventListener('yt-navigate-finish', () => {
    // Coming back to a watch page inside the SPA never reloads the document, so
    // nothing re-runs the init. Pick the session back up by hand.
    if (!role && currentVideoId()) { setTimeout(restoreSession, 300); return; }
    if (role === 'admin') { scheduleVideoRecheck(); return; }
    if (role !== 'peer') return;
    // A listener navigating — Back, or opening something else — has just changed
    // whether it still matches the room. Reflect that immediately rather than
    // waiting for the next heartbeat, and re-assert the badge, which does not
    // reliably survive YouTube swapping the page around it.
    setTimeout(() => {
      showStatusBadge(role, true);
      if (autoFollow && !wasMismatched) {
        if (!currentVideoId() || !videoMatches()) pause();
      }
      if (!currentVideoId())    updateBadgeDrift(null, 'not on a video');
      else if (!videoMatches()) updateBadgeDrift(null, 'wrong video');
      // Report now rather than on the next tick. This used to be done by zeroing
      // lastHeartbeatAt, which reportStatus reads as "no heartbeats recently" — but
      // so does evaluateFollow, to decide whether the host is still there. Faking a
      // dead host to force a status report cancelled the countdown it was about to
      // start, so the two are no longer sharing one lie.
      forceStatusReport = true;
      reportStatus();
    }, 300);
  });

  // Whether to start pulling this listener back to the room's video.
  //
  // Only ever a countdown, never an immediate yank: the listener may have navigated
  // on purpose and is about to say so. Joining and host-driven switches are handled
  // elsewhere and ARE immediate, because neither interrupts a decision in progress.
  function evaluateFollow() {
    const why =
      (role !== 'peer')              ? 'not a listener' :
      (!autoFollow)                  ? 'following is off' :
      (videoMatches())               ? 'already on the room video' :
      (lastHostState !== 'playing')  ? `host is ${lastHostState || 'silent'}` :
      (Date.now() - lastHeartbeatAt > 3000) ? 'no recent heartbeat' :
      (Date.now() < suppressUntil)   ? 'a move is already under way' : null;

    if (why) {
      if (why !== 'already on the room video' && !countdownTimer) {
        console.log('[Syncphony] no pull-back countdown —', why);
      }
      if (why !== 'a move is already under way') cancelCountdown();
      return;
    }
    startCountdown();
  }

  function startCountdown() {
    if (countdownTimer) return;                       // already running
    countdownEndsAt = Date.now() + PULLBACK_DELAY;
    const tick = () => {
      const left = Math.max(0, Math.ceil((countdownEndsAt - Date.now()) / 1000));
      showFollowToast(left);
      if (Date.now() >= countdownEndsAt) {
        cancelCountdown();
        sendToWorker({ type: 'pullback_due' });
      }
    };
    tick();
    countdownTimer = setInterval(tick, 250);
  }

  function cancelCountdown() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = null;
    hideFollowToast();
  }

  // "Stay here" — the consent we could not ask for in advance, captured at the only
  // moment the listener actually knows the answer.
  function stayHere() {
    cancelCountdown();
    autoFollow = false;
    sendToWorker({ type: 'set_auto_follow', value: false, reason: 'stay-here' });
    renderBadgeToggle();
    reportStatus();
  }

  // A listener has no business syncing to a position in something it is not playing.
  function videoMatches() {
    if (!roomVideoId) return true;   // host has not said yet — do not block on it
    return currentVideoId() === roomVideoId;
  }

  function reportPlayerState() {
    if (location.href !== lastHref) {
      lastHref = location.href;
      reportVideo();            // the id, at once — sync depends on it
      scheduleVideoRecheck();   // the title, once YouTube has caught up
    }

    // No video here — the host navigated to YouTube's home page, a channel, search.
    // Report that rather than falling silent. Silence is indistinguishable from a
    // crash, a dead network or a killed server, so every listener is left guessing
    // while their video quietly stops for no stated reason.
    const state = getState();
    if (state === null || !currentVideoId()) {
      sendToWorker({ type: 'player_state', pos: 0, state: 'off-video', localT: Date.now() });
      updateBadgeDrift(null, 'not on a video — room paused');
      return;
    }

    const pos = getPos();
    // Stamp the clock at the same instant we read the position. The hop to the
    // background worker is async, so timestamping there would attribute the
    // messaging delay to playback and report a position slightly in the past.
    // Chrome throttles timers in a hidden tab, and how hard is not a fixed number:
    // it is worse on battery and worse the longer the tab has been hidden. Rather
    // than keep guessing a watchdog value that covers the worst case, say plainly
    // that heartbeats are about to be sparse and let listeners be patient on purpose.
    sendToWorker({ type: 'player_state', pos, state, localT: Date.now(), hidden: document.hidden });
    updateAdminBadge();   // "press play" has to appear and clear with the player
  }

  function attachAdminListeners() {
    const v = getVideo();
    if (!v) { setTimeout(attachAdminListeners, 500); return; }

    // Called on join, on becoming host, and after navigation, so the element
    // listeners are bound once per element while the poller is always refreshed.
    // Binding twice reports every event twice.
    if (v.__syncphonyAdminBound) {
      clearInterval(statePoller);
      statePoller = setInterval(reportPlayerState, HEARTBEAT_MS);
      return;
    }
    v.__syncphonyAdminBound = true;
    console.log('[Syncphony] Admin listeners attached to video element');
    ['play', 'pause', 'seeking', 'waiting', 'canplay'].forEach(evt => {
      v.addEventListener(evt, reportPlayerState);
    });

    // Cancel exactly one play — the automatic one that follows a video change — and
    // nothing after it. Repeatedly pausing until the room is ready would hold the
    // host's own play button down, which is the trap the listener side already fell
    // into. The host's second press is theirs, ready or not; the badge has told them
    // where the room stands and starting early is a legitimate choice.
    v.addEventListener('play', () => {
      if (role !== 'admin' || !cancelAutoplayUntil) return;
      if (Date.now() > cancelAutoplayUntil) { cancelAutoplayUntil = 0; return; }
      cancelAutoplayUntil = 0;
      console.log('[Syncphony] Holding the new video until the room is ready');
      pause();
      updateAdminBadge();
    });
    clearInterval(statePoller);
    statePoller = setInterval(reportPlayerState, HEARTBEAT_MS);
  }

  function applyHeartbeat(msg) {
    // Recorded before any early return: a heartbeat arrived, and whether we act on
    // it is a separate question from whether the host is alive and what it is doing.
    lastHostState   = msg.state || null;

    const v = getVideo();
    if (!v) { lastHeartbeatAt = Date.now(); return; }

    clearTimeout(watchdogTimer);
    const beatAt = Date.now();
    // "The host has stopped" means much slower than the host's OWN current rate —
    // not slower than some number chosen in advance.
    //
    // Chrome throttles a backgrounded tab, but by how much is not a constant: it
    // depends on battery, on how long the tab has been hidden, and on which signal
    // Chrome decides applies. Two fixed guesses were wrong in turn, and document.hidden
    // does not even become true when the user switches to another APPLICATION — only
    // when the tab is not the active one. So stop predicting it and measure it.
    if (lastHeartbeatAt) {
      beatGaps.push(beatAt - lastHeartbeatAt);
      if (beatGaps.length > BEAT_GAPS_KEPT) beatGaps.shift();
    }
    lastHeartbeatAt = beatAt;

    const worstGap = beatGaps.length ? Math.max(...beatGaps) : 0;
    const patience = Math.min(WATCHDOG_MAX, Math.max(WATCHDOG_TIMEOUT, worstGap * 3));
    watchdogTimer = setTimeout(() => {
      console.log(`[Syncphony] Watchdog fired — no heartbeat for ${Date.now() - beatAt}ms ` +
                  `(patience ${Math.round(patience)}ms, recent worst gap ${worstGap}ms) — pausing`);
      abortStart();
      releaseTrim();
      pause();
      // Say why. Without this the video simply stops while the badge goes on
      // reporting a drift figure from before the host went away.
      updateBadgeDrift(null, 'host stopped');
      reportDrift(null, 'host-quiet');
    }, patience);

    // Right timeline, wrong piece. Seeking this video to the host's position would
    // be actively wrong rather than merely useless, so refuse and say so.
    if (!videoMatches()) {
      abortStart();
      releaseTrim();
      breachSince = 0;
      // Once, on arriving — never on every heartbeat. Pausing ten times a second
      // held the listener's play button down so no other video could be played at
      // all, which is not "showing them they are out of sync", it is breaking their
      // browser. And if they have opted out, their player is not ours to touch.
      if (autoFollow && !wasMismatched) pause();
      wasMismatched = true;
      updateBadgeDrift(null, autoFollow ? 'wrong video' : 'browsing');
      reportDrift(null, autoFollow ? 'wrong-video' : 'left-deliberately');
      evaluateFollow();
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

    if (justDemoted) { justDemoted = false; lastState = state; }

    const transitioned = state !== lastState;
    lastState = state;

    // The host is on YouTube but not on a video. Distinct from the host pausing,
    // and distinct again from the host going silent.
    if (state === 'off-video') {
      abortStart();
      releaseTrim();
      breachSince = 0;
      pause();
      updateBadgeDrift(null, 'host left the video');
      reportDrift(null, 'host-off-video');
      return;
    }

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
      // Try to start without moving first. armStart is a resync tool, and pausing
      // and resuming is not a resync — see the note on fastStart.
      if (!fastStart(pos, hostT0)) armStart(pos, hostT0);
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
  // The common start costs nothing but waiting for the right instant.
  //
  // When the host pauses and plays again, nobody moved: every listener is sitting
  // on the same frame the host is about to resume from, with that frame buffered.
  // Nothing needs finding. Running the full scheduled start there — pre-buffer
  // ahead, seek, wait for the seek to land, release — spends 400-900ms and throws
  // away the buffer we were already sitting on, to arrive at a position we had not
  // left. armStart exists for listeners that are genuinely somewhere else: joining,
  // returning from another video, following a host seek, recovering from real drift.
  //
  // So: if we are already within a frame or two of where the host is resuming, just
  // schedule play() for the instant the host's position reaches ours. The only wait
  // left is this machine's own play latency, which is measured and compensated.
  function fastStart(pos, hostT0) {
    const v = getVideo();
    if (!v) return false;

    const myPos = getPos();
    const delta = myPos - pos;                 // seconds we sit ahead of the resume point
    if (Math.abs(delta) > FAST_START_TOL) return false;   // genuinely elsewhere
    // HAVE_FUTURE_DATA. Without it, play() stalls and we would have been better off
    // pre-buffering after all.
    if (v.readyState < 3) return false;

    // The wall-clock instant the host's position reaches ours, pulled forward by
    // how long this machine takes to turn play() into sound.
    const startAt = hostT0 + delta * 1000 - warmLatency;
    const wait    = startAt - Date.now();
    // Too late to hit it — schedule a proper start rather than begin behind.
    if (wait < -FAST_START_LATE) return false;

    abortStart();
    starting     = true;
    startWasWarm = true;
    startOnTime  = wait > -50;   // near enough for the residual to mean latency
    startTimer  = setTimeout(() => {
      play();
      starting = false;
      startSettleUntil = Date.now() + START_MEASURE;
      setTimeout(measureStartError, START_MEASURE);
    }, Math.max(0, wait));

    console.log(`[Syncphony] Fast start in ${Math.max(0, Math.round(wait))}ms ` +
                `(${Math.round(delta * 1000)}ms from the resume point, no seek)`);
    return true;
  }

  function armStart(pos, hostT0) {
    const v = getVideo();
    if (!v) return;

    abortStart();
    starting     = true;
    startWasWarm = false;
    v.pause();

    // Bounded, and deliberately NOT fed by seekObserved. The start seeks AHEAD into
    // territory that is not buffered yet, so the further ahead it aims, the longer
    // that seek takes — feeding that measurement back into the lead makes every
    // start aim further than the last, which makes it slower still. On a player
    // whose seek cost is independent of distance the loop is invisible; on MSE,
    // where cost grows with distance, it runs away and every start rebuffers.
    // coldLatency is bounded and does not depend on how far we seek, so it is safe.
    const lead      = Math.min(MAX_START_LEAD,
                               Math.max(MIN_START_LEAD, coldLatency + LEAD_MARGIN));
    const targetPos = pos + (Date.now() - hostT0) / 1000 + lead / 1000;
    // Wall-clock instant the host itself reaches targetPos, pulled forward by how
    // long this machine takes to turn play() into audible sound.
    const startAt   = hostT0 + (targetPos - pos) * 1000 - coldLatency;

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

    // Whatever the start left behind, trim it out rather than banking it.
    //
    // SYNC_TARGET is 30ms, so a start that lands at 24ms is inside the deadband and
    // the loop leaves it alone — for the rest of the piece. Landing badly used to
    // get you corrected down to SYNC_RELEASE; landing well did not, which made a
    // better start sound worse. Measure first, since that reading IS this machine's
    // play latency, then polish: the trim that removes 24ms is inaudible, so there
    // is no reason to keep it.
    const polish = () => { trimming = true; breachSince = 0; };

    if (!startOnTime) { polish(); return; }   // says nothing about latency, but still fix it

    const expected = lastBeat.pos + (Date.now() - lastBeat.hostT0) / 1000;
    const errMs    = (expected - v.currentTime) * 1000;   // positive = we are behind
    if (Math.abs(errMs) > 2000) return;                   // a seek intervened; ignore

    // Credited to the regime it came from, never mixed.
    if (startWasWarm) {
      warmLatency = Math.max(0, Math.min(400, warmLatency + errMs * 0.6));
      chrome.storage.local.set({ warmLatency });
    } else {
      coldLatency = Math.max(0, Math.min(900, coldLatency + errMs * 0.6));
      chrome.storage.local.set({ coldLatency });
    }
    console.log(`[Syncphony] start error ${errMs.toFixed(0)}ms → ` +
                `${startWasWarm ? 'warm' : 'cold'} latency now ` +
                `${(startWasWarm ? warmLatency : coldLatency).toFixed(0)}ms`);
    polish();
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
        startLivenessWatch();
        if (role === 'admin') {
          waitForVideo(attachAdminListeners);
          reportVideo(true);   // tell the room what we are on, before any heartbeat
        } else {
          clearInterval(statusPoller);
          statusPoller = setInterval(reportStatus, 1000);
          reportStatus();
        }
        break;

      // The worker is about to move this tab. It is briefly still on the wrong
      // video, and without this it would flash a countdown for a move already
      // under way.
      case 'follow_starting':
        suppressUntil = Date.now() + 8000;
        cancelCountdown();
        break;

      case 'follow_mode':
        autoFollow = msg.autoFollow !== false;
        renderBadgeToggle();
        if (!autoFollow) cancelCountdown();
        if (msg.reason === 'gave-up') {
          showOrphanStyleNotice('You keep leaving — follow is off. Re-check to rejoin.');
        }
        reportStatus();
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

      // The room is swapping hosts. Heartbeats stop for a moment while it lands, so
      // hold position rather than letting the watchdog pause perfectly good audio.
      case 'host_changing':
        clearTimeout(watchdogTimer);
        watchdogTimer = setTimeout(() => {
          abortStart(); releaseTrim(); pause();
          updateBadgeDrift(null, 'host stopped');
        }, 2500);
        break;

      case 'role_changed':
        hideClaimOffer();
        beatGaps = [];   // a new host reports at its own rate; learn it afresh
        if (msg.becameHost)   becomeHost();
        else if (msg.wasHost) becomeListener();
        else showNotice(`${msg.hostId} is now the host.`);
        break;

      case 'host_offer':
        showHostOffer(msg.fromId, msg.expiresIn || 15000);
        break;

      case 'host_offer_cancelled':
        hideHostOffer();
        break;

      // Only the host is sent this.
      case 'room_sync':
        roomSync = msg;
        updateAdminBadge();
        break;
      // The room no longer exists. Drop everything and stop presenting as joined.
      case 'room_closed':
        console.log('[Syncphony] Room closed:', msg.reason);
        hideClaimOffer();
        hideHostOffer();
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
        if (role !== 'peer') break;
        if (msg.present === false) {
          // Pause where we are. The server no longer invents a position to seek to,
          // so whoever takes the room over resumes it where it actually was.
          abortStart();
          releaseTrim();
          pause();
          updateBadgeDrift(null, 'host gone…');
          showClaimOffer(msg.graceMs || 30000);
        } else {
          hideClaimOffer();
          updateBadgeDrift(null, 'host back');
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

  // Whether our own session is still alive is a question with an authoritative
  // answer, so ASK, rather than inferring it from silence.
  //
  // Inferring was wrong in a way that took a while to see: the worker only speaks to
  // this tab when it has something to relay, so it goes quiet whenever the HOST goes
  // quiet — navigating away, pausing at a red light, anything. A listener would then
  // decide its own extension had died and tear itself down, while sitting on a
  // perfectly healthy connection. Nothing revived it either, since the listener had
  // not navigated and no page load was coming.
  const LIVENESS_CHECK_MS = 3000;

  function startLivenessWatch() {
    clearInterval(livenessTimer);
    livenessTimer = setInterval(() => {
      if (orphaned) return;
      try {
        chrome.runtime.sendMessage({ type: 'get_status' }, (status) => {
          // An unreachable worker (terminated, or this script orphaned by an
          // extension reload) surfaces here as lastError.
          if (chrome.runtime.lastError) return dropSession('extension unreachable');
          if (!status || !status.connected) return dropSession('worker reports disconnected');
          // Connected but we lost our role — revive rather than sit there inert.
          if (!role && status.role) restoreSession();
        });
      } catch { becomeOrphan(); }
    }, LIVENESS_CHECK_MS);
  }

  function dropSession(why) {
    if (!role) return;
    console.warn('[Syncphony] Dropping session —', why);
    role = null;
    clearInterval(statusPoller);
    clearTimeout(watchdogTimer);
    abortStart();
    releaseTrim();
    pause();
    showStatusBadge(null, false);
  }

  function showFollowToast(seconds) {
    let el = document.getElementById('syncphony-follow-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'syncphony-follow-toast';
      Object.assign(el.style, {
        position: 'fixed', bottom: '74px', right: '24px', zIndex: '99999',
        background: 'rgba(15,15,20,0.96)', color: '#fff',
        fontFamily: 'system-ui, sans-serif', fontSize: '13px',
        padding: '10px 14px', borderRadius: '10px', display: 'flex',
        alignItems: 'center', gap: '10px', pointerEvents: 'auto',
        boxShadow: '0 2px 12px rgba(0,0,0,0.45)',
        border: '1px solid rgba(249,115,22,0.5)',
      });
      const text = document.createElement('span');
      text.id = 'syncphony-follow-text';
      const btn = document.createElement('button');
      btn.textContent = 'Stay here';
      Object.assign(btn.style, {
        background: 'transparent', border: '1px solid #f97316', color: '#f97316',
        borderRadius: '6px', padding: '4px 10px', fontSize: '12px',
        cursor: 'pointer', fontFamily: 'inherit',
      });
      btn.addEventListener('click', stayHere);
      el.append(text, btn);
      document.body.appendChild(el);
    }
    const t = document.getElementById('syncphony-follow-text');
    if (t) t.textContent = `Returning to the room's video in ${seconds}…`;
  }

  function hideFollowToast() {
    const el = document.getElementById('syncphony-follow-toast');
    if (el) el.remove();
  }

  function showOrphanNotice() {
    let el = document.getElementById('syncphony-orphan');
    if (el) return;
    el = document.createElement('div');
    el.id = 'syncphony-orphan';
    Object.assign(el.style, {
      position: 'fixed', bottom: '24px', right: '24px', zIndex: '99999',
      background: 'rgba(120,20,20,0.95)', color: '#fff',
      fontFamily: 'system-ui, sans-serif', fontSize: '13px',
      padding: '10px 14px', borderRadius: '10px', maxWidth: '260px',
      boxShadow: '0 2px 12px rgba(0,0,0,0.4)', lineHeight: '1.45',
    });
    el.textContent = 'Syncphony was updated — reload this page to rejoin.';
    document.body.appendChild(el);
  }

  // ─── Switching role mid-session ───────────────────────────────────────────
  // Everything in this file hangs off `role`, and until now it was set once at
  // connect. Handing the room over means both sides change what they are while
  // playback continues, so each direction has to tear down the machinery of the
  // role it is leaving and stand up the machinery of the one it is joining.
  function becomeHost() {
    console.log('[Syncphony] We are now the host');
    role = 'admin';

    clearInterval(statusPoller); statusPoller = null;   // listener reporting
    cancelCountdown();
    abortStart();
    releaseTrim();
    clearTimeout(watchdogTimer);
    breachSince = 0;
    wasMismatched = false;
    lastState = null;
    lastBeat  = null;
    adminBadgeText = null;

    showStatusBadge(role, true);
    waitForVideo(attachAdminListeners);
    // Declare the room's video, but do NOT treat taking over as a video change:
    // we are already playing exactly what the room is playing, in sync with it.
    reportVideo(true, { suppressHold: true });
    showNotice('You are now the host — the room follows your playback.');
  }

  function becomeListener() {
    console.log('[Syncphony] We are now a listener');
    role = 'peer';

    clearInterval(statePoller); statePoller = null;    // stop driving the room
    adminBadgeText = null;
    // We were setting the room's position a moment ago, so we are already exactly
    // where it is. Adopting the first heartbeat's state rather than treating it as
    // a fresh transition avoids pre-buffering and restarting audio that is correct.
    justDemoted = true;

    showStatusBadge(role, true);
    renderBadgeToggle();
    clearInterval(statusPoller);
    statusPoller = setInterval(reportStatus, 1000);
    reportStatus();
  }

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
    badge.innerHTML = `<span style="width:8px;height:8px;border-radius:50%;background:${color};display:inline-block;flex-shrink:0"></span> ${label} <span id="syncphony-peer-count" style="opacity:0.5;margin-left:4px"></span><span id="syncphony-drift" style="margin-left:6px;font-variant-numeric:tabular-nums;font-weight:600"></span><span id="syncphony-follow-toggle"></span>`;
    badge.style.opacity = '1';
    renderBadgeToggle();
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

  // The toggle lives on the badge as well as in the popup: it is the control a
  // listener reaches for most, and making them open the popup every time they want
  // to look something up is the friction this whole feature exists to remove.
  //
  // Only this element takes pointer events. The badge itself stays click-through so
  // it can never swallow a click meant for the player behind it.
  function renderBadgeToggle() {
    const host = document.getElementById('syncphony-follow-toggle');
    if (!host) return;
    if (role !== 'peer') { host.textContent = ''; return; }

    host.textContent = '';
    const btn = document.createElement('span');
    btn.textContent = autoFollow ? '🔒 following' : '🔓 browsing';
    btn.title = autoFollow
      ? "You will be returned to the room's video. Click to browse freely."
      : "Click to rejoin the room's video.";
    Object.assign(btn.style, {
      marginLeft: '8px', paddingLeft: '8px', cursor: 'pointer',
      pointerEvents: 'auto', opacity: '0.85', fontSize: '12px',
      borderLeft: '1px solid rgba(255,255,255,0.18)',
    });
    btn.addEventListener('click', () => {
      const next = !autoFollow;
      autoFollow = next;
      sendToWorker({ type: 'set_auto_follow', value: next, reason: 'badge' });
      renderBadgeToggle();
      if (!next) cancelCountdown();
      reportStatus();
    });
    host.appendChild(btn);
  }

  // The room is going to close unless somebody takes it. Nobody has the popup open
  // at that moment — they are watching a video — so this has to be on the page, for
  // the same reason the nomination offer is.
  let claimTimer = null;

  function showClaimOffer(graceMs) {
    if (document.getElementById('syncphony-claim')) return;
    if (!isReady()) return;   // the server would refuse us anyway, and say so unhelpfully

    const el = document.createElement('div');
    el.id = 'syncphony-claim';
    Object.assign(el.style, {
      position: 'fixed', bottom: '74px', right: '24px', zIndex: '99999',
      background: 'rgba(15,15,20,0.97)', color: '#fff',
      fontFamily: 'system-ui, sans-serif', fontSize: '13px',
      padding: '11px 14px', borderRadius: '10px', maxWidth: '300px',
      pointerEvents: 'auto', lineHeight: '1.45',
      boxShadow: '0 2px 14px rgba(0,0,0,0.5)',
      border: '1px solid rgba(249,115,22,0.6)',
    });
    const text = document.createElement('div');
    text.textContent = 'The host has left. The room closes unless someone takes over.';
    const count = document.createElement('div');
    count.style.cssText = 'opacity:0.6;font-size:11px;margin-top:3px';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;margin-top:9px';
    row.appendChild(offerButton('Take over as host', '#f97316', () => {
      hideClaimOffer();
      sendToWorker({ type: 'claim' });
    }));
    el.append(text, count, row);
    document.body.appendChild(el);

    const endsAt = Date.now() + graceMs;
    const tick = () => {
      const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
      count.textContent = `room closes in ${left}s`;
      if (left <= 0) hideClaimOffer();
    };
    tick();
    claimTimer = setInterval(tick, 250);
  }

  function hideClaimOffer() {
    clearInterval(claimTimer);
    claimTimer = null;
    const el = document.getElementById('syncphony-claim');
    if (el) el.remove();
  }

  // The nominee may well not have the popup open, so the offer has to reach them
  // where they are — on the page, like the follow countdown.
  let hostOfferTimer = null;

  function showHostOffer(fromId, expiresIn) {
    hideHostOffer();
    const el = document.createElement('div');
    el.id = 'syncphony-host-offer';
    Object.assign(el.style, {
      position: 'fixed', bottom: '74px', right: '24px', zIndex: '99999',
      background: 'rgba(15,15,20,0.97)', color: '#fff',
      fontFamily: 'system-ui, sans-serif', fontSize: '13px',
      padding: '11px 14px', borderRadius: '10px', maxWidth: '300px',
      pointerEvents: 'auto', lineHeight: '1.45',
      boxShadow: '0 2px 14px rgba(0,0,0,0.5)',
      border: '1px solid rgba(249,115,22,0.6)',
    });

    const text = document.createElement('div');
    text.textContent = 'The host wants to hand the room over to you.';
    const count = document.createElement('div');
    count.style.cssText = 'opacity:0.6;font-size:11px;margin-top:3px';

    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;margin-top:9px';
    row.append(
      offerButton('Accept',  '#22c55e', () => respondToOffer(true)),
      offerButton('Decline', '#94a3b8', () => respondToOffer(false)),
    );

    el.append(text, count, row);
    document.body.appendChild(el);

    const endsAt = Date.now() + expiresIn;
    const tick = () => {
      const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
      count.textContent = `expires in ${left}s`;
      if (left <= 0) hideHostOffer();
    };
    tick();
    hostOfferTimer = setInterval(tick, 250);
  }

  function offerButton(label, color, onClick) {
    const b = document.createElement('button');
    b.textContent = label;
    Object.assign(b.style, {
      background: 'transparent', border: `1px solid ${color}`, color,
      borderRadius: '6px', padding: '4px 12px', fontSize: '12px',
      cursor: 'pointer', fontFamily: 'inherit',
    });
    b.addEventListener('click', onClick);
    return b;
  }

  function respondToOffer(accept) {
    hideHostOffer();
    sendToWorker({ type: 'nominate_response', accept });
  }

  function hideHostOffer() {
    clearInterval(hostOfferTimer);
    hostOfferTimer = null;
    const el = document.getElementById('syncphony-host-offer');
    if (el) el.remove();
  }

  function showNotice(text) { showOrphanStyleNotice(text); }

  function showOrphanStyleNotice(text) {
    let el = document.getElementById('syncphony-notice');
    if (el) el.remove();
    el = document.createElement('div');
    el.id = 'syncphony-notice';
    Object.assign(el.style, {
      position: 'fixed', bottom: '74px', right: '24px', zIndex: '99999',
      background: 'rgba(15,15,20,0.96)', color: '#fff',
      fontFamily: 'system-ui, sans-serif', fontSize: '13px',
      padding: '10px 14px', borderRadius: '10px', maxWidth: '280px',
      boxShadow: '0 2px 12px rgba(0,0,0,0.45)', lineHeight: '1.45',
    });
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 8000);
  }

  // The host is on the YouTube page, not in the popup, so this is where the answer
  // to "can I start yet?" has to appear.
  let justDemoted    = false;   // was the host a moment ago; already in position
  let beatGaps       = [];      // recent heartbeat intervals, for sizing the watchdog
  let adminBadgeText = null;

  function updateAdminBadge() {
    if (role !== 'admin') return;
    const el = document.getElementById('syncphony-drift');
    if (!el) return;
    if (!roomSync || !roomSync.total) { setAdminBadge(el, '', ''); return; }

    const { ready = 0, present = 0, allReady = false, blocked = {} } = roomSync;
    const paused = getState() === 'paused';

    if (allReady && paused) return setAdminBadge(el, 'room ready — press play', '#22c55e');
    if (allReady)            return setAdminBadge(el, '', '');

    const why = Object.entries(blocked)
      .sort((a, b) => b[1] - a[1])
      .map(([state, n]) => `${n} ${state}`)
      .join(', ');
    setAdminBadge(el, `waiting ${ready}/${present}${why ? ' · ' + why : ''}`, '#f59e0b');
  }

  // Called ten times a second from the state poller, so only touch the DOM when
  // the words actually change.
  function setAdminBadge(el, text, color) {
    if (text === adminBadgeText) return;
    adminBadgeText = text;
    el.textContent = text;
    el.style.color = color;
  }

  function updateBadgePeerCount(count) {
    const el = document.getElementById('syncphony-peer-count');
    if (el) el.textContent = count > 0 ? `· ${count} listener${count !== 1 ? 's' : ''}` : '';
  }

  // ─── Restore on tab reload ─────────────────────────────────────────────────
  function restoreSession() {
    if (orphaned) return;
    try {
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
    if (typeof status.autoFollow === 'boolean') autoFollow = status.autoFollow;

    startLivenessWatch();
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
    } catch { becomeOrphan(); }
  }

  restoreSession();

})();
