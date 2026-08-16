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
    const other = await openWS();
    send(other, { type: 'join', room: 'other-room', role: 'peer' });
    await waitFor(other, m => m.type === 'room_joined');
    send(admin, { type: 'heartbeat', pos: 10, state: 'playing', t: Date.now() });
    let got = false;
    other.on('message', raw => { try { if (JSON.parse(raw).type==='heartbeat') got=true; } catch {} });
    await sleep(400);
    if (!got) pass('Room isolation — heartbeats stay in room');
    else fail('Room isolation', 'heartbeat leaked to other room');
    close(other);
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
    const p = waitFor(peer, m=>m.type==='heartbeat'&&m.state==='paused', 3000);
    admin.terminate();
    const msg = await p;
    if (msg.state==='paused') pass('Admin crash → peers get pause signal');
    else fail('Admin crash → peers get pause signal');
    close(peer);
  } catch(e) { fail('Admin crash → peers get pause signal', e.message); }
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
    const ws = await openWS();
    const h1 = await httpGet(HEALTH_URL);
    send(ws, { type:'join', room:'mobile-test', role:'peer' });
    await waitFor(ws, m=>m.type==='room_joined');
    pass('Mobile peer (no admin) joins room without error');
    close(ws);
  } catch(e) { fail('Mobile peer joins room without admin', e.message); }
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
  printSummary();
  process.exit(results.every(r=>r.ok) ? 0 : 1);
}

main().catch(e => { console.error(`\n${c.red}${e.message}${c.reset}`); process.exit(1); });
