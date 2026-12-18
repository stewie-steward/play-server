import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, loadMP, connect } from './helpers.js';
import { Sim, END_TURN } from './fixtures/demo/sim.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A "browser": its own localStorage and MP client, running the demo sim through the driver like the demo page does. */
function browser(app, name, jitter = 0) {
  const ctx = loadMP();
  const WSReal = ctx.WebSocket;
  // optional network jitter: delay every incoming message by a random amount (order kept, like TCP)
  ctx.WebSocket = class extends WSReal {
    constructor(u) {
      super(u);
      let chain = Promise.resolve();
      const orig = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(WSReal.prototype), 'onmessage');
      this.on('message', (d) => { chain = chain.then(() => sleep(Math.random() * jitter)).then(() => this.onmessage && this.onmessage({ data: d.toString() })); });
    }
    set onmessage(f) { this._om = f; }
    get onmessage() { return this._om; }
  };
  const mp = new ctx.MP.Client({ url: app.wsUrl, name, WebSocket: jitter ? ctx.WebSocket : WSReal });
  const b = { mp, ctx, sim: null, st: null, drv: null, frames: 0 };
  b.attach = (mid) => {
    b.drv = mp.driver({
      ticksPerTurn: 3, hashEvery: 20,
      init(s) { b.st = s; b.sim = new Sim(s.seed, s.players); },
      applyInput(slot, d) { b.sim.act(slot, d); },
      tick() { b.sim.step(); },
      hash() { return b.sim.hash(); },
    });
    return mp.joinMatch(mid);
  };
  b.loop = setInterval(() => { if (b.drv) b.drv.pump(16); }, 4); // a fast "frame clock" so the test runs quickly
  b.stop = () => { clearInterval(b.loop); mp.close(); };
  return b;
}

test('two browsers play the demo sim in lockstep through the server, incl. jitter and a reconnect', async () => {
  const app = await boot();
  const A = browser(app, 'Alice'), B = browser(app, 'Bob', 25);
  try {
    await A.mp.connect(); await B.mp.connect();
    assert.equal(A.ctx.store['play.identity'].includes(A.mp.pid), true); // identity persisted like in localStorage
    A.mp.createRoom('wide');
    const room = await new Promise((r) => A.mp.on('room', (m) => m.code && r(m)));
    const gid = room.groups[0].id;
    B.mp.joinRoom(room.code);
    await new Promise((r) => B.mp.on('room', (m) => m.code && r(m)));
    B.mp.joinGroup(gid); B.mp.setTeam(1); B.mp.ready();
    await new Promise((r) => A.mp.on('room', (m) => m.groups[0] && m.groups[0].members.length === 2 && m.groups[0].members.every((x) => x.ready) && r()));
    const launches = [new Promise((r) => A.mp.on('launch', r)), new Promise((r) => B.mp.on('launch', r))];
    A.mp.start();
    const [la] = await Promise.all(launches);
    assert.match(la.url, /^\/wide\/\?mp=/);

    // each "game page" is a fresh client with the stored identity
    A.stop(); B.stop();
    const GA = browser(app, ''), GB = browser(app, '', 25);
    GA.ctx.store['play.identity'] = A.ctx.store['play.identity']; GB.ctx.store['play.identity'] = B.ctx.store['play.identity'];
    GA.mp.pid = A.mp.pid; GA.mp.token = A.mp.token; GB.mp.pid = B.mp.pid; GB.mp.token = B.mp.token;
    await GA.mp.connect(); await GB.mp.connect();
    await GA.attach(la.mid); await GB.attach(la.mid);
    assert.equal(GA.st.you, 0); assert.equal(GB.st.you, 1);

    // both click around (different cells, some the same, so conflicts are resolved by turn order)
    let reconnects = 0; GB.mp.on('reconnected', () => { reconnects++; });
    let ended = false;
    GA.mp.on('match.ended', () => { ended = true; });
    for (let i = 0; i < 40; i++) {
      GA.mp.input({ x: i % 16, y: (i * 3) % 16 });
      GB.mp.input({ x: (i * 5) % 16, y: i % 16 });
      if (i === 15) { // B loses the connection mid game and comes back (server-side the socket just dies)
        GB.mp.ws.close();
      }
      await sleep(40);
    }
    // wait until both have run the same number of turns
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !(GA.drv.turnsRun > 30 && GA.drv.turnsRun === GB.drv.turnsRun && GA.drv.backlog() === 0 && GB.drv.backlog() === 0)) await sleep(50);
    assert.ok(GA.drv.turnsRun > 30, 'A ran turns: ' + GA.drv.turnsRun);
    assert.equal(GB.drv.turnsRun, GA.drv.turnsRun, 'same number of turns');
    assert.equal(GA.sim.hash(), GB.sim.hash(), 'sims identical after reconnect + jitter');
    assert.ok(GA.sim.score.some((s) => s > 0));
    assert.equal(GA.drv.desync, null); assert.equal(GB.drv.desync, null);
    assert.equal(reconnects, 1, 'B really reconnected');
    assert.equal(GA.drv.ready, true);
    // an independent replay from seed + the server's log equals the live state
    const st = GA.mp.matchState; const log = app.hub.matches.get(la.mid).log;
    const ref = new Sim(st.seed, st.players);
    for (let n = 0; n < GA.drv.turnsRun; n++) { for (const [slot, d] of log[n] || []) ref.act(slot, d); for (let k = 0; k < 3; k++) ref.step(); }
    assert.equal(ref.hash(), GA.sim.hash(), 'server log replay matches');
    assert.ok(END_TURN > 0);
    GA.stop(); GB.stop();
  } finally { A.stop(); B.stop(); await app.close(); }
});

test('abandoned and ended matches are cleaned up', async () => {
  const app = await boot();
  try {
    const a = await connect(app, 'A'); const b = await connect(app, 'B');
    a.send({ type: 'room.create', game: 'duel' });
    const r = await a.wait((m) => m.type === 'room' && m.code);
    b.send({ type: 'room.join', code: r.code });
    const rb = await b.wait((m) => m.type === 'room' && m.players && m.players.length === 2);
    b.send({ type: 'group.join', gid: rb.groups[0].id }); b.send({ type: 'group.ready', ready: true });
    await a.wait((m) => m.type === 'room' && m.groups[0].members.length === 2 && m.groups[0].members[1].ready);
    a.send({ type: 'group.start' });
    const l = await a.wait('launch');
    const match = app.hub.matches.get(l.mid);
    assert.ok(match);
    // nobody ever joined the match page: clock does not run, no turns pile up
    await sleep(350);
    assert.equal(match.turn, 0);
    match.lastJoined = Date.now() - 31 * 60_000;
    app.hub.sweep();
    assert.equal(app.hub.matches.has(l.mid), false);
    const lobby = await a.wait((m) => m.type === 'room' && m.groups[0] && m.groups[0].state === 'lobby' && m.groups[0].lastResult);
    assert.deepEqual(lobby.groups[0].lastResult.result, { abandoned: true });
    // joining a finished/unknown match gives a clear error
    a.send({ type: 'match.join', mid: l.mid });
    assert.equal((await a.next('error')).code, 'no_match');
  } finally { await app.close(); }
});

test('a missing player does not hold the match forever', async () => {
  const app = await boot();
  app.hub.startWaitMs = 300;
  try {
    const a = await connect(app, 'A'); const b = await connect(app, 'B');
    a.send({ type: 'room.create', game: 'duel' });
    const r = await a.wait((m) => m.type === 'room' && m.code);
    b.send({ type: 'room.join', code: r.code });
    const rb = await b.wait((m) => m.type === 'room' && m.players && m.players.length === 2);
    b.send({ type: 'group.join', gid: rb.groups[0].id }); b.send({ type: 'group.ready', ready: true });
    await a.wait((m) => m.type === 'room' && m.groups[0].members.length === 2 && m.groups[0].members[1].ready);
    a.send({ type: 'group.start' });
    const l = await a.wait('launch');
    const ga = await connect(app, '', { pid: a.pid, token: a.token });
    ga.send({ type: 'match.join', mid: l.mid });
    const st = await ga.wait('match.start', 2000);
    assert.deepEqual(st.late, [1]);
    await ga.wait('turn');
  } finally { await app.close(); }
});
