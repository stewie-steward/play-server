import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { boot, connect, fakeGame, tmp } from './helpers.js';
import { validateGames } from '../src/config.js';

const LEVEL = { id: 'level', label: 'Level', values: [['easy', 'Easy'], ['hard', 'Hard']], def: 'easy' };
const HERO = { id: 'hero', label: 'Hero', values: [['a', 'A'], ['b', 'B']] };
const games = (root = tmp()) => ({ games: [
  { id: 'army', name: 'Army', dir: fakeGame(path.join(root, 'army')), players: { min: 2, max: 4 }, mode: 'teams', bots: true, options: [LEVEL], picks: [HERO], turnMs: 50 },
  { id: 'duo', name: 'Duo', dir: fakeGame(path.join(root, 'duo')), players: { min: 2, max: 2 }, mode: 'versus', picks: [HERO] },
] });
const room = (c, pred, ms) => c.wait((m) => m.type === 'room' && m.code && pred(m), ms);

test('options of the session, own choices and computer seats reach the match', async () => {
  const app = await boot({ games: games() });
  try {
    const a = await connect(app, 'Ann'), b = await connect(app, 'Bob');
    assert.deepEqual(a.welcome.games[0].picks[0].values, [['a', 'A'], ['b', 'B']]);
    a.send({ type: 'room.create', game: 'army' });
    const r = await room(a, (m) => m.groups.length);
    assert.deepEqual(r.groups[0].options, { level: 'easy' });
    assert.deepEqual(r.groups[0].members[0].pick, { hero: 'a' });
    b.send({ type: 'room.join', code: r.code });
    await room(b, () => true);
    b.send({ type: 'group.join', gid: r.groups[0].id });
    b.send({ type: 'group.team', team: 0 });
    b.send({ type: 'group.pick', pick: { hero: 'b', evil: 'x' } });
    b.send({ type: 'group.bot', add: true });                                  // only the leader may
    assert.equal((await b.wait('error')).code, 'not_leader');
    a.send({ type: 'group.options', options: { level: 'hard', other: 1 } });
    a.send({ type: 'group.bot', add: true, team: 1, level: 'hard' });
    a.send({ type: 'group.bot', add: true, team: 1 });
    const full = await room(a, (m) => m.groups[0].members.length === 4);
    const bots = full.groups[0].members.filter((m) => m.bot);
    assert.deepEqual(bots.map((m) => [m.bot, m.team, m.ready, m.name]), [['hard', 1, true, 'Computer 1'], ['normal', 1, true, 'Computer 2']]);
    a.send({ type: 'group.bot', add: true, team: 1 });
    assert.equal((await a.wait('error')).code, 'group_full');
    a.send({ type: 'group.bot', id: bots[1].pid, level: 'easy', pick: { hero: 'b' } });
    b.send({ type: 'group.ready', ready: true });
    await room(a, (m) => m.groups[0].members.every((x) => x.ready) && m.groups[0].members[3]?.bot === 'easy');
    a.send({ type: 'group.start' });
    const l = await a.wait('launch');
    const ga = await connect(app, '', { pid: a.pid, token: a.token }), gb = await connect(app, '', { pid: b.pid, token: b.token });
    ga.send({ type: 'match.join', mid: l.mid });
    const st = await ga.wait('match.state');
    assert.equal(st.turnMs, 50);
    assert.deepEqual(st.options, { level: 'hard' });
    assert.deepEqual(st.players.map((p) => [p.name, p.team, p.bot, p.pick.hero]), [['Ann', 0, null, 'a'], ['Bob', 0, null, 'b'], ['Computer 1', 1, 'hard', 'a'], ['Computer 2', 1, 'easy', 'b']]);
    gb.send({ type: 'match.join', mid: l.mid });                               // the clock starts with the people, nobody waits for a computer
    await ga.wait('match.start', 1000);
    const t0 = Date.now(); const first = await ga.wait('turn');
    await ga.wait((m) => m.type === 'turn' && m.n === first.n + 20);
    const ms = (Date.now() - t0) / 20;
    assert.ok(ms > 40 && ms < 75, `a turn took ${ms} ms`);
  } finally { await app.close(); }
});

test('a session without people ends, and a game without computer seats refuses them', async () => {
  const app = await boot({ games: games() });
  try {
    const a = await connect(app, 'Ann'), b = await connect(app, 'Bob');
    a.send({ type: 'room.create', game: 'army' });
    const r = await room(a, (m) => m.groups.length);
    b.send({ type: 'room.join', code: r.code });
    a.send({ type: 'group.bot', add: true });
    await room(a, (m) => m.groups[0]?.members.length === 2);
    a.send({ type: 'group.game', game: 'duo' });                               // the computer cannot come along
    await room(a, (m) => m.groups[0]?.game === 'duo' && m.groups[0].members.length === 1 && m.groups[0].members[0].team === 0);
    a.send({ type: 'group.bot', add: true });
    assert.equal((await a.wait('error')).code, 'bad_request');
    a.send({ type: 'group.game', game: 'army' });
    a.send({ type: 'group.bot', add: true });
    await room(b, (m) => m.groups[0]?.game === 'army' && m.groups[0].members.length === 2);
    b.msgs.length = 0;
    a.send({ type: 'group.leave' });
    await room(b, (m) => m.groups.length === 0);
  } finally { await app.close(); }
});

test('games.json: bad options, picks and turn lengths are refused', () => {
  const g = (x) => ({ games: [{ id: 'x', repo: 'a/b', ...x }] });
  for (const x of [{ options: {} }, { options: [{ id: 'a', values: ['1'] }] }, { picks: [{ id: 'a b', values: ['1', '2'] }] }, { picks: [{ id: 'a', values: ['<b>', '2'] }] }, { turnMs: 20 }]) assert.throws(() => validateGames(g(x)));
  const [d] = validateGames(g({ options: [{ id: 'a', values: ['1', ['2', 'Two']], def: '2' }], startWait: 999 }));
  assert.deepEqual([d.options[0].def, d.options[0].values[0], d.turnMs, d.startWait, d.bots], ['2', ['1', '1'], 100, 180, false]);
});

test('Godot web builds: file types and compressed copies', async () => {
  const root = tmp(), dir = fakeGame(path.join(root, 'army')), wasm = Buffer.alloc(300_000, 'abc');
  fs.writeFileSync(path.join(dir, 'index.wasm'), wasm); fs.writeFileSync(path.join(dir, 'index.pck'), 'pck');
  fs.writeFileSync(path.join(dir, 'index.wasm.gz'), zlib.gzipSync(wasm));
  const app = await boot({ games: { games: [{ id: 'army', dir, players: { min: 2, max: 4 } }] } });
  const get = (p, headers = {}) => new Promise((res, rej) => http.get(app.url + p, { headers }, (r) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => res({ status: r.statusCode, h: r.headers, body: Buffer.concat(c) })); }).on('error', rej));
  try {
    const plain = await get('/army/index.wasm'), gz = await get('/army/index.wasm', { 'accept-encoding': 'gzip, br' });
    assert.equal(plain.h['content-type'], 'application/wasm'); assert.equal(plain.h['content-encoding'], undefined); assert.ok(plain.body.equals(wasm));
    assert.equal(gz.h['content-encoding'], 'gzip'); assert.equal(gz.h['content-type'], 'application/wasm'); assert.ok(zlib.gunzipSync(gz.body).equals(wasm)); assert.notEqual(gz.h.etag, plain.h.etag);
    assert.equal((await get('/army/index.wasm', { 'accept-encoding': 'gzip', 'if-none-match': gz.h.etag })).status, 304);
    assert.equal((await get('/army/index.pck')).h['content-type'], 'application/octet-stream');
    assert.equal((await get('/army/index.wasm.gz')).status, 404);
  } finally { await app.close(); }
});
