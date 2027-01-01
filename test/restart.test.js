import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { boot, connect, tmp, fakeGame } from './helpers.js';
import { start } from '../src/server.js';
import { GameStore } from '../src/games.js';

const roomMsg = (c, pred) => c.wait((m) => m.type === 'room' && pred(m));

async function playing(app) {
  const a = await connect(app, 'Alice'), b = await connect(app, 'Bob');
  a.send({ type: 'room.create', game: 'duel' });
  const ra = await a.wait((m) => m.type === 'room' && m.code);
  b.send({ type: 'room.join', code: ra.code });
  const rb = await roomMsg(b, (m) => m.code && m.players.length === 2);
  b.send({ type: 'group.join', gid: rb.groups[0].id });
  b.send({ type: 'group.ready', ready: true });
  await roomMsg(a, (m) => m.groups[0].members.length === 2 && m.groups[0].members.every((x) => x.ready));
  a.send({ type: 'chat', text: 'before the restart' });
  a.send({ type: 'group.start' });
  const { mid } = await a.wait('launch');
  a.send({ type: 'match.join', mid }); b.send({ type: 'match.join', mid });
  await b.wait('match.start');
  return { a, b, mid, code: ra.code };
}

test('a restart keeps rooms, chat and the running match; the clock waits for the players', async () => {
  const app = await boot({ opts: { persist: true } });
  const again = { port: 0, host: '127.0.0.1', dataDir: path.join(app.root, 'data'), gamesConfig: path.join(app.root, 'games.json'), secret: 'test-secret', library: 'off', persist: true };
  let app2;
  try {
    const { a, b, mid, code } = await playing(app);
    a.send({ type: 'match.input', d: 'jump' });
    const t = await a.wait((m) => m.type === 'turn' && m.i.length);
    await app.close();
    assert.equal((await a.wait('server.shutdown')).resume, true);
    app2 = await start(again);
    app2.wsUrl = `ws://127.0.0.1:${app2.port}/ws`;
    const a2 = await connect(app2, '', { pid: a.pid, token: a.token });
    assert.equal(a2.welcome.room.code, code);
    assert.equal(a2.welcome.match.mid, mid);
    assert.ok((await a2.wait('chat.history')).msgs.some((m) => m.text === 'before the restart'));
    a2.send({ type: 'match.join', mid });
    const st = await a2.wait('match.state');
    assert.deepEqual(st.log[t.n], [[0, 'jump']]);
    assert.ok(st.turn > t.n);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(a2.msgs.filter((m) => m.type === 'turn').length, 0, 'the clock waits for the second player');
    const b2 = await connect(app2, '', { pid: b.pid, token: b.token });
    b2.send({ type: 'match.join', mid });
    assert.equal((await b2.wait('turn')).n, st.turn);
    a2.close(); b2.close();
  } finally { await app.close().catch(() => {}); await app2?.close(); }
});

test('without a volume nobody is told that the match goes on', async () => {
  const app = await boot();
  try {
    const { a } = await playing(app);
    await app.close();
    assert.equal((await a.wait('server.shutdown')).resume, false);
  } finally { await app.close().catch(() => {}); }
});

test('an update of a game waits until its match is over', async () => {
  const dir = tmp(), src = path.join(dir, 'src', 'repo-main');
  fakeGame(src, 'one');
  const { execFileSync } = await import('node:child_process');
  const pack = () => execFileSync('tar', ['-czf', path.join(dir, 'g.tgz'), '-C', path.join(dir, 'src'), 'repo-main']);
  const http = await import('node:http');
  const srv = http.createServer((q, r) => r.end(fs.readFileSync(path.join(dir, 'g.tgz'))));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  let busy = false;
  const store = new GameStore({ appDir: dir, cacheDir: path.join(dir, 'cache'), archiveUrl: `http://127.0.0.1:${srv.address().port}/{repo}/{ref}`, hold: () => busy });
  const games = [{ id: 'g', enabled: true, repo: 'a/b', ref: 'main' }];
  const page = () => fs.readFileSync(path.join(store.rootOf('g'), 'index.html'), 'utf8');
  try {
    pack(); await store.sync(games);
    assert.match(page(), /one/);
    busy = true; fakeGame(src, 'two'); pack();
    await store.sync(games);
    store.applyPending();
    assert.match(page(), /one/);
    busy = false; store.applyPending();
    assert.match(page(), /two/);
  } finally { srv.close(); }
});
