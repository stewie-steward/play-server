// Smoke test against a running server: node scripts/smoke.mjs http://127.0.0.1:8080
import WebSocket from 'ws';
const base = process.argv[2] || 'http://127.0.0.1:8080';
const fail = (m) => { console.error('SMOKE FAIL:', m); process.exit(1); };
const get = async (p) => { const r = await fetch(base + p); if (!r.ok) fail(`${p} -> ${r.status}`); return r; };

const health = await (await get('/health')).json();
if (!health.ok) fail('health not ok');
const games = await (await get('/api/games')).json();
if (!games.games.some((g) => g.id === 'col-strat')) fail('col-strat missing from the game list');
if (games.games.some((g) => g.id === 'demo')) fail('demo game must be gone');
if (games.games.some((g) => g.id === 'cultivation-secrets')) fail('cultivation-secrets must be gone');
await get('/library/games.js');
if (!(await (await get('/library/app.js')).text()).includes('window.LIBRARY')) fail('the library cannot be shown in the hub');
await get('/library/library.css');
await get('/');
await get('/mp.v1.js');
await get('/col-strat/');
await get('/col-strat/sim.js');
await get('/spike/');
const sp = await (await get('/api/spike/col-strat')).json();
if (!sp.checkpoints || sp.checkpoints.length < 10) fail('spike reference run');

const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws');
const welcome = await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('ws timeout')), 8000);
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', name: 'smoke' })));
  ws.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'welcome') { clearTimeout(t); res(m); } });
  ws.on('error', rej);
}).catch((e) => fail(e.message));
if (!/^[0-9a-f]{16}$/.test(welcome.pid)) fail('bad pid');
ws.send(JSON.stringify({ type: 'room.create' }));
const room = await new Promise((res) => ws.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'room' && m.code) res(m); }));
ws.send(JSON.stringify({ type: 'chat', text: 'smoke hello' }));
await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('no chat echo')), 4000); ws.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'chat' && m.m.text === 'smoke hello') { clearTimeout(t); res(); } }); }).catch((e) => fail(e.message));
const info = await (await get('/api/room/' + room.code)).json();
if (info.players !== 1) fail('room info');
ws.close();
console.log('smoke ok', JSON.stringify(health));
process.exit(0);
