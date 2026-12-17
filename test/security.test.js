import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, connect, TC } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('origin check: same host allowed, foreign origin refused, allow-list works, no origin (tools) allowed', async () => {
  const app = await boot();
  try {
    const host = `127.0.0.1:${app.port}`;
    const ok = await connect(app, 'A', {}, { origin: `http://${host}` });
    assert.ok(ok.pid);
    await assert.rejects(connect(app, 'B', {}, { origin: 'https://evil.example' }), /403/);
    await assert.rejects(new TC(app.wsUrl.replace('/ws', '/other')).ready, /404/);
    ok.close();
  } finally { await app.close(); }
  const app2 = await boot({ opts: { allowedOrigins: 'https://stewie-steward.github.io' } });
  try {
    const c = await connect(app2, 'A', {}, { origin: 'https://stewie-steward.github.io' });
    assert.ok(c.pid);
    c.close();
  } finally { await app2.close(); }
});

test('protocol abuse: hello first, bad json, binary, oversize, flood', async () => {
  const app = await boot();
  try {
    const c1 = new TC(app.wsUrl); await c1.ready;
    c1.send({ type: 'room.create' });
    assert.equal((await c1.closedP).code, 4004);

    const c2 = new TC(app.wsUrl); await c2.ready;
    c2.send('not json');
    assert.equal((await c2.closedP).code, 4003);

    const c3 = new TC(app.wsUrl); await c3.ready;
    c3.ws.send(Buffer.from([1, 2, 3]));
    assert.equal((await c3.closedP).code, 4002);

    const c4 = await connect(app, 'Big');
    c4.send({ type: 'match.input', d: 'x'.repeat(5000) });
    assert.equal((await c4.closedP).code, 1009); // message too big

    const c5 = await connect(app, 'Flood');
    for (let i = 0; i < 200; i++) c5.send({ type: 'ping', t: i });
    await sleep(200);
    assert.ok(c5.msgs.some((m) => m.type === 'error' && m.code === 'rate_limited'));
    assert.ok(c5.msgs.filter((m) => m.type === 'pong').length < 120);

    const c6 = await connect(app, 'Twice');
    c6.send({ type: 'hello' });
    assert.equal((await c6.closedP).code, 4004);

    const c7 = new TC(app.wsUrl); await c7.ready; // never says hello
    c7.close();
  } finally { await app.close(); }
});

test('connection limit per ip', async () => {
  const app = await boot({ opts: { maxConnPerIp: 3 } });
  try {
    const cs = [];
    for (let i = 0; i < 3; i++) cs.push(await connect(app, 'n' + i));
    await assert.rejects(new TC(app.wsUrl).ready, /429/);
    cs[0].close(); await cs[0].closedP; await sleep(50);
    const again = await connect(app, 'again');
    assert.ok(again.pid);
  } finally { await app.close(); }
});

test('stale players leave the room, shutdown notifies clients', async () => {
  const app = await boot();
  try {
    const a = await connect(app, 'A'); const b = await connect(app, 'B');
    a.send({ type: 'room.create', game: 'duel' });
    const r = await a.wait((m) => m.type === 'room' && m.code);
    b.send({ type: 'room.join', code: r.code });
    await b.wait((m) => m.type === 'room' && m.players && m.players.length === 2);
    // B goes offline; after the grace period the sweeper removes B from the room
    b.close(); await b.closedP;
    const pb = app.hub.players.get(b.pid);
    pb.offlineSince = Date.now() - 61_000;
    app.hub.sweep();
    const room = await a.wait((m) => m.type === 'room' && m.players && m.players.length === 1);
    assert.equal(room.players[0].pid, a.pid);
    // shutdown frame
    const closing = a.wait('server.shutdown');
    const p = app.close();
    assert.equal((await closing).reconnectMs, 3000);
    assert.equal((await a.closedP).code, 1012);
    await p;
  } finally { await app.close().catch(() => {}); }
});
