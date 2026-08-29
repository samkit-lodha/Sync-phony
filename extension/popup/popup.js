// ─── Syncphony Popup ─────────────────────────────────────────────────────────

const $ = id => document.getElementById(id);

const screenConnect   = $('screenConnect');
const screenConnected = $('screenConnected');
const statusDot       = $('statusDot');
const serverUrlInput  = $('serverUrl');
const roomCodeInput   = $('roomCode');
const btnAdmin        = $('btnAdmin');
const btnPeer         = $('btnPeer');
const btnConnect      = $('btnConnect');
const btnDisconnect   = $('btnDisconnect');
const btnCloseRoom    = $('btnCloseRoom');
const infoRoom        = $('infoRoom');
const infoRole        = $('infoRole');
const infoPeers       = $('infoPeers');
const infoClock       = $('infoClock');
const adminControls   = $('adminControls');
const peerStatus      = $('peerStatus');
const mobileShare     = $('mobileShare');
const shareUrl        = $('shareUrl');
const btnCopy         = $('btnCopy');
const infoVideo       = $('infoVideo');
const videoWarn       = $('videoWarn');
const chkAutoFollow   = $('chkAutoFollow');
const hostOffer       = $('hostOffer');
const btnAcceptHost   = $('btnAcceptHost');
const btnDeclineHost  = $('btnDeclineHost');
const claimBox        = $('claimBox');
const btnClaim        = $('btnClaim');
const handoverOpts    = $('handoverOpts');
const chkLeaveAfter   = $('chkLeaveAfter');
const pendingOffer    = $('pendingOffer');
const pendingOfferText= $('pendingOfferText');
const btnCancelOffer  = $('btnCancelOffer');
const roomSync        = $('roomSync');
const syncVerdict     = $('syncVerdict');
const syncWorst       = $('syncWorst');
const syncList        = $('syncList');

// What the role picker is currently set to — a form field, nothing more.
let selectedRole = 'admin';
// What we are ACTUALLY connected as. These are not the same thing: closing the
// popup destroys this script, so selectedRole resets to its default on every
// reopen. Anything depending on our real role must use this, restored from the
// worker, or it silently behaves as a host the second time the popup is opened.
let connectedRole = null;
let autoFollow    = true;
let hostPresent   = true;
let currentServerUrl = '';
let currentRoomCode  = '';
let currentVideoId   = null;   // what the room is playing, per the host

// ── Role picker ──
[btnAdmin, btnPeer].forEach(btn => {
  btn.addEventListener('click', () => {
    btnAdmin.classList.remove('active');
    btnPeer.classList.remove('active');
    btn.classList.add('active');
    selectedRole = btn.dataset.role;
  });
});

// ── Load saved prefs ──
chrome.storage.local.get(['serverUrl', 'roomCode'], (data) => {
  if (data.serverUrl) serverUrlInput.value = data.serverUrl;
  if (data.roomCode)  roomCodeInput.value  = data.roomCode;
});

// ── Connect ──
btnConnect.addEventListener('click', () => {
  const serverUrl = serverUrlInput.value.trim();
  const roomCode  = roomCodeInput.value.trim();

  if (!serverUrl || !roomCode) { showError('Please fill in server URL and room code.'); return; }
  if (!serverUrl.startsWith('ws://') && !serverUrl.startsWith('wss://')) {
    showError('Server URL must start with ws:// or wss://'); return;
  }

  chrome.storage.local.set({ serverUrl, roomCode });
  currentServerUrl = serverUrl;
  currentRoomCode  = roomCode;

  setStatus('connecting');
  btnConnect.disabled = true;
  btnConnect.textContent = 'Connecting…';

  chrome.runtime.sendMessage({ type: 'connect', serverUrl, roomCode, role: selectedRole });
});

// ── Disconnect ──
btnDisconnect.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'disconnect' });
  clearWaiting();
  connectedRole = null;
  resetCloseBtn();
  btnCloseRoom.classList.add('hidden');
  videoWarn.classList.add('hidden');
  showScreen('connect');
  setStatus('');
  roomSync.classList.add('hidden');
  syncList.textContent = '';
});

// ── Handing the room over ──
btnAcceptHost.addEventListener('click', () => {
  hostOffer.classList.add('hidden');
  chrome.runtime.sendMessage({ type: 'nominate_response', accept: true });
});
btnDeclineHost.addEventListener('click', () => {
  hostOffer.classList.add('hidden');
  chrome.runtime.sendMessage({ type: 'nominate_response', accept: false });
});

btnClaim.addEventListener('click', () => {
  btnClaim.disabled = true;
  btnClaim.textContent = 'Taking over…';
  chrome.runtime.sendMessage({ type: 'claim' });
});

btnCancelOffer.addEventListener('click', () => {
  pendingOffer.classList.add('hidden');
  chrome.runtime.sendMessage({ type: 'nominate_cancel' });
});

function nominate(targetId) {
  chrome.runtime.sendMessage({
    type: 'nominate', targetId, alsoLeave: chkLeaveAfter.checked,
  }, () => {
    if (chrome.runtime.lastError) return;
    pendingOfferText.textContent = `Waiting for ${targetId}…`;
    pendingOffer.classList.remove('hidden');
  });
}

// ── End the session for everyone ──
// Two-step, because it is not undoable and it affects other people: the room is
// deleted, every listener is evicted, and the same code afterwards is a new room
// rather than the one they were in.
let closeArmed = null;

btnCloseRoom.addEventListener('click', () => {
  if (!closeArmed) {
    btnCloseRoom.textContent = 'Tap again to end it';
    btnCloseRoom.classList.add('confirming');
    closeArmed = setTimeout(resetCloseBtn, 4000);
    return;
  }
  resetCloseBtn();
  chrome.runtime.sendMessage({ type: 'close_room' }, () => {
    if (chrome.runtime.lastError) return;
    connectedRole = null;
    videoWarn.classList.add('hidden');
    roomSync.classList.add('hidden');
    syncList.textContent = '';
    showScreen('connect');
    setStatus('');
    resetConnectBtn();
  });
});

function resetCloseBtn() {
  clearTimeout(closeArmed);
  closeArmed = null;
  btnCloseRoom.textContent = 'End session for everyone';
  btnCloseRoom.classList.remove('confirming');
}

// ── Auto-follow opt-out ──
// This moves the listener's browser on a signal from someone else, so it has to be
// declinable — and the choice has to outlive the popup, which is destroyed on close.
chkAutoFollow.addEventListener('change', () => {
  autoFollow = chkAutoFollow.checked;
  chrome.runtime.sendMessage({ type: 'set_auto_follow', value: autoFollow, reason: 'popup' }, () => {
    if (chrome.runtime.lastError) return;
    checkTabVideo();
  });
});

// The badge carries the same toggle, so the popup must not show a stale tick.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'follow_mode') {
    autoFollow = msg.autoFollow !== false;
    chkAutoFollow.checked = autoFollow;
    checkTabVideo();
  }
});

// ── Copy mobile link ──
btnCopy.addEventListener('click', () => {
  navigator.clipboard.writeText(shareUrl.textContent).then(() => {
    btnCopy.textContent = 'Copied!';
    setTimeout(() => { btnCopy.textContent = 'Copy link'; }, 2000);
  });
});

// ── Listen for messages from background ──
chrome.runtime.onMessage.addListener((msg) => {
  switch (msg.type) {

    case 'room_joined':
      clearWaiting();
      connectedRole = msg.role;
      showScreen('connected');
      setStatus('connected');
      infoRoom.textContent = msg.room || currentRoomCode;
      infoPeers.textContent = msg.peerCount || 0;
      applyRoleToScreen(msg.role);
      resetConnectBtn();

      // Show mobile share link for admin
      if (msg.role === 'admin') {
        const httpUrl = currentServerUrl
          .replace('ws://', 'http://')
          .replace('wss://', 'https://');
        shareUrl.textContent = buildShareUrl();
        mobileShare.classList.remove('hidden');
      }
      break;

    case 'peer_count':
      infoPeers.textContent = msg.count;
      break;

    case 'room_sync':
      renderRoomSync(msg);
      break;

    case 'host_offer':
      hostOffer.classList.remove('hidden');
      break;

    case 'host_offer_cancelled':
      hostOffer.classList.add('hidden');
      break;

    case 'host_offer_expired':
      pendingOffer.classList.add('hidden');
      showError(`${msg.targetId} did not answer.`);
      break;

    case 'host_offer_declined':
      pendingOffer.classList.add('hidden');
      showError(`${msg.targetId} declined.`);
      break;

    // The role we are playing has changed under us; the whole screen means
    // something different now.
    case 'role_changed':
      connectedRole = msg.role;
      hostOffer.classList.add('hidden');
      pendingOffer.classList.add('hidden');
      claimBox.classList.add('hidden');
      applyRoleToScreen(msg.role);
      showError(msg.becameHost ? 'You are now the host.' : `${msg.hostId} is now the host.`);
      break;

    // Not in the room yet, but not failed either. Showing the room code matters:
    // "waiting for violin-sesion" makes a typo visible, where a bare spinner hides
    // it behind something that looks like patience.
    case 'waiting_for_room': {
      showScreen('connected');
      setStatus('connecting');
      clearSessionInfo();          // we are not in a room; do not look like we are
      infoRoom.textContent = msg.room || '—';
      infoRole.textContent = '⏳ Waiting';
      const late = msg.waitedMs > msg.patienceMs;
      showWaiting(late
        ? `Still no room called "${msg.room}" — check the code with the host.`
        : `Waiting for the host to start "${msg.room}"…`);
      break;
    }

    // The server refused the join outright — anything we cannot wait out.
    case 'error':
      showScreen('connect');
      setStatus('error');
      resetConnectBtn();
      showError(msg.message || 'The server refused that.');
      break;

    case 'demoted_on_join':
      applyRoleToScreen('peer');
      showError(msg.message || 'Someone else is hosting — you joined as a listener.');
      break;

    case 'room_video':
      currentVideoId = msg.videoId || null;
      infoVideo.textContent = msg.title || msg.videoId || '—';
      infoVideo.title = msg.title || '';
      updateShareLink();
      checkTabVideo();
      break;

    case 'room_closed':
      connectedRole = null;
      resetCloseBtn();
      clearSessionInfo();
      showScreen('connect');
      setStatus('error');
      resetConnectBtn();
      showError(msg.reason === 'host disconnected'
        ? 'Host disconnected — the room was closed.'
        : 'The room was closed.');
      break;

    // Host is missing but the room is still held open for them. Say so rather than
    // continuing to present a healthy session.
    case 'host_status':
      hostPresent = msg.present !== false;
      if (!hostPresent) {
        setStatus('connecting');
        infoRole.textContent = '⚠️ Host disconnected';
      } else {
        setStatus('connected');
        infoRole.textContent = connectedRole === 'admin' ? '🎻 Host' : '🎧 Listener';
      }
      // Taking over is offered only while the room actually has no host.
      claimBox.classList.toggle('hidden', hostPresent || connectedRole !== 'peer');
      btnClaim.disabled = false;
      btnClaim.textContent = 'Take over as host';
      break;

    case 'connection_status':
      if (msg.status === 'disconnected') {
        connectedRole = null;
        clearSessionInfo();
        showScreen('connect');
        setStatus('error');
        resetConnectBtn();
        showError('Lost the connection to the server.');
      }
      break;
  }
});

// ── Poll clock offset ──
setInterval(() => {
  chrome.runtime.sendMessage({ type: 'get_status' }, (status) => {
    if (chrome.runtime.lastError) return;
    if (!status || !infoClock) return;

    // An offset of exactly 0 is a legitimate reading, not a missing one. The old
    // check treated it as "still syncing", so two machines with genuinely aligned
    // clocks — the best case — reported a handshake that had in fact finished, for
    // the whole session. Ask the worker whether it has an estimate instead of
    // inferring it from the value.
    // The poller is also the backstop: if the worker was terminated and revived it
    // never sent us anything to react to, so notice here rather than going on
    // showing a live session that ended.
    if (!status.connected) {
      // ...unless we are deliberately waiting for a room that does not exist yet,
      // which is its own state and has already drawn itself.
      if (status.waitingForRoom) return;
      if (screenConnected.classList.contains('active')) {
        connectedRole = null;
        clearSessionInfo();
        showScreen('connect');
        setStatus('error');
        resetConnectBtn();
      } else {
        infoClock.textContent = '—';
      }
      return;
    }
    if (!status.clockReady) { infoClock.textContent = 'syncing…'; return; }

    // The tab can navigate while the popup is open — a Back button, or the user
    // opening another video — so re-check rather than only testing on open.
    connectedRole = status.role || connectedRole;
    if (typeof status.autoFollow === 'boolean') {
      autoFollow = status.autoFollow;
      chkAutoFollow.checked = autoFollow;
    }
    checkTabVideo();

    const o = status.clockOffset;
    const u = status.clockUncertainty;
    infoClock.textContent =
      `${o > 0 ? '+' : ''}${o}ms` +
      (u === null || u === undefined ? '' : ` ±${u}`) +
      (status.clockConfident ? '' : ' · settling');
  });
}, 1000);

// ── Restore state on popup open ──
chrome.runtime.sendMessage({ type: 'get_status' }, (status) => {
  if (chrome.runtime.lastError) return;
  if (status && status.connected) {
    connectedRole   = status.role || null;
    currentRoomCode = status.roomCode || '';
    if (typeof status.autoFollow === 'boolean') {
      autoFollow = status.autoFollow;
      chkAutoFollow.checked = autoFollow;
    }
    // The claim panel used to be set only when a host_status message arrived while
    // the popup happened to be open. Opening it afterwards showed nothing — which is
    // exactly the moment someone goes looking for it.
    if (typeof status.hostPresent === 'boolean') {
      hostPresent = status.hostPresent;
      claimBox.classList.toggle('hidden', hostPresent || status.role !== 'peer');
    }
    if (status.waitingForRoom) {
      const w = status.waitingForRoom;
      infoRole.textContent = '⏳ Waiting';
      setStatus('connecting');
      showWaiting(w.waitedMs > w.patienceMs
        ? `Still no room called "${w.room}" — check the code with the host.`
        : `Waiting for the host to start "${w.room}"…`);
    }
    showScreen('connected');
    setStatus('connected');
    infoRoom.textContent  = status.roomCode || '—';
    infoPeers.textContent = status.peerCount || 0;
    applyRoleToScreen(status.role);
    // A popup opened mid-session has missed every broadcast so far — the worker
    // keeps the last one so it doesn't sit blank until the next flush.
    if (status.role === 'admin' && status.roomSync) renderRoomSync(status.roomSync);
    if (status.roomVideo) {
      currentVideoId = status.roomVideo.videoId || null;
      infoVideo.textContent = status.roomVideo.title || currentVideoId || '—';
      checkTabVideo();
    }
  }
});

// A listener on a different video would sync to the host's position inside it —
// right timeline, wrong piece. The badge says so on the page; this says so where
// the user is actually looking.
function checkTabVideo() {
  if (!currentVideoId || connectedRole !== 'peer') { videoWarn.classList.add('hidden'); return; }
  chrome.tabs.query({ url: 'https://www.youtube.com/watch*' }, (tabs) => {
    if (chrome.runtime.lastError || !tabs || !tabs.length) return;
    const onRight = tabs.some(t => {
      try { return new URL(t.url).searchParams.get('v') === currentVideoId; } catch { return false; }
    });
    videoWarn.classList.toggle('hidden', onRight);
    if (onRight) return;

    // Actionable rather than instructional: the message used to tell the listener to
    // go and open the host's video, which is the manual step this whole line of work
    // is trying to remove.
    videoWarn.textContent = autoFollow
      ? "Different video to the host — returning to the room's video."
      : 'Browsing away from the room. Tick "Stay on the room\'s video" to rejoin.';

    const btn = document.createElement('button');
    btn.className = 'btn-copy';
    btn.style.marginTop = '7px';
    btn.textContent = "Open host's video";
    // Routed through the worker rather than navigating from here: it owns which tab
    // belongs to the session, and the cooldown that stops a bad video looping.
    btn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'follow_now' }, () => window.close());
    });
    videoWarn.appendChild(document.createElement('br'));
    videoWarn.appendChild(btn);
  });
}

// Plain words for the wire states, since this panel is read at a glance mid-session.
const STATE_LABEL = {
  'ready':       'ready',
  'loading':     'loading…',
  'syncing':     'syncing clock…',
  'needs-tap':   'waiting for tap',
  'awaiting tap':'waiting for tap',
  'wrong-video': 'WRONG VIDEO',
  'playing':     'playing',
  'paused':      'paused',
  'buffering':   'buffering',
  'starting':    'starting…',
  'joining':     'joining…',
  // Distinct on purpose: they come from different reporters and mean different
  // things. no-tab is the worker speaking because no watch page exists at all;
  // off-video is a live content script saying it is on YouTube but not on a video.
  'no-tab':      'left YouTube',
  'off-video':   'not on a video',
  // Chose to leave, rather than drifted off. Different thing, different response:
  // this one is not going to be fixed by telling them about it.
  'left-deliberately': 'browsing (opted out)',
  // Reported by listeners about the HOST, so they show up in the host's own roster.
  'host-quiet':     'waiting — host silent',
  'host-off-video': 'waiting — host off video',
};

// What is actually holding the room up, rather than just how many are not ready.
function describeBlocked(blocked) {
  const parts = Object.entries(blocked || {})
    .sort((a, b) => b[1] - a[1])
    .map(([state, n]) => `${n} ${STATE_LABEL[state] || state}`);
  return parts.join(' · ');
}

// ── Room-wide sync health (admin only) ──
// Each listener can only measure its own drift, so this is the only place the room
// as a whole is visible. It is the number worth checking before starting to play:
// a listener that is 200ms out and quietly resyncing looks identical to a healthy
// one from every other screen in the system.
function renderRoomSync(msg) {
  if (!roomSync) return;
  if (connectedRole !== 'admin') {
    roomSync.classList.add('hidden');
    return;
  }
  roomSync.classList.remove('hidden');

  const target = msg.targetMs || 30;
  const { total = 0, live = 0, inSpec = 0, worst = null, listeners = [],
          present = 0, ready = 0, allReady = false, blocked = {} } = msg;

  // Two different questions, and which one matters depends on what the room is
  // doing. Before anything is playing the host wants to know who is READY; once
  // playing, whether everyone is in TOLERANCE. Showing "0 of 3 in sync" at a
  // moment when nobody is supposed to be playing would train the host to ignore
  // this panel entirely.
  // Listeners that have gone quiet are excluded from present, so without saying so
  // the verdict silently shrinks its own denominator: "2 of 2 ready" while the rows
  // below plainly list three people reads as all-clear at the exact moment it is not.
  const quiet = total - present;
  const quietNote = quiet > 0 ? ` · ${quiet} not reporting` : '';

  let cls = 'ok', verdict;
  if (total === 0) {
    cls = 'ok';  verdict = 'No listeners yet';
  } else if (present === 0) {
    cls = 'bad'; verdict = `${total} listener${total !== 1 ? 's' : ''} · not reporting`;
  } else if (live > 0) {
    if (inSpec === live)          { cls = 'ok';   verdict = `${inSpec} of ${live} in sync ✓`; }
    else if (inSpec >= live / 2)  { cls = 'warn'; verdict = `${inSpec} of ${live} in sync`; }
    else                          { cls = 'bad';  verdict = `${inSpec} of ${live} in sync`; }
    verdict += quietNote;
    if (quiet > 0 && cls === 'ok') cls = 'warn';
  } else if (allReady) {
    cls = quiet > 0 ? 'warn' : 'ok';
    verdict = `${ready} of ${present} ready ✓${quietNote}`;
  } else {
    cls = 'warn'; verdict = `${ready} of ${present} ready${quietNote}`;
  }

  roomSync.classList.remove('ok', 'warn', 'bad');
  roomSync.classList.add(cls);
  syncVerdict.textContent = verdict;
  // While playing, the number that matters is the worst drift. While waiting, it is
  // what is actually holding the room up.
  syncWorst.textContent = live > 0
    ? (worst === null ? '' : `worst ${worst > 0 ? '+' : ''}${worst}ms`)
    : describeBlocked(blocked);

  syncList.textContent = '';
  if (!listeners.length) {
    const el = document.createElement('div');
    el.className = 'sync-empty';
    el.textContent = 'Waiting for listeners to join…';
    syncList.appendChild(el);
    return;
  }

  listeners.forEach(l => {
    const row = document.createElement('div');
    row.className = 'sync-row';

    const id = document.createElement('span');
    id.className = 'sync-row-id';
    id.textContent = l.id || '—';

    const state = document.createElement('span');
    state.className = 'sync-row-state';
    const device = l.client === 'mobile' ? '📱 ' : '💻 ';
    state.textContent = l.stale ? 'no report'
                      : device + (STATE_LABEL[l.state] || l.state);
    if (!l.stale && l.ready && l.state !== 'playing') state.textContent += ' ✓';

    const ms = document.createElement('span');
    const showable = !l.stale && l.state === 'playing' && l.ms !== null;
    if (!showable) {
      ms.className = 'sync-row-ms none';
      ms.textContent = '—';
    } else {
      const a = Math.abs(l.ms);
      ms.className = 'sync-row-ms ' + (a <= target ? 'good' : a <= target * 2.5 ? 'mid' : 'bad');
      ms.textContent = `${l.ms > 0 ? '+' : ''}${l.ms}ms`;
    }

    row.append(id, state, ms);

    // Only the host sees these, and only where a promotion would actually work.
    // Saying WHY a row cannot host is the difference between a considered UI and
    // one that looks broken — a phone has no player-state path at all.
    if (connectedRole === 'admin' && !l.stale) {
      if (l.canHost) {
        const b = document.createElement('button');
        b.className = 'btn-makehost';
        b.textContent = 'Make host';
        b.addEventListener('click', () => nominate(l.id));
        row.appendChild(b);
      } else {
        const why = document.createElement('span');
        why.className = 'row-why';
        why.textContent = l.client === 'mobile' ? 'phone — cannot host' : 'not ready';
        row.appendChild(why);
      }
    }

    syncList.appendChild(row);
  });
}

// ── Helpers ──
// Carries the video too, so a phone opening this link has nothing left to type.
function buildShareUrl() {
  const httpUrl = currentServerUrl.replace('ws://', 'http://').replace('wss://', 'https://');
  const p = new URLSearchParams();
  p.set('server', currentServerUrl);
  p.set('room', currentRoomCode);
  if (currentVideoId) p.set('video', `https://www.youtube.com/watch?v=${currentVideoId}`);
  return `${httpUrl}?${p.toString()}`;
}

function updateShareLink() {
  if (currentServerUrl && currentRoomCode && !mobileShare.classList.contains('hidden')) {
    shareUrl.textContent = buildShareUrl();
  }
}

// Role can change mid-session now, so what the connected screen shows cannot be
// decided once at join time.
function applyRoleToScreen(role) {
  infoRole.textContent = role === 'admin' ? '🎻 Host' : '🎧 Listener';
  adminControls.classList.toggle('hidden', role !== 'admin');
  peerStatus.classList.toggle('hidden', role !== 'peer');
  roomSync.classList.toggle('hidden', role !== 'admin');
  btnCloseRoom.classList.toggle('hidden', role !== 'admin');
  handoverOpts.classList.toggle('hidden', role !== 'admin');
  if (role !== 'peer') claimBox.classList.add('hidden');
  resetCloseBtn();
}

function showScreen(name) {
  screenConnect.classList.remove('active');
  screenConnected.classList.remove('active');
  if (name === 'connect')   screenConnect.classList.add('active');
  if (name === 'connected') screenConnected.classList.add('active');
}

function setStatus(s) {
  statusDot.className = 'status-dot';
  if (s) statusDot.classList.add(s);
}

function showError(msg) {
  // Put it wherever the user is actually looking. This used to insert after the
  // Connect button — which lives on the JOIN screen — so every message raised while
  // connected was written into a hidden screen and never seen: a declined handover,
  // a lapsed offer, "you are now the host", even losing the server.
  document.querySelectorAll('.error-msg').forEach(e => e.remove());
  const el = document.createElement('p');
  el.className = 'error-msg';
  if (screenConnected.classList.contains('active')) {
    screenConnected.insertBefore(el, screenConnected.firstChild);
  } else {
    btnConnect.insertAdjacentElement('afterend', el);
  }
  el.textContent = msg;
  setTimeout(() => el.remove(), 5000);
}

// Anything on screen that describes a live session has to go the moment we are not
// in one. Leaving it up meant a client whose server had died still showed the video
// title, the listener count, the clock offset and the whole roster — a healthy room,
// with nobody playing anything. The popup was reporting the last thing it knew
// rather than what was true.
function clearSessionInfo() {
  infoVideo.textContent = '—';
  infoPeers.textContent = '0';
  infoClock.textContent = '—';
  currentVideoId = null;
  roomSync.classList.add('hidden');
  syncList.textContent = '';
  syncVerdict.textContent = '—';
  syncWorst.textContent = '';
  videoWarn.classList.add('hidden');
  hostOffer.classList.add('hidden');
  pendingOffer.classList.add('hidden');
  claimBox.classList.add('hidden');
  adminControls.classList.add('hidden');
  peerStatus.classList.add('hidden');
  btnCloseRoom.classList.add('hidden');
  handoverOpts.classList.add('hidden');
}

// A persistent line, unlike showError's three-second flash: this state can last as
// long as the host takes to arrive, and the user needs to be able to read it.
function showWaiting(text) {
  let el = document.querySelector('.waiting-msg');
  if (!el) {
    el = document.createElement('p');
    el.className = 'waiting-msg';
    screenConnected.insertBefore(el, screenConnected.firstChild);
  }
  el.textContent = text;
}

function clearWaiting() {
  const el = document.querySelector('.waiting-msg');
  if (el) el.remove();
}

function resetConnectBtn() {
  btnConnect.disabled = false;
  btnConnect.textContent = 'Connect';
}
