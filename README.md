# Syncphony 🎻

> Synchronize YouTube playback across multiple devices on the same WiFi network with near-zero latency. Built for musicians who want their audience to hear the reference track in sync — each listener through their own headphones.

---

## How it works

- **You (Host)** open a YouTube video on your laptop and control playback normally
- **Laptop listeners** install the Chrome extension, join your room, their video auto-syncs
- **Phone/tablet listeners** open `http://<your-ip>:3000` in any mobile browser — no install needed
- If your video buffers or pauses — everyone pauses too, automatically
- Clock sync + drift correction holds everyone within 30ms of the host
- The host's popup shows the whole room's sync health, listener by listener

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
| Host plays | Listeners schedule a start and join in sync |
| Host pauses | All devices pause immediately |
| Host buffers | All devices pause and wait |
| Host seeks | All devices resync, back within 30ms in ~1s |
| Listener on a different video | Playback held and flagged — never synced to the wrong piece |
| Host switches video | Every listener is told immediately |
| Host disconnects | All devices pause within 600ms, and are told the host is missing |
| Host stays gone | Room closes after a 10s grace window; listeners are evicted and reset |
| Host returns within 10s | Room survives, listeners resume — a WiFi blip costs nothing |
| Peer drifts < 30ms | In spec — nothing done |
| Peer drifts 30–80ms | Playback rate trimmed proportionally, up to ±5% (inaudible) |
| Peer drifts 80–300ms | One micro-seek, aimed ahead, then trimmed clean |
| Peer drifts > 300ms | Scheduled resync — pre-buffer and release on time |
| Clock not yet settled | Playback held, badge shows `syncing…` |

Heartbeats run at 100ms, so nothing goes unnoticed for longer than that plus a
200ms confirmation window. Each tier exists because the one below it is too slow for
the error it would be handed: the trim ceiling is ±5%, i.e. 50ms of correction per
second, so a 150ms error would take three seconds to walk off — long enough to be
plainly audible as a slapback. One seek clears it in a third of a second at the cost
of a single skip.

The seek aims at where the host **will be once the seek has landed**, not where it
is now. A seek rebuffers, so seeking to the live position arrives exactly that far
behind again — that, rather than the threshold, is why correcting by seeking used to
stutter without ever converging.

**Why 30ms**: roughly where the ear stops fusing two sources into one and starts
hearing a slap. Three things hold it, and all three are necessary:

1. **The clock estimate has to be good to a few ms.** It converts the host's
   timestamp onto the listener's clock, so an error of X ms in the estimate is an
   error of X ms in the audio that drift correction cannot see, let alone remove —
   the listener lands accurately on a target that is simply wrong, and the on-screen
   drift reading says everything is fine. Probes are gated on round-trip time and
   averaged, kept across rounds rather than per round, and a new estimate is eased
   in rather than stepped. Playback is held until it has settled.
2. **Starting is scheduled, not corrected.** A listener pre-buffers slightly ahead
   while paused and releases at the instant the host arrives there. The lead is
   sized from the device's own measured seek and play-out latency — a fixed lead
   shorter than those costs makes every start structurally late. The residual after
   each start is measured and fed back, so the estimate converges within ~3 starts
   and persists across reloads.
3. **Drift is trimmed, not seeked.** Rate is proportional to the error and
   recomputed on every heartbeat, so the loop settles instead of hunting. Pitch is
   preserved. Seeking 4x/second — what a fixed threshold does — is audible as a
   stutter; a small rate change is not.

---

## Video identity

The protocol used to describe *where in a video* everyone was, but never *which
video*. A listener sitting on a different one synced perfectly happily to the host's
position — right timeline, wrong piece — and nothing anywhere said so.

The host now reports what it is playing, on join and on every navigation (YouTube is
a single-page app, so a change never reloads the document and has to be watched for).
The server holds it per room and tells listeners, including anyone joining midway.

A listener whose video does not match **holds playback and says so** rather than
seeking into unrelated content. The extension flags it on the badge and in the popup;
the mobile app shows the host's link so you can switch. The admin's share link now
carries the video as well as the room, so a phone opening it has nothing left to type.

Video ids are validated against `^[A-Za-z0-9_-]{11}$` server-side rather than
trusted — the value is echoed to every listener and used to build a URL — and only
the host can set one.

## Starting together

YouTube autoplays on navigation, so switching to the next piece would otherwise
start the host playing while listeners are still being told what the video even is.
The extension cancels that first automatic play and leaves the video paused.

Exactly one play is cancelled — the automatic one — and nothing after it. Holding the
video paused until the room was ready would mean holding the host's own play button
down, which is the trap the listener side had to be dug out of. The host's press is
theirs, ready or not.

What replaces the gate is information. The host's badge shows where the room stands:

```
waiting 2/4 · 1 loading, 1 needs-tap        →   room ready — press play
```

So starting early is a legitimate choice made with the facts, rather than something
the software has to prevent. A listener still loading, on the wrong video, or waiting
for a tap holds the room back; one who has deliberately opted out of following does
not, since they have said they are not part of this piece.

## Staying on the room's video

A listener's badge carries a **🔒 following / 🔓 browsing** toggle, mirrored by a
checkbox in the popup. While it is on, wandering off the room's video is treated as
an accident and corrected; turning it off says otherwise.

Being pulled back is announced rather than done silently:

```
Returning to the room's video in 5…      [Stay here]
```

**Stay here** turns following off for the session and dismisses the countdown — the
consent we could not ask for in advance, captured at the only moment the listener
actually knows the answer. Turning it back on takes them straight to the room's
video, so it doubles as a resync button.

Not everything gets a countdown. **Joining** on the wrong video and the **host
switching** are immediate: neither interrupts a decision in progress, and making
someone wait five seconds for a switch they opted into would just be odd. Nothing is
enforced while the host is paused or off-video, or when another tab is already on the
room's video — that listener is still in sync, and their second tab is their own
business.

After three pull-backs in two minutes it gives up and says so. Someone who keeps
leaving means it, and a correction that cannot be escaped is not a correction.

The toggle is **session state and deliberately not persisted**. Unchecking it is a
decision about right now; storing it would turn one moment's convenience into a
permanent setting that silently stops a listener following weeks later, with nothing
on screen to explain why. The host's roster distinguishes the two cases:
*browsing (opted out)* is a choice, *WRONG VIDEO* is an accident.

None of this applies to phones — there are no tabs to police and no navigation to
undo.

## Presence

A listener who navigates to YouTube's home page, or off YouTube entirely, takes the
content script with them — the thing that reports readiness stops existing. The
service worker outlives any page, so it reports on their behalf: with no video tab
open it sends `no-tab`, and the host sees *left the video* rather than an ambiguous
silence. It speaks only when there is no watch tab; while one exists the content
script owns reporting, and two reporters would fight over the same slot.

The roster is pushed to the host when it **changes**, compared against the last one
sent, rather than when some listener happens to speak. That distinction matters more
than it sounds: going silent is the state change the host most needs to see, and
silence sets no flag. Under the previous dirty-flag approach a listener who closed
their tab sat on the roster as "playing" indefinitely — staleness was computed
correctly, inside a function nothing called any more.

`REPORT_STALE_MS` sets how long a report stays current (6s default); the suite reads
it from `/health` so the timing tests adapt.

## Following the host

Listeners are moved onto whatever the host is playing rather than being told to go
and open it. On a laptop the extension navigates the tab; on a phone the player is
cued to the new video. The mobile join form's video field is optional as a result —
leave it blank and you are loaded onto whatever the room is playing.

Two limits keep this from being hostile. It fires on a **host-driven change**, never
continuously: a listener who navigates away deliberately is shown the warning and
left alone, rather than dragged back mid-click. And it **gives up** after a couple of
attempts, so a video that will not load — removed, region-locked, age-gated — cannot
put a tab in a redirect loop. Listeners can switch it off entirely in the popup.

On mobile this is done with `cueVideoById`, never by changing `iframe.src`. A src
change builds a new document, and the autoplay unlock belongs to the document the
user gestured at — so switching video that way would silently send every listener
back to tapping the overlay again. Cueing keeps the document, keeps the unlock, and
loads without playing, which is what a room waiting on its host wants.

One consequence worth knowing: `onReady` fires once per document, so it says nothing
about a video cued later. Per-video readiness comes from the player's own state
instead, which is reset on every cue.

## Readiness

Before a piece starts, the useful question is not who is in sync but who is *able to
start*. Listeners report a readiness flag alongside their drift, and the host's panel
switches between the two: `3 of 4 ready · 1 waiting for tap` before playback,
`4 of 4 in sync ✓` once it is running. Showing "0 of 3 in sync" while nobody is meant
to be playing would train the host to ignore the panel.

Readiness is decided by the client and merely counted by the server — only the client
knows whether its player is loaded, on the right video, and, on a phone, unlocked for
audio. That last one has no equivalent on a laptop: **without a user gesture a phone
physically cannot make sound**, however loaded the video is, so an untapped phone
reports not-ready and is named as the thing holding the room up.

A readiness change is sent immediately rather than on the two-second drift cadence —
drift is a metric that can wait for the next tick, readiness is an event the host is
actively waiting on. Listeners also report on a timer when no heartbeats are flowing,
which is exactly the moment the roster matters most: everyone loading a new piece and
nobody playing yet.

## Handing over the host role

The host can pass the room to a listener, and a listener can take over a room whose
host has gone. Both end in the same atomic swap.

**Nomination.** The host picks a listener from the roster and they get 15 seconds to
accept or decline, on the badge as well as in the popup — the nominee may not have
the popup open. The host can cancel, and "Leave the room after handing over" makes it
a clean exit rather than two steps.

**Claiming.** While the host is absent — inside the grace window before the room
closes — eligible listeners see "Take over as host". Deliberately a button rather
than automatic promotion: the room should be picked up by whoever is actually at
their laptop, not by whichever socket the server happened to choose. Only one wins;
the second claim arrives to a room that has a host again.

Eligibility is enforced on the server, not merely greyed out in the UI: a client
asking to be promoted is not evidence that it should be. **Phones can never host** —
`mobile/index.html` has no player-state path at all — and a listener must be `ready`
and on the room's video, because the host *defines* what the room plays. Promote
someone browsing elsewhere and the room's video becomes theirs, dragging everyone
after it.

The swap has no intermediate state with no host. Listeners are sent `host_changing`
first so they hold position rather than letting their watchdogs fire, and because the
new host was a listener a moment earlier, its position already *is* the room's
position — so playback need not break at all. The old host adopts the first heartbeat
rather than treating it as a fresh transition, which would otherwise pre-buffer and
restart audio that was already correct.

A host whose room was claimed while they were away rejoins as a listener and is told
why, rather than failing to connect against a room that already has a host.

## Room lifetime

The host can end a session outright — **End session for everyone** in the popup,
behind a tap-again confirm since it is not undoable and it affects other people.
Every listener is evicted, the room is deleted, and joining the same code afterwards
builds a genuinely new room rather than rejoining a half-remembered one with the last
session's video still set on it.

That is the deliberate case. The rest of this is about the host *leaving*, which is
provisional by comparison.

A room exists to serve its host, so it ends when the host does. Listeners used to be
left joined to a room that no longer had one — paused, but still reporting themselves
connected, with no way to tell that the session was over.

The host dropping does **not** end the room immediately. Chrome can terminate an MV3
service worker at any moment, and a WiFi blip disconnects for a second or two; every
client reconnects on its own within ~2s. Ending the session on each such flicker
would eject an entire audience mid-performance and make everyone rejoin by hand —
worse than the stale state it fixes. So:

1. The host's socket drops. Listeners pause at once and are told the host is missing.
2. The room is held for a grace window (10s by default).
3. If the host returns, the close is cancelled and everyone carries on.
4. If not, the room closes: listeners receive `room_closed`, reset to the join
   screen, and the room is deleted server-side.

Set the window with `ADMIN_GRACE_MS` — `0` tears the room down the instant the host
drops.

```bash
ADMIN_GRACE_MS=0 npm start      # no grace window
```

Listeners are told explicitly rather than simply disconnected, and the reason is
worth recording: every client reconnects automatically after a drop and rejoins with
the room code it remembers. Closing their sockets would have them reappear seconds
later and recreate the very room being removed. `room_closed` means stop and forget
the session, not retry.

## Seeing the whole room

Every listener can measure its own drift, but only its own — so on its own that
tells a performer nothing. A phone sitting 200ms out and quietly resyncing looks
exactly like a healthy one from every other screen in the system, and the listener
count says three either way.

Listeners therefore report their drift upstream once every two seconds. The server
aggregates per room and sends the result **to that room's host only**, which the
popup renders:

```
  2 of 3 in sync                 worst +97ms
  L2   💻 playing                       0ms
  L3   📱 playing                     -16ms
  L4   💻 playing                     +97ms
```

Green when every playing listener is inside 30ms, amber or red otherwise. It is the
number worth checking before you start playing.

Two deliberate choices in the aggregation:

- **Only listeners actually playing count toward the verdict.** One that is paused,
  still settling its clock, or waiting for a tap is not out of spec — it is not yet
  in the race. Folding those in would show "0 of 3 in sync" every time the host
  pauses, and an indicator that cries wolf gets ignored.
- **Reports go to the host and nowhere else.** Fanning them out to every listener
  would turn one report into N² traffic and tell listeners something they cannot
  act on anyway.

One honest limit: a listener reports the drift it can *measure*, through its own
clock offset. If that offset is wrong the row reads healthy while the audio is not —
the same blind spot described above, now visible one level up. The `±` uncertainty
beside the clock offset is the thing to watch, and `simulate-listener.js` is what
measures it against ground truth.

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
│   ├── clock-sync.js       Clock estimator (reference implementation)
│   ├── package.json
│   ├── test.js             Automated server test suite
│   ├── simulate-host.js    Fake host — drive the sync path from one machine
│   └── simulate-listener.js  Fake listener — measure accuracy vs ground truth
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

## Verifying sync accuracy

The server suite covers the protocol. It says nothing about whether listeners are
actually in sync — and in a real session you cannot tell, because a listener can
only report the error it can *see*, measured through its own clock offset. If that
offset is wrong the drift readout says `+4ms` while the audio is a quarter-second
late, and nothing on screen can tell you.

`simulate-listener.js` closes that gap. Host, server and listener share one machine
and therefore one true clock, so the true error is knowable, and the clock-estimate
error falls out as the difference between what the listener believes and what is
actually true.

`simulate-host.js` prints the same room report the popup renders, so the whole path
can be watched without loading the extension.

```bash
cd server
node index.js                                    # terminal 1
node simulate-host.js --auto --room verify       # terminal 2
node simulate-listener.js --room verify --n 3 \
     --jitter 400 --latency 300 --drift 50 --duration 90   # terminal 3
```

That models three listeners on a bad radio: 400ms of one-directional network
jitter, a device taking 300ms to turn play into sound, and a media clock 50ppm off.
Measured on that setup:

| | p50 | p95 | max | within 30ms |
|---|---|---|---|---|
| Calibrated device | 2–4ms | 5–10ms | 10ms | **100%** |
| First session (uncalibrated) | 2–5ms | ~50ms | ~150ms | ~92% |

The first-session row is the play-latency estimate learning a device it has never
seen. It converges in about three starts and is then persisted, so only the very
first performance on a given device pays it.

**Recovery speed.** `--stall <ms>` freezes a listener's player for a known interval,
injecting a step lag so detection and clearing can be timed directly rather than
waited for:

```bash
node simulate-host.js --play --room clean          # steady reference, no transitions
node simulate-listener.js --room clean --n 3 --jitter 200 --latency 300 \
     --drift 50 --stall 150 --preseed --duration 80
```

| Disturbance | Back within 30ms |
|---|---|
| 150ms stall, steady playback | **~370ms** |
| Host seek | ~800ms |
| 150ms stall landing inside a start | up to ~2.5s (see below) |

The last row is a compound case: the loop is deliberately deaf for 700ms after a
start so it can measure that start's error, and a hiccup arriving inside that window
is not seen until it closes. Correction then degrades to the trim rather than
stopping, so it recovers — just slowly. Worth knowing rather than hiding.

Useful flags: `--estimator median|best1|gated` swaps in the clock estimators this
replaced (`median` scores 0% within 30ms under the same jitter — that is the bug the
RTT gate exists to fix), `--preseed` starts with the play latency already known,
`--trace` prints the worst excursions with their timing context, and `--host-skew`
keeps ground truth honest when the host is run with `--skew`.

Limits found by sweeping: the bound holds to ~800ms of one-directional jitter and
degrades gracefully beyond it (p50 31ms at 1500ms). Media-clock drift up to 300ppm
is absorbed without trouble.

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

**Clock offset shows "syncing…" or playback is held**
Expected for the first few seconds after connecting. Playback is deliberately held
until the clock estimate has settled — starting against an unsettled estimate lands
accurately on the wrong position, which is worse than waiting. It clears once two
sampling rounds have completed.

**Drift readout looks fine but the audio is obviously late**
That combination means the clock offset is wrong rather than the playback: the
listener is tracking a target that is itself displaced. Check the `±` figure beside
the offset in the popup — a large uncertainty means the network is too jittery for a
confident estimate. `simulate-listener.js` measures this directly; see above.
