import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { boot, tmp, fakeGame } from './helpers.js';

const raw = (port, p) => new Promise((res, rej) => {
  const q = http.request({ host: '127.0.0.1', port, path: p, method: 'GET' }, (s) => { s.resume(); res(s.statusCode); });
  q.on('error', rej); q.end();
});
const get = (url, headers = {}) => fetch(url, { headers, redirect: 'manual' });

test('health, games api, hub and shared client lib', async () => {
  const app = await boot();
  try {
    const h = await (await get(app.url + '/health')).json();
    assert.equal(h.ok, true);
    const g = await (await get(app.url + '/api/games')).json();
    assert.deepEqual(g.games.map((x) => x.id), ['duel', 'coop2', 'wide']); // disabled game hidden
    assert.equal(g.games[2].teams, true);
    assert.equal(g.games[0].players.max, 2);
    const hub = await get(app.url + '/');
    assert.equal(hub.status, 200);
    assert.match(await hub.text(), /Play Hub/);
    const lib = await get(app.url + '/mp.v1.js');
    assert.equal(lib.status, 200);
    assert.match(lib.headers.get('content-type'), /javascript/);
  } finally { await app.close(); }
});

test('games are served under /<id>/, dotfiles and traversal are blocked, etag works', async () => {
  const app = await boot();
  try {
    const r = await get(app.url + '/duel');
    assert.equal(r.status, 301);
    assert.equal(r.headers.get('location'), '/duel/');
    const page = await get(app.url + '/duel/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>duel/);
    assert.equal((await get(app.url + '/duel/sim.js')).status, 200);
    assert.equal((await get(app.url + '/duel/.secret')).status, 404);
    // raw paths: fetch() would normalise these before sending
    for (const p of ['/duel/..%2f..%2fgames.json', '/duel/%00', '/duel/a%5c..%5csim.js', '/duel/%2e%2e%2f%2e%2e%2fpackage.json']) {
      assert.notEqual(await raw(app.port, p), 200, p);
    }
    assert.equal((await get(app.url + '/off/')).status, 404); // disabled
    assert.equal((await get(app.url + '/nope/')).status, 404);
    // traversal out of public dir
    assert.equal(await raw(app.port, '/../package.json'), 404);
    assert.equal(await raw(app.port, '/%2e%2e/package.json'), 404);
    const pj = await get(app.url + '/package.json');
    assert.equal(pj.status, 404);
    const etag = page.headers.get('etag');
    assert.equal((await get(app.url + '/duel/', { 'if-none-match': etag })).status, 304);
    assert.equal((await fetch(app.url + '/', { method: 'POST' })).status, 405);
  } finally { await app.close(); }
});

test('fetcher: downloads a tarball, serves it, keeps last good copy when the source fails', async () => {
  const src = tmp('play-src-');
  const gameDir = fakeGame(path.join(src, 'repo-main'), 'fetched');
  fs.writeFileSync(path.join(gameDir, 'extra.txt'), 'x');
  const tgz = path.join(src, 'game.tgz');
  execFileSync('tar', ['-czf', tgz, '-C', src, 'repo-main']);
  let fail = false;
  const srv = http.createServer((req, res) => {
    if (fail) { res.writeHead(500); return res.end('boom'); }
    if (req.url !== '/own/repo/main') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/gzip' });
    fs.createReadStream(tgz).pipe(res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/{repo}/{ref}`;
  const games = { games: [{ id: 'fetched', name: 'F', repo: 'own/repo', ref: 'main', players: { min: 2, max: 2 } }, { id: 'broken', name: 'B', repo: 'own/missing', players: { min: 2, max: 2 } }] };
  const app = await boot({ games, opts: { archiveUrl: base } });
  try {
    const page = await get(app.url + '/fetched/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /fetched/);
    assert.equal((await get(app.url + '/fetched/.secret')).status, 404);
    assert.equal((await get(app.url + '/broken/')).status, 503);
    const api = await (await get(app.url + '/api/games')).json();
    assert.deepEqual(api.games.map((x) => x.id), ['fetched']); // unavailable games are not offered
    assert.equal(api.status.broken.ok, false);
    fail = true;
    await app.reloadGames();
    assert.equal((await get(app.url + '/fetched/')).status, 200); // last good copy
    assert.equal(app.store.status.fetched.stale, true);
  } finally { await app.close(); srv.close(); }
});

test('the game library is served under /library/, from a folder or a repo, and the hub works without it', async () => {
  const dir = tmp('play-lib-');
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>lib</title>');
  fs.writeFileSync(path.join(dir, 'games.js'), 'const GAMES = [];');
  fs.mkdirSync(path.join(dir, 'x'));
  const local = await boot({ opts: { library: path.join(dir, 'x') + '/..' } });   // a path with .. in it
  try {
    assert.equal((await get(local.url + '/library')).status, 301);
    assert.equal((await get(local.url + '/library/games.js')).status, 200);
    assert.equal(await raw(local.port, '/library/%2e%2e/%2e%2e/package.json'), 404);
  } finally { await local.close(); }
  for (const library of ['off', 'own/missing']) {
    const app = await boot({ opts: { library, archiveUrl: 'http://127.0.0.1:1/{repo}/{ref}' } });
    try {
      assert.equal((await get(app.url + '/library/games.js')).status, 404);
      assert.equal((await get(app.url + '/')).status, 200);
    } finally { await app.close(); }
  }
  const { librarySource } = await import('../src/config.js');
  assert.deepEqual(librarySource(), { id: 'library', enabled: true, repo: 'stewie-steward/game-library', ref: 'main', dir: null });
  assert.equal(librarySource('a/b@v2').ref, 'v2');
  assert.throws(() => librarySource('nonsense'));
});

test('config validation rejects bad entries', async () => {
  const { validateGames } = await import('../src/config.js');
  assert.throws(() => validateGames({ games: [{ id: 'Bad Id', repo: 'a/b' }] }));
  assert.throws(() => validateGames({ games: [{ id: 'api', repo: 'a/b' }] }));
  assert.throws(() => validateGames({ games: [{ id: 'library', repo: 'a/b' }] }));
  assert.throws(() => validateGames({ games: [{ id: 'x', repo: 'not a repo' }] }));
  assert.throws(() => validateGames({ games: [{ id: 'x', repo: 'a/b', mode: 'ffa' }] }));
  assert.throws(() => validateGames({ games: [{ id: 'x', repo: 'a/b' }, { id: 'x', repo: 'a/c' }] }));
  const ok = validateGames({ games: [{ id: 'x', repo: 'a/b', players: { min: 2, max: 8 }, mode: 'teams' }] });
  assert.equal(ok[0].teams, true);
  assert.equal(ok[0].ref, 'main');
});
