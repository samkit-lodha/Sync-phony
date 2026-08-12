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
const infoRoom        = $('infoRoom');
const infoRole        = $('infoRole');
const infoPeers       = $('infoPeers');
const infoClock       = $('infoClock');
const adminControls   = $('adminControls');
const peerStatus      = $('peerStatus');
const mobileShare     = $('mobileShare');
const shareUrl        = $('shareUrl');
const btnCopy         = $('btnCopy');

let selectedRole = 'admin';
let currentServerUrl = '';
let currentRoomCode  = '';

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
  showScreen('connect');
  setStatus('');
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
      showScreen('connected');
      setStatus('connected');
      infoRoom.textContent = msg.room || currentRoomCode;
      infoRole.textContent = msg.role === 'admin' ? '🎻 Host' : '🎧 Listener';
      infoPeers.textContent = msg.peerCount || 0;
      adminControls.classList.toggle('hidden', msg.role !== 'admin');
      peerStatus.classList.toggle('hidden', msg.role !== 'peer');
      resetConnectBtn();

      // Show mobile share link for admin
      if (msg.role === 'admin') {
        const httpUrl = currentServerUrl
          .replace('ws://', 'http://')
          .replace('wss://', 'https://');
        const mobileUrl = `${httpUrl}?server=${encodeURIComponent(currentServerUrl)}&room=${encodeURIComponent(currentRoomCode)}`;
        shareUrl.textContent = mobileUrl;
        mobileShare.classList.remove('hidden');
      }
      break;

    case 'peer_count':
      infoPeers.textContent = msg.count;
      break;

    case 'connection_status':
      if (msg.status === 'disconnected') {
        showScreen('connect');
        setStatus('error');
        resetConnectBtn();
      }
      break;
  }
});

// ── Poll clock offset ──
setInterval(() => {
  chrome.runtime.sendMessage({ type: 'get_status' }, (status) => {
    if (chrome.runtime.lastError) return;
    if (status && infoClock) {
      const offset = status.clockOffset;
      infoClock.textContent = (!offset && offset !== 0) ? '—' : offset === 0 ? 'syncing…' : `${offset > 0 ? '+' : ''}${offset}ms`;
    }
  });
}, 1000);

// ── Restore state on popup open ──
chrome.runtime.sendMessage({ type: 'get_status' }, (status) => {
  if (chrome.runtime.lastError) return;
  if (status && status.connected) {
    currentRoomCode = status.roomCode || '';
    showScreen('connected');
    setStatus('connected');
    infoRoom.textContent  = status.roomCode || '—';
    infoRole.textContent  = status.role === 'admin' ? '🎻 Host' : '🎧 Listener';
    infoPeers.textContent = status.peerCount || 0;   // ← fix
    adminControls.classList.toggle('hidden', status.role !== 'admin');
    peerStatus.classList.toggle('hidden', status.role !== 'peer');
  }
});

// ── Helpers ──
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
  let el = document.querySelector('.error-msg');
  if (!el) { el = document.createElement('p'); el.className = 'error-msg'; btnConnect.insertAdjacentElement('afterend', el); }
  el.textContent = msg;
  setTimeout(() => { el.textContent = ''; }, 3000);
}

function resetConnectBtn() {
  btnConnect.disabled = false;
  btnConnect.textContent = 'Connect';
}
