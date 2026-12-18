import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { boot, connect, tmp, fakeGame, DEFAULT_GAMES } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const roomMsg = (c, pred) => c.wait((m) => m.type === 'room' && pred(m));

async function twoInRoom(app, game = 'duel') {
  const a = await connect(app, 'Alice');
  const b = await connect(app, 'Bob');
  a.send({ type: 'room.create', game });
  const ra = await a.wait((m) => m.type === 'room' && m.code);
  b.send({ type: 'room.join', code: ra.code });
  const rb = await roomMsg(b, (m) => m.code && m.players.length === 2);
  return { a, b, code: ra.code, gid: rb.groups[0].id };
}

test('chat: history on joining, live messages, system lines, sanitising and rate limit', async () => {
  const app = await boot();
  try {
    const a = await connect(app, 'Alice');
    a.send({ type: 'chat', text: 'nobody here' });
    assert.equal((await a.next('error')).code, 'no_room');
    a.send({ type: 'room.create' });
    const hist = await a.wait('chat.history');
    assert.deepEqual(hist.msgs, []);
    await a.wait((m) => m.type === 'chat' && m.m.sys && m.m.text === 'Alice joined');
    a.send({ type: 'chat', text: '  hello   <b>there</b>‮\u0007 ' });
    const m1 = await a.wait((m) => m.type === 'chat' && !m.m.sys);
    assert.equal(m1.m.text, 'hello <b>there</b>'); // text only: the client must never render it as HTML
    assert.equal(m1.m.name, 'Alice'); assert.equal(m1.m.pid, a.pid);
    a.send({ type: 'chat', text: '   ' });   // empty after cleaning: ignored, no error
    a.send({ type: 'chat', text: 'x'.repeat(500) });
    const m2 = await a.wait((m) => m.type === 'chat' && m.m.text.startsWith('xxx'));
    assert.equal(m2.m.text.length, 200);
    // a joiner gets the history first and sees the live messages
    const code = (await a.wait((m) => m.type === 'room' && m.code)).code;
    const b = await connect(app, 'Bob');
    b.send({ type: 'room.join', code });
    const hb = await b.wait('chat.history');
    assert.deepEqual(hb.msgs.filter((x) => !x.sys).map((x) => x.text.slice(0, 5)), ['hello', 'xxxxx']);
    b.send({ type: 'chat', text: 'hi Alice' });
    assert.equal((await a.wait((m) => m.type === 'chat' && m.m.text === 'hi Alice')).m.name, 'Bob');
    // rate limit: a burst is cut off with an error, not a disconnect
    a.msgs.length = 0;
    for (let i = 0; i < 12; i++) b.send({ type: 'chat', text: 'spam ' + i });
    assert.equal((await b.wait((m) => m.type === 'error' && m.ref === 'chat')).code, 'rate_limited');
    // leaving is announced
    b.send({ type: 'room.leave' });
    await a.wait((m) => m.type === 'chat' && m.m.sys && m.m.text === 'Bob left');
    // history is capped
    for (let i = 0; i < 60; i++) { app.hub.rooms.get(code).chat.length; app.hub.chatPush(app.hub.rooms.get(code), { sys: true, text: 's' + i }); }
    assert.equal(app.hub.rooms.get(code).chat.length, 50);
    // a player in no room does not receive room chat
    const c = await connect(app, 'Cy');
    app.hub.chatPush(app.hub.rooms.get(code), { sys: true, text: 'only the room' });
    await sleep(100);
    assert.equal(c.msgs.some((m) => m.type === 'chat'), false);
  } finally { await app.close(); }
});

test('chat history is sent again when a player reconnects into a room', async () => {
  const app = await boot();
  try {
    const { a, b } = await twoInRoom(app);
    a.send({ type: 'chat', text: 'before the drop' });
    await b.wait((m) => m.type === 'chat' && m.m.text === 'before the drop');
    b.close(); await b.closedP;
    const b2 = await connect(app, '', { pid: b.pid, token: b.token });
    const h = await b2.wait('chat.history');
    assert.ok(h.msgs.some((x) => x.text === 'before the drop'));
  } finally { await app.close(); }
});

test('game session leader stays ready when the game or options change, and the others are reset', async () => {
  const app = await boot();
  try {
    const { a, b, gid } = await twoInRoom(app, 'duel');
    b.send({ type: 'group.join', gid });
    b.send({ type: 'group.ready', ready: true });
    await roomMsg(a, (m) => m.groups[0].members.length === 2 && m.groups[0].members.every((x) => x.ready));
    a.send({ type: 'group.game', game: 'coop2' });
    const r = await roomMsg(a, (m) => m.groups[0].game === 'coop2');
    const lead = r.groups[0].members.find((x) => x.pid === a.pid), other = r.groups[0].members.find((x) => x.pid === b.pid);
    assert.equal(lead.ready, true, 'leader is never "not ready"');
    assert.equal(other.ready, false);
    a.send({ type: 'group.options', options: { x: 1 } });
    const r2 = await roomMsg(a, (m) => m.groups[0].options.x === 1);
    assert.equal(r2.groups[0].members.find((x) => x.pid === a.pid).ready, true);
    // changing the leader's own team (teams game) keeps him ready too
    a.send({ type: 'group.game', game: 'wide' });
    await roomMsg(a, (m) => m.groups[0].game === 'wide');
    a.send({ type: 'group.team', team: 1 });
    const r3 = await roomMsg(a, (m) => m.groups[0].members.find((x) => x.pid === a.pid).team === 1);
    assert.equal(r3.groups[0].members.find((x) => x.pid === a.pid).ready, true);
    // the player-facing messages say "game session"
    b.send({ type: 'group.kick', pid: a.pid });
    const e = await b.wait('error');
    assert.match(e.msg, /session/);
  } finally { await app.close(); }
});

test('a game that does not load mp.v1.js is single player: listed, served, but no game session for it', async () => {
  const root = tmp();
  const cfg = DEFAULT_GAMES(root);
  const solo = path.join(root, 'solo');
  fs.mkdirSync(solo); fs.writeFileSync(path.join(solo, 'index.html'), '<!doctype html><title>solo</title>');
  cfg.games.push({ id: 'solo', name: 'Solo', dir: solo, players: { min: 2, max: 2 }, mode: 'versus' });
  const forced = path.join(root, 'forced');
  fs.mkdirSync(forced); fs.writeFileSync(path.join(forced, 'index.html'), '<!doctype html><title>forced</title>');
  cfg.games.push({ id: 'forced', name: 'Forced', dir: forced, players: { min: 2, max: 2 }, mode: 'versus', multiplayer: true });
  cfg.games.find((g) => g.id === 'coop2').multiplayer = false;
  const app = await boot({ games: cfg });
  try {
    const list = (await (await fetch(app.url + '/api/games')).json()).games;
    assert.equal(list.find((g) => g.id === 'solo').multiplayer, false);
    assert.equal(list.find((g) => g.id === 'forced').multiplayer, true);
    assert.equal(list.find((g) => g.id === 'duel').multiplayer, true);
    assert.equal(list.find((g) => g.id === 'coop2').multiplayer, false); // config beats detection
    assert.equal((await fetch(app.url + '/solo/')).status, 200);
    const a = await connect(app, 'Alice');
    a.send({ type: 'room.create', game: 'solo' });
    const r = await a.wait((m) => m.type === 'room' && m.code);
    assert.equal(r.groups.length, 0, 'no session was created for the single player game');
    a.send({ type: 'group.create', game: 'solo' });
    assert.equal((await a.next('error')).code, 'bad_game');
    a.send({ type: 'group.create', game: 'duel' });
    await roomMsg(a, (m) => m.groups.length === 1);
    a.send({ type: 'group.game', game: 'solo' });
    assert.equal((await a.next('error')).code, 'bad_game');
  } finally { await app.close(); }
});

test('an old games.json that still lists the removed demo game (dir public/demo) hides it instead of failing', async () => {
  const root = tmp();
  const cfg = DEFAULT_GAMES(root);
  cfg.games.push({ id: 'demo', name: 'Demo (lockstep test)', dir: 'public/demo', enabled: true, players: { min: 1, max: 8 }, mode: 'coop' });
  const app = await boot({ games: cfg });
  try {
    const list = (await (await fetch(app.url + '/api/games')).json()).games;
    assert.equal(list.some((g) => g.id === 'demo'), false);
    assert.equal((await fetch(app.url + '/demo/')).status, 503);
    const a = await connect(app, 'Alice');
    assert.equal(a.welcome.games.some((g) => g.id === 'demo'), false);
    a.send({ type: 'room.create', game: 'demo' });
    const r = await a.wait((m) => m.type === 'room' && m.code);
    assert.equal(r.groups.length, 0);
  } finally { await app.close(); }
});
