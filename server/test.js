// ─── Syncphony Server — Automated Test Suite ─────────────────────────────────
// Run: node test.js  (server must be running first)

const WebSocket = require('ws');
const http      = require('http');

const SERVER_URL = 'ws://127.0.0.1:3000';
const HEALTH_URL = 'http://127.0.0.1:3000/health';
const TIMEOUT_MS = 3000;

const c = { reset:'\x1b[0m', bold:'\x1b[1m', green:'\x1b[32m', red:'\x1b[31m', yellow:'\x1b[33m', cyan:'\x1b[36m', gray:'\x1b[90m', orange:'\x1b[38;5;214m' };

const results = [];
let currentPhase = '';

function phase(name) { currentPhase = name; console.log(`\n${c.bold}${c.cyan}━━━  ${name}  ━━━${c.reset}`); }
function pass(name, detail='') { console.log(`  ${c.green}✓${c.reset} ${name}${detail ? c.gray+'  — '+detail+c.reset : ''}`); results.push({ phase: currentPhase, name, ok: true }); }
function fail(name, reason='') { console.log(`  ${c.red}✗${c.reset} ${name}${reason ? c.gray+'  — '+reason+c.reset : ''}`); results.push({ phase: currentPhase, name, ok: false, reason }); }
function info(msg) { console.log(`  ${c.gray}ℹ ${msg}${c.reset}`); }

function openWS(url=SERVER_URL) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const t  = setTimeout(() => reject(new Error('connect timeout')), TIMEOUT_MS);
    ws.on('open',  () => { clearTimeout(t); resolve(ws); });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

function waitFor(ws, predicate, timeoutMs=TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('response timeout')), timeoutMs);
    const handler = (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (predicate(msg)) { clearTimeout(t); ws.off('message', handler); resolve(msg); }
    };
    ws.on('message', handler);
  });
}

function send(ws, obj) { ws.send(JSON.stringify(obj)); }
function close(ws) { try { ws.close(); } catch {} }
const sleep = ms => new Promise(r => setTimeout(r, ms));

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(body); } });
    }).on('error', reject);
  });
}

async function testPhase1() {
  phase('Phase 1 — Server Health & Connectivity');
  try {
    const data = await httpGet(HEALTH_URL);
    if (data.status === 'ok') pass('Health endpoint responds', `rooms=${data.rooms}`);
    else fail('Health endpoint responds', JSON.stringify(data));
  } catch {
    fail('Health endpoint responds', 'Cannot reach server — run: node index.js');
    return false;
  }
  let ws;
  try { ws = await openWS(); pass('WebSocket connection opens'); }
  catch (e) { fail('WebSocket connection opens', e.message); return false; }
  try {
    const t0 = Date.now();
    send(ws, { type: 'ping', clientTime: t0 });
    const pong = await waitFor(ws, m => m.type === 'pong');
    const rtt  = Date.now() - t0;
    if (pong.clientTime === t0 && typeof pong.serverTime === 'number') pass('Ping/pong clock sync', `RTT=${rtt}ms`);
    else fail('Ping/pong clock sync', 'bad pong fields');
  } catch(e) { fail('Ping/pong clock sync', e.message); }
  try {
    const offsets = [];
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      send(ws, { type: 'ping', clientTime: t0 });
      const pong   = await waitFor(ws, m => m.type === 'pong' && m.clientTime === t0);
      const rtt    = Date.now() - t0;
      offsets.push(pong.serverTime - (t0 + rtt/2));
      await sleep(100);
    }
    const sorted = [...offsets].sort((a,b)=>a-b);
    pass('5-sample clock offset', `median=${sorted[2]}ms`);
  } catch(e) { fail('5-sample clock offset', e.message); }
  close(ws); return true;
}

async function testPhase2() {
  phase('Phase 2 — Room Management');
  let admin;
  try {
    admin = await openWS();
    send(admin, { type: 'join', room: 'test-room', role: 'admin' });
    const msg = await waitFor(admin, m => m.type === 'room_joined');
    if (msg.role === 'admin') pass('Admin joins room', `peers=${msg.peerCount}`);
    else fail('Admin joins room', JSON.stringify(msg));
  } catch(e) { fail('Admin joins room', e.message); close(admin); return; }

  let peer1;
  try {
    peer1 = await openWS();
    send(peer1, { type: 'join', room: 'test-room', role: 'peer' });
    const msg = await waitFor(peer1, m => m.type === 'room_joined');
    if (msg.role === 'peer') pass('Peer joins room');
    else fail('Peer joins room', JSON.stringify(msg));
  } catch(e) { fail('Peer joins room', e.message); }

  try {
    const peer2 = await openWS();
    const countP = waitFor(admin, m => m.type === 'peer_count');
    send(peer2, { type: 'join', room: 'test-room', role: 'peer' });
    const msg = await countP;
    if (msg.count >= 1) pass('Admin receives peer_count update', `count=${msg.count}`);
    else fail('Admin receives peer_count update', JSON.stringify(msg));
    close(peer2);
  } catch(e) { fail('Admin receives peer_count update', e.message); }

  try {
    const otherAdmin = await openWS();
    send(otherAdmin, { type: 'join', room: 'other-room', role: 'admin' });
    await waitFor(otherAdmin, m => m.type === 'room_joined');
    const other = await openWS();
    send(other, { type: 'join', room: 'other-room', role: 'peer' });
    await waitFor(other, m => m.type === 'room_joined');
    send(admin, { type: 'heartbeat', pos: 10, state: 'playing', t: Date.now() });
    let got = false;
    other.on('message', raw => { try { if (JSON.parse(raw).type==='heartbeat') got=true; } catch {} });
    await sleep(400);
    if (!got) pass('Room isolation — heartbeats stay in room');
    else fail('Room isolation', 'heartbeat leaked to other room');
    close(other); close(otherAdmin);
  } catch(e) { fail('Room isolation', e.message); }

  try {
    const admin2 = await openWS();
    send(admin2, { type: 'join', room: 'test-room', role: 'admin' });
    const msg = await waitFor(admin2, m => m.type === 'error' || m.type === 'room_joined');
    if (msg.type === 'error') pass('Duplicate admin rejected', `"${msg.message}"`);
    else fail('Duplicate admin rejected', 'second admin accepted');
    close(admin2);
  } catch(e) { fail('Duplicate admin rejected', e.message); }

  close(admin); close(peer1); await sleep(300);
}

async function testPhase3() {
  phase('Phase 3 — Heartbeat Relay & Sync Logic');
  let admin, peer1, peer2;
  try {
    admin = await openWS(); peer1 = await openWS(); peer2 = await openWS();
    send(admin, { type:'join', room:'sync-room', role:'admin' });
    send(peer1, { type:'join', room:'sync-room', role:'peer' });
    send(peer2, { type:'join', room:'sync-room', role:'peer' });
    await Promise.all([waitFor(admin,m=>m.type==='room_joined'), waitFor(peer1,m=>m.type==='room_joined'), waitFor(peer2,m=>m.type==='room_joined')]);
    info('Admin + 2 peers joined sync-room');
  } catch(e) { fail('Setup', e.message); return; }

  try {
    const p1 = waitFor(peer1, m=>m.type==='heartbeat');
    const p2 = waitFor(peer2, m=>m.type==='heartbeat');
    send(admin, { type:'heartbeat', pos:42.5, state:'playing', t:Date.now() });
    const [r1,r2] = await Promise.all([p1,p2]);
    if (r1.pos===42.5 && r2.pos===42.5) pass('Heartbeat relayed to all peers', `pos=${r1.pos}`);
    else fail('Heartbeat relayed to all peers', `${r1.pos}, ${r2.pos}`);
  } catch(e) { fail('Heartbeat relayed to all peers', e.message); }

  try {
    const t = Date.now();
    const p = waitFor(peer1, m=>m.type==='heartbeat'&&m.pos===99.9);
    send(admin, { type:'heartbeat', pos:99.9, state:'paused', t });
    const r = await p;
    if (r.state==='paused'&&r.t===t) pass('Heartbeat fields preserved (pos, state, t)');
    else fail('Heartbeat fields preserved', JSON.stringify(r));
  } catch(e) { fail('Heartbeat fields preserved', e.message); }

  try {
    const latencies = [];
    for (let i=0;i<5;i++) {
      const t0=Date.now(), p=waitFor(peer1,m=>m.type==='heartbeat'&&m.pos===1000+i);
      send(admin,{type:'heartbeat',pos:1000+i,state:'playing',t:t0});
      await p; latencies.push(Date.now()-t0); await sleep(60);
    }
    const avg = Math.round(latencies.reduce((a,b)=>a+b,0)/latencies.length);
    if (avg<50) pass('Relay latency acceptable', `avg=${avg}ms`);
    else fail('Relay latency acceptable', `avg=${avg}ms (target <50ms)`);
  } catch(e) { fail('Relay latency', e.message); }

  try {
    const p = waitFor(peer1, m=>m.type==='heartbeat'&&m.state==='buffering');
    send(admin, { type:'heartbeat', pos:55, state:'buffering', t:Date.now() });
    const r = await p;
    pass('Buffering state relayed', `state=${r.state}`);
  } catch(e) { fail('Buffering state relayed', e.message); }

  try {
    let got = false;
    admin.on('message', raw => { try { if(JSON.parse(raw).type==='heartbeat') got=true; } catch {} });
    send(peer1, { type:'heartbeat', pos:0, state:'playing', t:Date.now() });
    await sleep(400);
    if (!got) pass('Peers cannot spoof heartbeats');
    else fail('Peers cannot spoof heartbeats', 'server relayed a peer heartbeat');
  } catch(e) { fail('Peers cannot spoof heartbeats', e.message); }

  close(admin); close(peer1); close(peer2); await sleep(300);
}

async function testPhase4() {
  phase('Phase 4 — Disconnection & Watchdog');
  try {
    const admin = await openWS(), peer = await openWS();
    send(admin,{type:'join',room:'dc1',role:'admin'}); send(peer,{type:'join',room:'dc1',role:'peer'});
    await waitFor(admin,m=>m.type==='room_joined'); await waitFor(peer,m=>m.type==='room_joined');
    // The host going away is announced, not faked as a heartbeat. It used to send
    // {pos: 0, state: 'paused'}, which listeners seeked to — throwing the room's
    // position away and restarting the piece from the beginning for whoever took
    // over. The server does not track position and must not invent one.
    const told = waitFor(peer, m=>m.type==='host_status' && m.present===false, 3000);
    let invented = false;
    peer.on('message', raw => {
      try { const m = JSON.parse(raw); if (m.type==='heartbeat' && m.pos===0) invented = true; } catch {}
    });
    admin.terminate();
    const msg = await told;
    await sleep(400);
    if (!invented && msg.graceMs > 0) pass('Admin crash → peers told, with no invented position', `grace ${msg.graceMs}ms`);
    else fail('Admin crash → peers told, with no invented position', `invented=${invented}`);
    close(peer);
  } catch(e) { fail('Admin crash → peers told, with no invented position', e.message); }
  await sleep(300);

  try {
    const admin = await openWS();
    send(admin,{type:'join',room:'dc2',role:'admin'});
    await waitFor(admin,m=>m.type==='room_joined');

    // Arm the waiter BEFORE the peer joins. The server broadcasts peer_count the
    // instant it processes the join, and waitFor detaches its listener on first
    // match — so a waiter registered afterwards has already missed the frame,
    // because ws discards emitted events when no listener is attached. This is
    // the same ordering the terminate() checks rely on.
    const joined = waitFor(admin,m=>m.type==='peer_count'&&m.count===1);
    const peer = await openWS();
    send(peer,{type:'join',room:'dc2',role:'peer'});
    await joined;

    const p = waitFor(admin,m=>m.type==='peer_count',3000);
    peer.terminate();
    const msg = await p;
    if (msg.count===0) pass('Peer disconnect decrements count', `count=${msg.count}`);
    else fail('Peer disconnect decrements count', `count=${msg.count}`);
    close(admin);
  } catch(e) { fail('Peer disconnect decrements count', e.message); }
  await sleep(300);

  try {
    const before = (await httpGet(HEALTH_URL)).rooms;
    const a = await openWS(), b = await openWS();
    send(a,{type:'join',room:'cleanup',role:'admin'}); send(b,{type:'join',room:'cleanup',role:'peer'});
    await waitFor(a,m=>m.type==='room_joined'); await waitFor(b,m=>m.type==='room_joined');
    a.terminate(); b.terminate(); await sleep(500);
    const after = (await httpGet(HEALTH_URL)).rooms;
    if (after<=before) pass('Empty room cleaned up from memory');
    else fail('Empty room cleaned up from memory', `before=${before}, after=${after}`);
  } catch(e) { fail('Empty room cleaned up from memory', e.message); }
}

async function testPhase5() {
  phase('Phase 5 — Stress & Edge Cases');
  try {
    const admin = await openWS(), peer = await openWS();
    send(admin,{type:'join',room:'stress',role:'admin'}); send(peer,{type:'join',room:'stress',role:'peer'});
    await waitFor(admin,m=>m.type==='room_joined'); await waitFor(peer,m=>m.type==='room_joined');
    let received = 0;
    peer.on('message', raw => { try { if(JSON.parse(raw).type==='heartbeat') received++; } catch {} });
    for (let i=0;i<20;i++) { send(admin,{type:'heartbeat',pos:i*0.25,state:'playing',t:Date.now()}); await sleep(250); }
    if (received>=18) pass(`Rapid heartbeat relay (20@250ms)`, `received ${received}/20`);
    else fail(`Rapid heartbeat relay`, `only ${received}/20`);
    close(admin); close(peer);
  } catch(e) { fail('Rapid heartbeat relay', e.message); }
  await sleep(300);

  try {
    const pairs = [];
    for (let i=0;i<3;i++) {
      const a=await openWS(), b=await openWS();
      send(a,{type:'join',room:`multi-${i}`,role:'admin'}); send(b,{type:'join',room:`multi-${i}`,role:'peer'});
      await waitFor(a,m=>m.type==='room_joined'); await waitFor(b,m=>m.type==='room_joined');
      pairs.push([a,b]);
    }
    const h = await httpGet(HEALTH_URL);
    if (h.rooms>=3) pass('Multiple simultaneous rooms', `${h.rooms} rooms active`);
    else fail('Multiple simultaneous rooms', `only ${h.rooms} rooms`);
    pairs.forEach(([a,b])=>{ close(a); close(b); });
  } catch(e) { fail('Multiple simultaneous rooms', e.message); }
  await sleep(300);

  try {
    const ws = await openWS();
    ws.send('not json {{{{'); ws.send('{"type":}'); await sleep(300);
    const h = await httpGet(HEALTH_URL);
    if (h.status==='ok') pass('Malformed JSON handled gracefully');
    else fail('Malformed JSON handled gracefully');
    close(ws);
  } catch(e) { fail('Malformed JSON handled gracefully', e.message); }

  try {
    const ws = await openWS();
    ws.send(JSON.stringify({ type:'join' })); await sleep(300);
    const h = await httpGet(HEALTH_URL);
    if (h.status==='ok') pass('Missing join fields handled gracefully');
    else fail('Missing join fields handled gracefully');
    close(ws);
  } catch(e) { fail('Missing join fields handled gracefully', e.message); }

  try {
    // A listener must not be able to conjure a room out of a mistyped code. It used
    // to succeed, leaving them apparently connected and waiting for a host who was
    // in a different room entirely, with nothing to tell them so.
    const ws = await openWS();
    const before = (await httpGet(HEALTH_URL)).rooms;
    const err = waitFor(ws, m=>m.type==='error' && m.code==='no_such_room', 3000);  // armed BEFORE sending
    send(ws, { type:'join', room:'definitely-not-a-room', role:'peer' });
    await err;
    const after = (await httpGet(HEALTH_URL)).rooms;
    if (after === before) pass('A listener cannot create a room by mistyping the code');
    else fail('A listener cannot create a room by mistyping the code', `rooms ${before} -> ${after}`);
    close(ws);
  } catch(e) { fail('A listener cannot create a room by mistyping the code', e.message); }

  try {
    // ...but joining a real room whose host has stepped out is still fine. It has to
    // still have a listener in it: an EMPTY room is deleted the moment its host
    // leaves, since there is nobody left for the grace window to protect.
    const admin = await openWS(), stayer = await openWS();
    send(admin,  { type:'join', room:'held-room', role:'admin' });
    send(stayer, { type:'join', room:'held-room', role:'peer' });
    await waitFor(admin,  m=>m.type==='room_joined');
    await waitFor(stayer, m=>m.type==='room_joined');
    const gone = waitFor(stayer, m=>m.type==='host_status' && m.present===false, 3000);
    close(admin);
    await gone;

    const late = await openWS();
    const joined = waitFor(late, m=>m.type==='room_joined', 3000);
    send(late, { type:'join', room:'held-room', role:'peer' });
    await joined;
    pass('A listener can still join a room whose host is briefly away');
    close(late); close(stayer);
  } catch(e) { fail('A listener can still join a room whose host is briefly away', e.message); }
}

// ─── Phase 6 — Room sync reporting ───────────────────────────────────────────
async function testPhase6() {
  phase('Phase 6 — Room Sync Reporting');

  try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'sync-a', role:'admin' });
    send(peer,  { type:'join', room:'sync-a', role:'peer', client:'mobile' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    send(peer, { type:'drift', ms: 12, state:'playing' });
    const rs = await waitFor(admin, m=>m.type==='room_sync' && m.listeners.some(l=>l.ms===12), 4000);
    const row = rs.listeners.find(l=>l.ms===12);
    if (row && row.state==='playing' && row.client==='mobile' && rs.inSpec===1 && rs.live===1 && rs.worst===12) {
      pass('Peer drift reaches the admin', `worst ${rs.worst}ms, ${rs.inSpec}/${rs.live} in spec`);
    } else {
      fail('Peer drift reaches the admin', JSON.stringify(rs));
    }
    close(admin); close(peer);
  } catch(e) { fail('Peer drift reaches the admin', e.message); }
  await sleep(200);

  try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'sync-b', role:'admin' });
    send(peer,  { type:'join', room:'sync-b', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    // A listener 200ms out must be counted out of spec, not quietly averaged away.
    send(peer, { type:'drift', ms: 200, state:'playing' });
    const rs = await waitFor(admin, m=>m.type==='room_sync' && m.listeners.some(l=>l.ms===200), 4000);
    if (rs.inSpec===0 && rs.live===1 && rs.worst===200) pass('Out-of-spec listener is flagged', `worst ${rs.worst}ms`);
    else fail('Out-of-spec listener is flagged', JSON.stringify(rs));
    close(admin); close(peer);
  } catch(e) { fail('Out-of-spec listener is flagged', e.message); }
  await sleep(200);

  try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'sync-c', role:'admin' });
    send(peer,  { type:'join', room:'sync-c', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    // A paused listener is not "out of sync" — it is not in the race. Counting it
    // would make the indicator cry wolf every time the host stops playing.
    send(peer, { type:'drift', ms: null, state:'paused' });
    const rs = await waitFor(admin, m=>m.type==='room_sync' && m.listeners.some(l=>l.state==='paused'), 4000);
    if (rs.live===0 && rs.total===1 && rs.worst===null) pass('Paused listener excluded from the verdict');
    else fail('Paused listener excluded from the verdict', JSON.stringify(rs));
    close(admin); close(peer);
  } catch(e) { fail('Paused listener excluded from the verdict', e.message); }
  await sleep(200);

  try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'sync-d', role:'admin' });
    send(peer,  { type:'join', room:'sync-d', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    // Garbage from a client should skew one row at most, never the server.
    send(peer, { type:'drift', ms:'not-a-number', state:{ nope:1 } });
    send(peer, { type:'drift', ms: 1e12, state:'playing' });
    await sleep(1500);
    const h = await httpGet(HEALTH_URL);
    if (h.status==='ok') pass('Malformed drift handled gracefully');
    else fail('Malformed drift handled gracefully');
    close(admin); close(peer);
  } catch(e) { fail('Malformed drift handled gracefully', e.message); }
  await sleep(200);

  try {
    const peerA = await openWS(), peerB = await openWS();
    const owner = await openWS();
    send(owner, { type:'join', room:'sync-e', role:'admin' });
    await waitFor(owner, m=>m.type==='room_joined');
    send(peerA, { type:'join', room:'sync-e', role:'peer' });
    send(peerB, { type:'join', room:'sync-e', role:'peer' });
    await waitFor(peerA, m=>m.type==='room_joined');
    await waitFor(peerB, m=>m.type==='room_joined');

    // Drift is for the host's eyes. Fanning it out to every peer would turn one
    // report into N-squared traffic and tell listeners nothing they can act on.
    let leaked = false;
    peerB.on('message', raw => { try { if (JSON.parse(raw).type==='room_sync') leaked = true; } catch {} });
    send(peerA, { type:'drift', ms: 5, state:'playing' });
    await sleep(1500);
    if (!leaked) pass('room_sync is not broadcast to peers');
    else fail('room_sync is not broadcast to peers', 'a peer received it');
    close(peerA); close(peerB); close(owner);
  } catch(e) { fail('room_sync is not broadcast to peers', e.message); }
}

// ─── Phase 7 — Room lifetime ─────────────────────────────────────────────────
async function testPhase7() {
  phase('Phase 7 — Room Lifetime');

  let grace = 12000;
  try { grace = (await httpGet(HEALTH_URL)).adminGraceMs ?? 12000; } catch {}
  info(`server admin grace: ${grace}ms`);

  try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'life-a', role:'admin' });
    send(peer,  { type:'join', room:'life-a', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    const gone = waitFor(peer, m=>m.type==='host_status' && m.present===false, 3000);
    close(admin);
    await gone;
    pass('Listener is told immediately when the host drops');
    close(peer);
  } catch(e) { fail('Listener is told immediately when the host drops', e.message); }
  await sleep(200);

  if (grace === 0) {
    info('grace is 0 — skipping the return-within-grace check (there is no window)');
  } else try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'life-b', role:'admin' });
    send(peer,  { type:'join', room:'life-b', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    const gone = waitFor(peer, m=>m.type==='host_status' && m.present===false, 3000);
    close(admin);
    await gone;

    // A dropped host that reconnects inside the window must NOT cost the room.
    // Chrome can terminate an MV3 service worker at any time; if a flicker ended
    // the session the whole audience would be ejected mid-performance.
    const back  = waitFor(peer, m=>m.type==='host_status' && m.present===true, 3000);
    const admin2 = await openWS();
    send(admin2, { type:'join', room:'life-b', role:'admin' });
    await waitFor(admin2, m=>m.type==='room_joined');
    await back;
    pass('Host returning within the grace window cancels the close');
    close(admin2); close(peer);
  } catch(e) { fail('Host returning within the grace window cancels the close', e.message); }
  await sleep(200);

  if (grace > 6000) {
    info(`skipping the close-and-evict checks — grace is ${grace}ms`);
    info('run: ADMIN_GRACE_MS=1500 node index.js   (then re-run this suite)');
    return;
  }

  try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'life-c', role:'admin' });
    send(peer,  { type:'join', room:'life-c', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    const closed = waitFor(peer, m=>m.type==='room_closed', grace + 3000);
    close(admin);
    const msg = await closed;
    if (msg.room==='life-c' && msg.reason) pass('Listener receives room_closed once the host stays gone', msg.reason);
    else fail('Listener receives room_closed once the host stays gone', JSON.stringify(msg));
    close(peer);
  } catch(e) { fail('Listener receives room_closed once the host stays gone', e.message); }
  await sleep(300);

  try {
    const before = (await httpGet(HEALTH_URL)).rooms;
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'life-d', role:'admin' });
    send(peer,  { type:'join', room:'life-d', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    // Prove the room actually existed first, or "it is gone afterwards" proves nothing.
    const during = (await httpGet(HEALTH_URL)).rooms;
    if (during !== before + 1) { fail('Room is deleted server-side after closing', `room never registered: ${before} -> ${during}`); close(admin); close(peer); return; }

    const closed = waitFor(peer, m=>m.type==='room_closed', grace + 3000);
    close(admin);
    await closed;
    await sleep(400);

    // The peer's socket is still open. It must be in no room at all - not holding a
    // reference to a deleted one - or it would still count as a listener.
    const after = (await httpGet(HEALTH_URL)).rooms;
    if (after === before) pass('Room is deleted server-side after closing', `rooms ${before} -> ${during} -> ${after}`);
    else fail('Room is deleted server-side after closing', `rooms ${before} -> ${during} -> ${after}`);
    close(peer);
  } catch(e) { fail('Room is deleted server-side after closing', e.message); }
}

// ─── Phase 8 — Video identity ────────────────────────────────────────────────
async function testPhase8() {
  phase('Phase 8 — Video Identity');
  const VID = 'dQw4w9WgXcQ', VID2 = 'oHg5SJYRHA0';

  try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'vid-a', role:'admin' });
    send(peer,  { type:'join', room:'vid-a', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    const got = waitFor(peer, m=>m.type==='room_video', 3000);
    send(admin, { type:'video', videoId: VID, title: 'Test Track' });
    const msg = await got;
    if (msg.videoId===VID && msg.title==='Test Track') pass('Host video reaches listeners', msg.videoId);
    else fail('Host video reaches listeners', JSON.stringify(msg));
    close(admin); close(peer);
  } catch(e) { fail('Host video reaches listeners', e.message); }
  await sleep(200);

  try {
    // A listener joining mid-session must learn what is playing immediately, not
    // whenever the host next happens to change video.
    const admin = await openWS();
    send(admin, { type:'join', room:'vid-b', role:'admin' });
    await waitFor(admin, m=>m.type==='room_joined');
    send(admin, { type:'video', videoId: VID, title: 'Already Playing' });
    await sleep(300);

    const late = await openWS();
    // Arm BOTH waiters before joining. room_joined and room_video are sent
    // back-to-back, and waitFor detaches on first match — so a waiter registered
    // after the first await has already missed the second frame. Same ordering
    // hazard as the peer_count checks in Phase 4.
    const gotJoined = waitFor(late, m=>m.type==='room_joined', 3000);
    const gotVideo  = waitFor(late, m=>m.type==='room_video',  3000);
    send(late, { type:'join', room:'vid-b', role:'peer' });
    await gotJoined;
    const msg = await gotVideo;
    if (msg.videoId===VID) pass('Late joiner is told the current video on join');
    else fail('Late joiner is told the current video on join', JSON.stringify(msg));
    close(admin); close(late);
  } catch(e) { fail('Late joiner is told the current video on join', e.message); }
  await sleep(200);

  try {
    // Only the host decides what the room is playing.
    const admin = await openWS(), peer = await openWS(), peer2 = await openWS();
    send(admin, { type:'join', room:'vid-c', role:'admin' });
    send(peer,  { type:'join', room:'vid-c', role:'peer' });
    send(peer2, { type:'join', room:'vid-c', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');
    await waitFor(peer2, m=>m.type==='room_joined');

    let leaked = false;
    peer2.on('message', raw => { try { if (JSON.parse(raw).type==='room_video') leaked = true; } catch {} });
    send(peer, { type:'video', videoId: VID2, title: 'Hijack' });
    await sleep(600);
    if (!leaked) pass('A listener cannot set the room video');
    else fail('A listener cannot set the room video', 'peer-sent video was relayed');
    close(admin); close(peer); close(peer2);
  } catch(e) { fail('A listener cannot set the room video', e.message); }
  await sleep(200);

  try {
    // The id is echoed to every listener and used to build a URL, so it is
    // validated rather than trusted.
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'vid-d', role:'admin' });
    send(peer,  { type:'join', room:'vid-d', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    let relayed = false;
    peer.on('message', raw => { try { if (JSON.parse(raw).type==='room_video') relayed = true; } catch {} });
    send(admin, { type:'video', videoId: '../../etc/passwd' });
    send(admin, { type:'video', videoId: '<script>alert(1)</script>' });
    send(admin, { type:'video', videoId: 42 });
    send(admin, { type:'video' });
    await sleep(600);
    const h = await httpGet(HEALTH_URL);
    if (!relayed && h.status==='ok') pass('Malformed video ids are rejected, not relayed');
    else fail('Malformed video ids are rejected, not relayed', `relayed=${relayed}`);
    close(admin); close(peer);
  } catch(e) { fail('Malformed video ids are rejected, not relayed', e.message); }
  await sleep(200);

  try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'vid-e', role:'admin' });
    send(peer,  { type:'join', room:'vid-e', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    send(admin, { type:'video', videoId: VID, title: 'First' });
    await waitFor(peer, m=>m.type==='room_video' && m.videoId===VID, 3000);
    const second = waitFor(peer, m=>m.type==='room_video' && m.videoId===VID2, 3000);
    send(admin, { type:'video', videoId: VID2, title: 'Second' });
    await second;
    pass('Host changing video is pushed to the room');
    close(admin); close(peer);
  } catch(e) { fail('Host changing video is pushed to the room', e.message); }
}

// ─── Phase 9 — Readiness ─────────────────────────────────────────────────────
async function testPhase9() {
  phase('Phase 9 — Readiness');

  const room = async (name, peers=1) => {
    const admin = await openWS();
    send(admin, { type:'join', room:name, role:'admin' });
    await waitFor(admin, m=>m.type==='room_joined');
    const ps = [];
    for (let i=0;i<peers;i++) {
      const p = await openWS();
      send(p, { type:'join', room:name, role:'peer' });
      await waitFor(p, m=>m.type==='room_joined');
      ps.push(p);
    }
    return { admin, ps };
  };

  try {
    const { admin, ps:[p1,p2] } = await room('rdy-a', 2);
    send(p1, { type:'drift', ms:null, state:'ready',   ready:true  });
    send(p2, { type:'drift', ms:null, state:'loading', ready:false });
    const rs = await waitFor(admin, m=>m.type==='room_sync' && m.present===2, 4000);
    if (rs.ready===1 && rs.allReady===false && rs.blocked.loading===1) {
      pass('Readiness is aggregated and attributed', `${rs.ready}/${rs.present}, blocked: loading`);
    } else fail('Readiness is aggregated and attributed', JSON.stringify(rs));
    close(admin); close(p1); close(p2);
  } catch(e) { fail('Readiness is aggregated and attributed', e.message); }
  await sleep(200);

  try {
    const { admin, ps:[p1,p2] } = await room('rdy-b', 2);
    send(p1, { type:'drift', ms:null, state:'ready', ready:true });
    send(p2, { type:'drift', ms:null, state:'ready', ready:true });
    const rs = await waitFor(admin, m=>m.type==='room_sync' && m.ready===2, 4000);
    if (rs.allReady===true) pass('allReady is set only when every present listener is ready');
    else fail('allReady is set only when every present listener is ready', JSON.stringify(rs));
    close(admin); close(p1); close(p2);
  } catch(e) { fail('allReady is set only when every present listener is ready', e.message); }
  await sleep(200);

  try {
    // A phone that has not been tapped cannot make sound however loaded it is, so it
    // must count as not-ready and be named as the thing holding the room up.
    const { admin, ps:[p1] } = await room('rdy-c', 1);
    send(p1, { type:'drift', ms:null, state:'needs-tap', ready:false });
    const rs = await waitFor(admin, m=>m.type==='room_sync' && m.present===1, 4000);
    if (rs.ready===0 && rs.blocked['needs-tap']===1) pass('An untapped phone blocks readiness and is named');
    else fail('An untapped phone blocks readiness and is named', JSON.stringify(rs));
    close(admin); close(p1);
  } catch(e) { fail('An untapped phone blocks readiness and is named', e.message); }
  await sleep(200);

  try {
    // Readiness must not be inferred from the state string, and must default false.
    const { admin, ps:[p1] } = await room('rdy-d', 1);
    send(p1, { type:'drift', ms:null, state:'ready' });          // no ready field
    const rs = await waitFor(admin, m=>m.type==='room_sync' && m.present===1, 4000);
    if (rs.ready===0 && rs.allReady===false) pass('Readiness defaults to false when unreported');
    else fail('Readiness defaults to false when unreported', JSON.stringify(rs));
    close(admin); close(p1);
  } catch(e) { fail('Readiness defaults to false when unreported', e.message); }
  await sleep(200);

  try {
    // Being ready is not being in sync: a ready listener that is not playing must
    // not be counted against the sync verdict.
    const { admin, ps:[p1] } = await room('rdy-e', 1);
    send(p1, { type:'drift', ms:null, state:'ready', ready:true });
    const rs = await waitFor(admin, m=>m.type==='room_sync' && m.ready===1, 4000);
    if (rs.live===0 && rs.worst===null) pass('Ready-but-not-playing is excluded from the sync verdict');
    else fail('Ready-but-not-playing is excluded from the sync verdict', JSON.stringify(rs));
    close(admin); close(p1);
  } catch(e) { fail('Ready-but-not-playing is excluded from the sync verdict', e.message); }
}

// ─── Phase 10 — Presence ─────────────────────────────────────────────────────
async function testPhase10() {
  phase('Phase 10 — Presence');

  let staleMs = 6000;
  try { staleMs = (await httpGet(HEALTH_URL)).reportStaleMs ?? 6000; } catch {}
  info(`server stale window: ${staleMs}ms`);

  try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'pres-a', role:'admin' });
    send(peer,  { type:'join', room:'pres-a', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    // A listener that navigates away takes its content script with it, so reports
    // simply stop. Nothing "happens" to trigger a recount — which is exactly why the
    // host used to sit looking at whatever the listener last said, forever.
    send(peer, { type:'drift', ms:12, state:'playing', ready:true });
    await waitFor(admin, m=>m.type==='room_sync' && m.ready===1, 4000);

    const gone = await waitFor(
      admin,
      m => m.type==='room_sync' && m.listeners.some(l=>l.stale) && m.present===0,
      staleMs + 5000
    );
    if (gone.total===1 && gone.present===0) pass('A silent listener goes stale without any message to trigger it');
    else fail('A silent listener goes stale without any message to trigger it', JSON.stringify(gone));
    close(admin); close(peer);
  } catch(e) { fail('A silent listener goes stale without any message to trigger it', e.message); }
  await sleep(300);

  try {
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'pres-b', role:'admin' });
    send(peer,  { type:'join', room:'pres-b', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    send(peer, { type:'drift', ms:null, state:'no-tab', ready:false });
    const rs = await waitFor(admin, m=>m.type==='room_sync' && m.present===1, 4000);
    if (rs.ready===0 && rs.blocked['no-tab']===1) pass('A listener with no video tab is reported, not merely absent');
    else fail('A listener with no video tab is reported, not merely absent', JSON.stringify(rs));
    close(admin); close(peer);
  } catch(e) { fail('A listener with no video tab is reported, not merely absent', e.message); }
  await sleep(200);

  try {
    // The roster is pushed on change, so an unchanging room must not stream updates.
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'pres-c', role:'admin' });
    send(peer,  { type:'join', room:'pres-c', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');
    send(peer, { type:'drift', ms:5, state:'playing', ready:true });
    await waitFor(admin, m=>m.type==='room_sync' && m.ready===1, 4000);

    let n = 0;
    admin.on('message', raw => { try { if (JSON.parse(raw).type==='room_sync') n++; } catch {} });
    for (let i=0;i<4;i++) { send(peer, { type:'drift', ms:5, state:'playing', ready:true }); await sleep(400); }
    if (n <= 1) pass('An unchanged roster is not re-sent', `${n} update(s) in 1.6s`);
    else fail('An unchanged roster is not re-sent', `${n} updates`);
    close(admin); close(peer);
  } catch(e) { fail('An unchanged roster is not re-sent', e.message); }
}

// ─── Phase 11 — Ending a room ────────────────────────────────────────────────
async function testPhase11() {
  phase('Phase 11 — Ending a Room');
  const VID = 'dQw4w9WgXcQ';

  try {
    const admin = await openWS(), p1 = await openWS(), p2 = await openWS();
    send(admin, { type:'join', room:'end-a', role:'admin' });
    send(p1,    { type:'join', room:'end-a', role:'peer' });
    send(p2,    { type:'join', room:'end-a', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(p1,    m=>m.type==='room_joined');
    await waitFor(p2,    m=>m.type==='room_joined');

    const c1 = waitFor(p1, m=>m.type==='room_closed', 3000);
    const c2 = waitFor(p2, m=>m.type==='room_closed', 3000);
    send(admin, { type:'close_room' });
    const [r1] = await Promise.all([c1, c2]);
    if (r1.reason === 'closed by host') pass('Host can end the room, evicting every listener', r1.reason);
    else fail('Host can end the room, evicting every listener', JSON.stringify(r1));
    close(admin); close(p1); close(p2);
  } catch(e) { fail('Host can end the room, evicting every listener', e.message); }
  await sleep(300);

  try {
    const before = (await httpGet(HEALTH_URL)).rooms;
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'end-b', role:'admin' });
    send(peer,  { type:'join', room:'end-b', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');
    const during = (await httpGet(HEALTH_URL)).rooms;

    const closed = waitFor(peer, m=>m.type==='room_closed', 3000);
    send(admin, { type:'close_room' });
    await closed;
    await sleep(400);

    const after = (await httpGet(HEALTH_URL)).rooms;
    if (during === before + 1 && after === before) pass('The room is gone from the server', `rooms ${before} -> ${during} -> ${after}`);
    else fail('The room is gone from the server', `rooms ${before} -> ${during} -> ${after}`);
    close(admin); close(peer);
  } catch(e) { fail('The room is gone from the server', e.message); }
  await sleep(300);

  try {
    // Reusing the code must not resurrect anything — no stale video, no ghost peers.
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'end-c', role:'admin' });
    send(peer,  { type:'join', room:'end-c', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');
    send(admin, { type:'video', videoId: VID, title: 'Old Session' });
    await waitFor(peer, m=>m.type==='room_video', 3000);

    const closed = waitFor(peer, m=>m.type==='room_closed', 3000);
    send(admin, { type:'close_room' });
    await closed;
    close(admin); close(peer);
    await sleep(400);

    const admin2 = await openWS();
    const joined = waitFor(admin2, m=>m.type==='room_joined', 3000);
    send(admin2, { type:'join', room:'end-c', role:'admin' });
    const j = await joined;

    // A fresh room: nobody in it, and no video carried over from last time.
    let stale = false;
    admin2.on('message', raw => { try { if (JSON.parse(raw).type==='room_video') stale = true; } catch {} });
    const p2 = await openWS();
    const pv = waitFor(p2, m=>m.type==='room_video', 1200).then(()=>true).catch(()=>false);
    send(p2, { type:'join', room:'end-c', role:'peer' });
    const carried = await pv;

    if (j.peerCount === 0 && !carried) pass('Reusing the code builds a new room, not the old one');
    else fail('Reusing the code builds a new room, not the old one', `peers=${j.peerCount} videoCarried=${carried}`);
    close(admin2); close(p2);
  } catch(e) { fail('Reusing the code builds a new room, not the old one', e.message); }
  await sleep(200);

  try {
    // Ending the session is the host's alone.
    const admin = await openWS(), peer = await openWS();
    send(admin, { type:'join', room:'end-d', role:'admin' });
    send(peer,  { type:'join', room:'end-d', role:'peer' });
    await waitFor(admin, m=>m.type==='room_joined');
    await waitFor(peer,  m=>m.type==='room_joined');

    let closedWrongly = false;
    peer.on('message', raw => { try { if (JSON.parse(raw).type==='room_closed') closedWrongly = true; } catch {} });
    send(peer, { type:'close_room' });
    await sleep(700);
    const h = await httpGet(HEALTH_URL);
    if (!closedWrongly && h.status==='ok') pass('A listener cannot end the room');
    else fail('A listener cannot end the room', `closed=${closedWrongly}`);
    close(admin); close(peer);
  } catch(e) { fail('A listener cannot end the room', e.message); }
}

// ─── Phase 12 — Handing over the host role ───────────────────────────────────
async function testPhase12() {
  phase('Phase 12 — Host Handover');

  // A listener is only eligible once it has said it is ready, so every setup here
  // has to establish that first — the same rule the UI greys rows out by.
  const ready = (ws) => send(ws, { type:'drift', ms:5, state:'ready', ready:true });

  const room = async (name, peers=1, opts={}) => {
    const admin = await openWS();
    send(admin, { type:'join', room:name, role:'admin' });
    await waitFor(admin, m=>m.type==='room_joined');
    const ps = [];
    for (let i=0;i<peers;i++) {
      const p = await openWS();
      send(p, { type:'join', room:name, role:'peer', client: opts.client || 'extension' });
      const j = await waitFor(p, m=>m.type==='room_joined');
      p.id = j.id;
      if (opts.notReady !== true) ready(p);
      ps.push(p);
    }
    await sleep(300);
    return { admin, ps };
  };

  try {
    const { admin, ps:[p1] } = await room('ho-a', 1);
    const offer = waitFor(p1, m=>m.type==='host_offer', 3000);
    send(admin, { type:'nominate', targetId: p1.id });
    const o = await offer;
    if (o.expiresIn > 0) pass('Nomination reaches the chosen listener', `expires in ${o.expiresIn}ms`);
    else fail('Nomination reaches the chosen listener', JSON.stringify(o));
    close(admin); close(p1);
  } catch(e) { fail('Nomination reaches the chosen listener', e.message); }
  await sleep(200);

  try {
    const { admin, ps:[p1] } = await room('ho-b', 1);
    const changed = waitFor(p1, m=>m.type==='host_changed', 4000);
    send(admin, { type:'nominate', targetId: p1.id });
    await waitFor(p1, m=>m.type==='host_offer', 3000);
    send(p1, { type:'nominate_response', accept:true });
    const c = await changed;
    if (c.hostId === p1.id) pass('Accepting swaps the host', `${c.previousHostId} -> ${c.hostId}`);
    else fail('Accepting swaps the host', JSON.stringify(c));

    // The swap must be real, not cosmetic: the new host's heartbeats are relayed
    // and the old host's are ignored.
    const beat = waitFor(admin, m=>m.type==='heartbeat' && m.pos===42, 3000);
    send(p1, { type:'heartbeat', pos:42, state:'playing', t:Date.now() });
    await beat;
    pass('The new host drives the room');
    close(admin); close(p1);
  } catch(e) { fail('Accepting swaps the host', e.message); }
  await sleep(200);

  try {
    const { admin, ps:[p1] } = await room('ho-c', 1);
    const declined = waitFor(admin, m=>m.type==='host_offer_declined', 4000);
    send(admin, { type:'nominate', targetId: p1.id });
    await waitFor(p1, m=>m.type==='host_offer', 3000);
    send(p1, { type:'nominate_response', accept:false });
    await declined;
    // and the room is unchanged
    const beat = waitFor(p1, m=>m.type==='heartbeat' && m.pos===7, 3000);
    send(admin, { type:'heartbeat', pos:7, state:'playing', t:Date.now() });
    await beat;
    pass('Declining leaves the host in place');
    close(admin); close(p1);
  } catch(e) { fail('Declining leaves the host in place', e.message); }
  await sleep(200);

  try {
    const { admin, ps:[p1] } = await room('ho-d', 1, { client:'mobile' });
    const err = waitFor(admin, m=>m.type==='error' && m.code==='cannot_host', 3000);
    send(admin, { type:'nominate', targetId: p1.id });
    await err;
    pass('A phone cannot be made host');
    close(admin); close(p1);
  } catch(e) { fail('A phone cannot be made host', e.message); }
  await sleep(200);

  try {
    const { admin, ps:[p1] } = await room('ho-e', 1, { notReady:true });
    const err = waitFor(admin, m=>m.type==='error' && m.code==='cannot_host', 3000);
    send(admin, { type:'nominate', targetId: p1.id });
    await err;
    pass('A listener that is not ready cannot be made host');
    close(admin); close(p1);
  } catch(e) { fail('A listener that is not ready cannot be made host', e.message); }
  await sleep(200);

  try {
    const { admin, ps:[p1, p2] } = await room('ho-f', 2);
    let leaked = false;
    p2.on('message', raw => { try { if (JSON.parse(raw).type==='host_offer') leaked = true; } catch {} });
    send(p1, { type:'nominate', targetId: p2.id });   // a listener trying to nominate
    await sleep(700);
    if (!leaked) pass('Only the host can nominate');
    else fail('Only the host can nominate', 'a peer-sent nomination was delivered');
    close(admin); close(p1); close(p2);
  } catch(e) { fail('Only the host can nominate', e.message); }
  await sleep(200);

  try {
    // Claiming is for a room whose host is absent, and only then.
    const { admin, ps:[p1] } = await room('ho-g', 1);
    const err = waitFor(p1, m=>m.type==='error' && m.code==='host_present', 3000);
    send(p1, { type:'claim' });
    await err;
    pass('A room with a host present cannot be claimed');
    close(admin); close(p1);
  } catch(e) { fail('A room with a host present cannot be claimed', e.message); }
  await sleep(200);

  try {
    const { admin, ps:[p1, p2] } = await room('ho-h', 2);
    const gone = waitFor(p1, m=>m.type==='host_status' && m.present===false, 3000);
    close(admin);
    await gone;

    const changed = waitFor(p1, m=>m.type==='host_changed', 4000);
    send(p1, { type:'claim' });
    const c = await changed;

    // The second claim arrives to a room that already has a host again.
    const err = waitFor(p2, m=>m.type==='error' && m.code==='host_present', 3000);
    send(p2, { type:'claim' });
    await err;
    if (c.hostId === p1.id) pass('A listener can claim an abandoned room, and only one wins');
    else fail('A listener can claim an abandoned room, and only one wins', JSON.stringify(c));
    close(p1); close(p2);
  } catch(e) { fail('A listener can claim an abandoned room, and only one wins', e.message); }
  await sleep(300);

  try {
    // Claiming must call off the pending close, or the room dies under its new host.
    const { admin, ps:[p1] } = await room('ho-i', 1);
    const gone = waitFor(p1, m=>m.type==='host_status' && m.present===false, 3000);
    close(admin);
    await gone;
    send(p1, { type:'claim' });
    await waitFor(p1, m=>m.type==='host_changed', 4000);

    let closed = false;
    p1.on('message', raw => { try { if (JSON.parse(raw).type==='room_closed') closed = true; } catch {} });
    await sleep(3500);   // well past the grace window the tests run with
    if (!closed) pass('Claiming cancels the pending room close');
    else fail('Claiming cancels the pending room close', 'the room closed anyway');
    close(p1);
  } catch(e) { fail('Claiming cancels the pending room close', e.message); }
  await sleep(200);

  try {
    // The original host reconnecting after a claim must be told why, in a way the
    // client can act on rather than a bare string.
    const { admin, ps:[p1] } = await room('ho-j', 1);
    const gone = waitFor(p1, m=>m.type==='host_status' && m.present===false, 3000);
    close(admin);
    await gone;
    send(p1, { type:'claim' });
    await waitFor(p1, m=>m.type==='host_changed', 4000);

    const back = await openWS();
    const err = waitFor(back, m=>m.type==='error' && m.code==='admin_taken', 3000);
    send(back, { type:'join', room:'ho-j', role:'admin' });
    await err;
    pass('A returning host is told the room was taken over');
    close(back); close(p1);
  } catch(e) { fail('A returning host is told the room was taken over', e.message); }
  await sleep(200);

  try {
    const { admin, ps:[p1] } = await room('ho-k', 1);
    send(admin, { type:'nominate', targetId: p1.id });
    await waitFor(p1, m=>m.type==='host_offer', 3000);
    const cancelled = waitFor(p1, m=>m.type==='host_offer_cancelled', 3000);
    send(admin, { type:'nominate_cancel' });
    await cancelled;
    pass('The host can cancel a pending offer');
    close(admin); close(p1);
  } catch(e) { fail('The host can cancel a pending offer', e.message); }
}

function printSummary() {
  const total  = results.length;
  const passed = results.filter(r=>r.ok).length;
  const failed = results.filter(r=>!r.ok);
  console.log(`\n${c.bold}${'─'.repeat(50)}${c.reset}`);
  console.log(`${c.bold}  Results: ${c.green}${passed} passed${c.reset}${c.bold}, ${failed.length>0?c.red:c.gray}${failed.length} failed${c.reset}${c.bold} / ${total} total${c.reset}`);
  if (failed.length>0) {
    console.log(`\n${c.red}${c.bold}  Failed:${c.reset}`);
    failed.forEach(r => { console.log(`  ${c.red}✗${c.reset} [${r.phase}] ${r.name}`); if (r.reason) console.log(`    ${c.gray}↳ ${r.reason}${c.reset}`); });
  }
  const score = Math.round(passed/total*100);
  console.log(`\n  ${c.bold}Score: ${score>=90?c.green:score>=70?c.yellow:c.red}${score}%${c.reset}`);
  if (score===100) console.log(`\n  ${c.green}${c.bold}🎻 All tests passed!${c.reset}`);
  else if (score>=70) console.log(`\n  ${c.yellow}⚠  Some issues found.${c.reset}`);
  else console.log(`\n  ${c.red}✗  Significant issues — check failures above.${c.reset}`);
  console.log(`${'─'.repeat(50)}\n`);
}

async function main() {
  console.log(`\n${c.bold}${c.orange}  Syncphony — Automated Test Suite${c.reset}`);
  console.log(`  ${c.gray}Target: ${SERVER_URL}${c.reset}\n`);
  const up = await testPhase1();
  if (!up) { printSummary(); process.exit(1); }
  await testPhase2(); await testPhase3(); await testPhase4(); await testPhase5();
  await testPhase6();
  await testPhase7();
  await testPhase8();
  await testPhase9();
  await testPhase10();
  await testPhase11();
  await testPhase12();
  printSummary();
  process.exit(results.every(r=>r.ok) ? 0 : 1);
}

main().catch(e => { console.error(`\n${c.red}${e.message}${c.reset}`); process.exit(1); });
