import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, connect, TC } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const roomMsg = (c, pred) => c.wait((m) => m.type === 'room' && pred(m));

async function hostAndJoin(app, game = 'duel') {
  const a = await connect(app, 'Alice');
  const b = await connect(app, 'Bob');
  a.send({ type: 'room.create', game });
  const ra = await a.wait((m) => m.type === 'room' && m.code);
  b.send({ type: 'room.join', code: ra.code.toLowerCase() });
  const rb = await roomMsg(b, (m) => m.code && m.players.length === 2);
  return { a, b, code: ra.code, gid: rb.groups[0].id };
}

test('identity: new pid/token, same identity on reconnect, forged token gets a new identity, survives restart with same secret', async () => {
  const app = await boot();
  try {
    const a = await connect(app, '  Al<b>ice  the very long name ');
    assert.match(a.pid, /^[0-9a-f]{16}$/);
    assert.match(a.welcome.token, /^[0-9a-f]{32}$/);
    assert.ok(a.welcome.name.length <= 12 && !/[<>]/.test(a.welcome.name));
    assert.equal(a.welcome.short, a.pid.slice(0, 4).toUpperCase());
    // same identity, old socket gets replaced
    const a2 = await connect(app, '', { pid: a.pid, token: a.welcome.token });
    assert.equal(a2.pid, a.pid);
    assert.equal(a2.welcome.token, undefined);
    assert.equal((await a.closedP).code, 4000);
    // forged token
    const f = await connect(app, 'Eve', { pid: a.pid, token: '0'.repeat(32) });
    assert.notEqual(f.pid, a.pid);
    // restart with the same secret keeps the identity valid
    const { pid, welcome } = a;
    await app.close();
    const app2 = await boot({ opts: { secret: 'test-secret' } });
    const again = await connect(app2, '', { pid, token: welcome.token });
    assert.equal(again.pid, pid);
    again.close();
    await app2.close();
  } finally { await app.close().catch(() => {}); }
});

test('room, group, ready/size rules, launch, lockstep turns', async () => {
  const app = await boot();
  try {
    const { a, b, code, gid } = await hostAndJoin(app, 'duel');
    assert.match(code, /^[A-HJ-NP-Z2-9]{4}$/);
    // joined room via lowercase code, host group exists, Bob is not in it yet
    a.send({ type: 'group.start' });
    assert.equal((await a.next('error')).code, 'too_few');
    b.send({ type: 'group.join', gid });
    await roomMsg(a, (m) => m.groups[0].members.length === 2);
    a.send({ type: 'group.start' });
    assert.equal((await a.next('error')).code, 'not_ready');
    b.send({ type: 'group.start' });
    assert.equal((await b.next('error')).code, 'not_leader');
    b.send({ type: 'group.ready', ready: true });
    await roomMsg(a, (m) => m.groups[0].members.every((x) => x.ready));
    // third player cannot join a full 2 player group
    const c = await connect(app, 'Cy');
    c.send({ type: 'room.join', code });
    await roomMsg(c, (m) => m.code);
    c.send({ type: 'group.join', gid });
    assert.equal((await c.next('error')).code, 'group_full');
    a.msgs.length = 0; b.msgs.length = 0;
    a.send({ type: 'group.start' });
    const la = await a.wait('launch'); const lb = await b.wait('launch');
    assert.equal(la.mid, lb.mid);
    assert.equal(la.url, `/duel/?mp=${la.mid}`);
    // game page connections: new sockets, same identities
    const ga = await connect(app, '', { pid: a.pid, token: a.token });
    const gb = await connect(app, '', { pid: b.pid, token: b.token });
    ga.send({ type: 'match.join', mid: la.mid });
    const sa = await ga.wait('match.state');
    assert.equal(sa.you, 0); assert.equal(sa.players.length, 2);
    assert.equal(sa.started, false);
    // the clock is held until the other seat has loaded its page too
    ga.send({ type: 'match.input', d: { x: 0 } });
    await sleep(350);
    assert.equal(ga.msgs.some((m) => m.type === 'turn'), false, 'no turns before everybody joined');
    assert.deepEqual(sa.players.map((p) => p.team), [0, 1]); // versus: own team each
    gb.send({ type: 'match.join', mid: la.mid });
    const sb = await gb.wait('match.state');
    assert.equal(sb.you, 1); assert.equal(sb.seed, sa.seed);
    assert.deepEqual((await ga.wait('match.start')).late, []);
    assert.equal((await gb.wait('match.start')).turn, 0);
    // inputs end up in turns, in order, with the sender's slot
    ga.send({ type: 'match.input', d: { x: 1 } });
    gb.send({ type: 'match.input', d: { x: 2 } });
    const t = await ga.wait((m) => m.type === 'turn' && m.i.length > 0);
    const tb = await gb.wait((m) => m.type === 'turn' && m.n === t.n);
    assert.deepEqual(t, tb);
    assert.equal(t.n, 0);                       // the early input is part of turn 0, nothing ran before
    assert.deepEqual(t.i[0], [0, { x: 0 }]);
    // the other two may have come just after the first turn went out
    const inputs = () => ga.msgs.filter((m) => m.type === 'turn').flatMap((m) => m.i);
    for (let i = 0; i < 40 && inputs().length < 3; i++) await sleep(25);
    assert.deepEqual(inputs().map((x) => x[0]).sort(), [0, 0, 1]);
    // turn numbers are gapless and ~10/s
    await sleep(500);
    const ns = ga.msgs.filter((m) => m.type === 'turn').map((m) => m.n);
    for (let i = 1; i < ns.length; i++) assert.equal(ns[i], ns[i - 1] + 1);
    assert.ok(ns.length >= 4 && ns.length <= 9, 'turns: ' + ns.length);
    // matching hashes: no desync, differing hash: desync to everyone
    const n0 = ns[1];
    ga.send({ type: 'match.hash', n: n0, h: 'abc' }); gb.send({ type: 'match.hash', n: n0, h: 'abc' });
    await sleep(100);
    assert.equal(ga.msgs.some((m) => m.type === 'desync'), false);
    ga.send({ type: 'match.hash', n: ns[2], h: 'abc' }); gb.send({ type: 'match.hash', n: ns[2], h: 'xyz' });
    const d = await ga.wait('desync'); await gb.wait('desync');
    assert.equal(d.n, ns[2]);
    // a spectator-less outsider cannot join
    c.send({ type: 'match.join', mid: la.mid });
    assert.equal((await c.next('error')).code, 'not_in_match');
    // reconnect: B drops and rejoins, gets the full log and presence update
    gb.close(); await gb.closedP;
    const pres = await ga.wait((m) => m.type === 'match.presence' && !m.online);
    assert.equal(pres.slot, 1);
    const gb2 = await connect(app, '', { pid: b.pid, token: b.token });
    gb2.send({ type: 'match.join', mid: la.mid });
    const sb2 = await gb2.wait('match.state');
    assert.equal(sb2.you, 1);
    assert.equal(Object.values(sb2.log).flat().length, 3);     // whatever turns they came in
    assert.equal(sb2.started, true);
    assert.ok(sb2.turn > t.n);
    // end: first report wins, group goes back to the lobby
    ga.send({ type: 'match.end', result: { winner: 0 } });
    const e = await gb2.wait('match.ended');
    assert.deepEqual(e.result, { winner: 0 });
    const back = await roomMsg(ga, (m) => m.groups[0] && m.groups[0].state === 'lobby' && m.groups[0].lastResult);
    assert.equal(back.groups[0].members.find((x) => x.pid === b.pid).ready, false);
    ga.send({ type: 'match.input', d: { x: 3 } }); // ignored after the end
    for (const x of [a, b, c, ga, gb2]) x.close();
  } finally { await app.close(); }
});

test('team and coop modes: team assignment and validation', async () => {
  const app = await boot();
  try {
    const { a, b, code } = await hostAndJoin(app, 'wide');
    const gid = (await roomMsg(a, (m) => m.groups.length)).groups[0].id;
    b.send({ type: 'group.join', gid });
    b.send({ type: 'group.ready', ready: true });
    // both on team 0 -> refuse
    a.send({ type: 'group.team', team: 0 }); b.send({ type: 'group.team', team: 0 });
    await sleep(100);
    b.send({ type: 'group.ready', ready: true });
    await roomMsg(a, (m) => m.groups[0].members.length === 2 && m.groups[0].members.every((x) => x.ready && x.team === 0));
    a.send({ type: 'group.start' });
    assert.equal((await a.next('error')).code, 'one_team');
    b.send({ type: 'group.team', team: 1 });
    b.send({ type: 'group.ready', ready: true });
    await roomMsg(a, (m) => m.groups[0].members.find((x) => x.pid === b.pid).ready && m.groups[0].members.find((x) => x.pid === b.pid).team === 1);
    a.send({ type: 'group.start' });
    const l = await a.wait('launch');
    const g = await connect(app, '', { pid: a.pid, token: a.token });
    g.send({ type: 'match.join', mid: l.mid });
    const st = await g.wait('match.state');
    assert.deepEqual(st.players.map((p) => p.team), [0, 1]);
    // team message on a game without teams is refused
    const c = await connect(app, 'C'); const d = await connect(app, 'D');
    c.send({ type: 'room.create', game: 'coop2' });
    const cr = await c.wait((m) => m.type === 'room' && m.code);
    d.send({ type: 'room.join', code: cr.code });
    const dr = await roomMsg(d, (m) => m.code && m.groups.length);
    c.send({ type: 'group.team', team: 1 });
    assert.equal((await c.next('error')).code, 'bad_request');
    d.send({ type: 'group.join', gid: dr.groups[0].id });
    d.send({ type: 'group.ready', ready: true });
    await roomMsg(c, (m) => m.groups[0].members.length === 2 && m.groups[0].members.every((x) => x.ready));
    c.send({ type: 'group.start' });
    const cl = await c.wait('launch');
    const cg = await connect(app, '', { pid: c.pid, token: c.token });
    cg.send({ type: 'match.join', mid: cl.mid });
    assert.deepEqual((await cg.wait('match.state')).players.map((p) => p.team), [0, 0]); // coop: one team
    // leader changes game and options
    c.close(); d.close();
  } finally { await app.close(); }
});

test('leader handover, kick, change game and options, leaving rooms', async () => {
  const app = await boot();
  try {
    const { a, b, gid } = await hostAndJoin(app, 'wide');
    b.send({ type: 'group.join', gid });
    await roomMsg(a, (m) => m.groups[0].members.length === 2);
    b.send({ type: 'group.game', game: 'duel' });
    assert.equal((await b.next('error')).code, 'not_leader');
    a.send({ type: 'group.game', game: 'nope' });
    assert.equal((await a.next('error')).code, 'bad_game');
    a.send({ type: 'group.game', game: 'off' }); // disabled games cannot be chosen
    assert.equal((await a.next('error')).code, 'bad_game');
    a.send({ type: 'group.options', options: { difficulty: 'hard', income: 3 } });
    const o = await roomMsg(a, (m) => m.groups[0] && m.groups[0].options.income === 3);
    assert.equal(o.groups[0].options.difficulty, 'hard');
    a.send({ type: 'group.options', options: { evil: { nested: 1 } } });
    assert.equal((await a.next('error')).code, 'bad_request');
    a.send({ type: 'group.game', game: 'duel' });
    await roomMsg(a, (m) => m.groups[0] && m.groups[0].game === 'duel');
    // leader leaves group: B becomes leader
    a.send({ type: 'group.leave' });
    const r = await roomMsg(b, (m) => m.groups[0] && m.groups[0].members.length === 1);
    assert.equal(r.groups[0].leader, b.pid);
    // A leaves room entirely, B alone; B kicks nobody; then B leaves -> room gone
    a.send({ type: 'room.leave' });
    await a.wait((m) => m.type === 'room' && m.code === null);
    b.send({ type: 'room.leave' });
    await b.wait((m) => m.type === 'room' && m.code === null);
    assert.equal(app.hub.rooms.size, 0);
    // kick
    const { a: a2, b: b2, gid: g2 } = await hostAndJoin(app, 'wide');
    b2.send({ type: 'group.join', gid: g2 });
    await roomMsg(a2, (m) => m.groups[0].members.length === 2);
    a2.send({ type: 'group.kick', pid: b2.pid });
    await b2.wait('kicked');
    await roomMsg(a2, (m) => m.groups[0].members.length === 1);
  } finally { await app.close(); }
});

test('invite info endpoint and wrong-code rate limit', async () => {
  const app = await boot();
  try {
    const a = await connect(app, 'A');
    a.send({ type: 'room.create', game: 'duel' });
    const r = await a.wait((m) => m.type === 'room' && m.code);
    const info = await (await fetch(`${app.url}/api/room/${r.code}`)).json();
    assert.deepEqual(info, { code: r.code, players: 1, game: 'duel' });
    assert.equal((await fetch(`${app.url}/api/room/ZZZZ`)).status, 404);
    const b = await connect(app, 'B');
    let limited = false;
    for (let i = 0; i < 12; i++) {
      b.send({ type: 'room.join', code: 'ZZZ' + i });
      const e = await b.next('error');
      if (e.code === 'rate_limited') { limited = true; break; }
      assert.equal(e.code, 'no_room');
    }
    assert.ok(limited, 'wrong codes must be rate limited');
  } finally { await app.close(); }
});
