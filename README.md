# Syncphony 🎻

> Synchronize YouTube playback across multiple devices on the same WiFi network with near-zero latency. Built for musicians who want their audience to hear the reference track in sync — each listener through their own headphones.

---

## How it works

- **You (Host)** open a YouTube video on your laptop and control playback normally
- **Laptop listeners** install the Chrome extension, join your room, their video auto-syncs
- **Phone/tablet listeners** open `http://<your-ip>:3000` in any mobile browser — no install needed
- If your video buffers or pauses — everyone pauses too, automatically
- Clock sync + drift correction keeps everyone within ~30ms

---

## Quick start

### 1. Run the server (your laptop)

```bash
cd server
npm install
npm start
```

Output:
```
  WebSocket : ws://192.168.29.105:3000     ← for Chrome extension
  Mobile app: http://192.168.29.105:3000   ← open this on phones
```

### 2. You (Host) — Chrome extension

1. Go to `chrome://extensions` → Enable **Developer mode**
2. Click **Load unpacked** → select the `extension/` folder
3. Open a YouTube video
4. Click the Syncphony icon → enter server URL and room code → select **Host** → Connect

### 3. Laptop listeners — Chrome extension

Same as above, but select **Listen** and use the host's IP:
```
Server URL:  ws://192.168.29.105:3000
Room code:   violin-session
Role:        Listen
```

### 4. Phone/tablet listeners — Mobile web app (no install!)

On any phone or tablet, open in any browser:
```
http://192.168.29.105:3000
```

Enter the same server URL, room code, and the YouTube video URL. Tap **Join Session**.

---

## Mobile app features

- Works on any phone or tablet browser (Safari, Chrome, Firefox)
- No installation required
- Tap-to-start audio (bypasses mobile autoplay restriction)
- Shows live drift, clock offset, and correction count
- Auto-reconnects if WiFi drops
- Admin can copy a shareable link from the popup that pre-fills all fields

---

## Sync behaviour

| Scenario | What happens |
|---|---|
| Host plays | All devices play simultaneously |
| Host pauses | All devices pause immediately |
| Host buffers | All devices pause and wait |
| Host seeks | All devices jump to same position |
| Host disconnects | All devices pause within 600ms |
| Peer drifts < 80ms | Ignored (imperceptible to ears) |
| Peer drifts 80ms–500ms | Playback rate nudged ±8% |
| Peer drifts > 500ms | Hard seek to correct position |

---

## Project structure

```
syncphony/
├── extension/              Chrome extension (laptop users)
│   ├── manifest.json
│   ├── background.js       WebSocket + clock sync
│   ├── content.js          YouTube player control
│   ├── icons/icon48.png
│   └── popup/              Extension UI
│       ├── popup.html
│       ├── popup.css
│       └── popup.js
├── mobile/
│   └── index.html          Mobile web app (phone users, no install)
├── server/
│   ├── index.js            Node.js WebSocket + HTTP server
│   ├── package.json
│   └── test.js             Automated test suite
└── README.md
```

---

## Running tests

```bash
# Terminal 1
cd server && node index.js

# Terminal 2
cd server && npm test
```

---

## Requirements

- Node.js 18+ (server)
- Chrome (extension, laptop listeners)
- Any modern browser (mobile listeners)
- All devices on the same WiFi network

---

## Troubleshooting

**Badge not showing on YouTube**
Reload the extension at `chrome://extensions`, close and reopen the YouTube tab.

**Phone can't reach the server**
Test `http://192.168.29.105:3000/health` on the phone browser. If it fails, check your Mac firewall: System Settings → Network → Firewall → Options → allow Node.

**Audio doesn't start on phone**
You must tap the video overlay first — this is a browser autoplay restriction, the tap unlocks it.

**Clock offset shows "syncing…"**
Wait 2–3 seconds after connecting for the NTP handshake to complete.
