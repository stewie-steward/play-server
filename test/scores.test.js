import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers.js';
import { Device } from './authenticator.js';

const DEAD_SIM = `
module.exports = {
  decodeReplay: (c) => { const p = c.split('.'); return p[0] === 'SC1' ? { rules: 1, seed: +p[1], difficulty: 'normal', want: +p[2], name: p[3] } : null; },
  newReplay: (rp) => ({ rp, g: { tick: 0, over: false } }),
  replayTick: (r) => { if (++r.g.tick >= 3) r.g.over = r.rp.want > 0; if (r.g.tick >= 5) return false; return !r.g.over; },
  score: () => 0,
};`;

/** A game whose "replay" simply states its score: SC1.<seed>.<score>.<name> */
async function withGame() {
  const fs = await import('node:fs'), path = await import('node:path');
  const { fakeGame, tmp } = await import('./helpers.js');
  const dir = fakeGame(path.join(tmp(), 'castle-storm'));
  fs.writeFileSync(path.join(dir, 'sim.js'), DEAD_SIM.replace('score: () => 0', 'score: (g) => g.want') .replace("g: { tick: 0, over: false }", "g: { tick: 0, over: false, want: rp.want }") + '\nmodule.exports.secs = (g) => g.tick;');
  const games = { games: [{ id: 'castle-storm', dir, players: { min: 2, max: 2 }, mode: 'coop' }] };
  return boot({ games, opts: { persist: true, trustProxy: true } });
}

test('scores come from the replay, names are the accounts, one line per player, filters and places', async () => {
  const app = await withGame();
  try {
    const a = new Device(app), b = new Device(app), guest = new Device(app);
    await a.create('Anna'); await b.create('Ben');
    const post = (d, ...codes) => d.call('/api/scores/castle-storm', { entries: codes.map((replay) => ({ replay, score: 999999 })) });
    assert.equal((await post(guest, 'SC1.1.50.x')).status, 401);
    const r = await post(a, 'SC1.1.50.x', 'SC1.2.70.x', 'SC1.3.0.x', 'garbage');
    assert.equal(r.results[0].score, 50);
    assert.equal(r.results[1].score, 70);
    assert.match(r.results[2].error, /ends before/);
    assert.ok(r.results[3].error);
    assert.equal((await post(a, 'SC1.1.50.x')).results[0].known, true);
    assert.match((await post(b, 'SC1.2.70.other-name')).results[0].error, /already/);
    await post(b, 'SC1.4.60.x');
    const list = await guest.call('/api/scores/castle-storm?version=1&score=65');
    assert.deepEqual(list.entries.map((e) => [e.name, e.score, e.checked]), [['Anna', 70, true], ['Ben', 60, true]]);
    assert.equal(list.place, 2);
    assert.deepEqual(list.filters.difficulty, ['normal']);
    assert.equal((await guest.call('/api/scores/castle-storm?all=1')).entries.length, 3);
    assert.equal((await guest.call('/api/scores/castle-storm?f.difficulty=hard')).entries.length, 0);
    assert.equal((await guest.call(`/api/scores/castle-storm/${list.entries[0].id}/replay`)).replay, 'SC1.2.70.x');
    assert.equal((await guest.call('/api/scores/nothing')).status, 404);
  } finally { await app.close(); }
});

test('games that cannot be replayed are listed as not checked', async () => {
  const app = await withGame();
  try {
    const a = new Device(app);
    await a.create('Anna');
    const entry = { score: 12, version: 2, filters: { hero: 'yumi', secret: 'x' }, detail: { t: 30 }, at: 1000 };
    const r = await a.call('/api/scores/consuming-shadows', { entries: [entry, entry, { score: -1, version: 2 }] });
    assert.equal(r.results[0].ok, true);
    assert.equal(r.results[1].known, true);
    assert.ok(r.results[2].error);
    const list = await a.call('/api/scores/consuming-shadows');
    assert.deepEqual(list.entries.map((e) => [e.score, e.checked, e.mine, e.filters]), [[12, false, true, { hero: 'yumi' }]]);
  } finally { await app.close(); }
});

test('a run that grows stays one entry', async () => {
  const app = await withGame();
  try {
    const a = new Device(app);
    await a.create('Anna');
    const entry = { score: 12, version: 2, filters: { hero: 'yumi', secret: 'x' }, detail: { t: 30 }, at: 1000 };
    const run = (score) => ({ score, version: 4, filters: { hero: 'Samurai' }, detail: {}, at: score, run: '77' });
    await a.call('/api/scores/consuming-shadows', { entries: [run(100)] });
    await a.call('/api/scores/consuming-shadows', { entries: [run(300)] });
    await a.call('/api/scores/consuming-shadows', { entries: [run(200)] });
    const list = await a.call('/api/scores/consuming-shadows?all=1');
    assert.deepEqual(list.entries.map((e) => e.score), [300]);
  } finally { await app.close(); }
});

test('saves: revisions, conflicts, newer versions, deletion, and one account cannot see another', async () => {
  const app = await withGame();
  try {
    const a = new Device(app), b = new Device(app), other = new Device(app);
    await a.create('Anna'); await other.create('Olaf');
    b.auth.keys = a.auth.keys; await b.signIn();
    const url = '/api/saves/col-strat/save';
    assert.equal((await a.call(url, { data: 'one', base: 0, version: 7 })).rev, 1);
    assert.equal((await b.call(url)).data, 'one');
    const clash = await b.call(url, { data: 'two', base: 0, version: 7 });
    assert.deepEqual([clash.status, clash.error, clash.rev], [409, 'conflict', 1]);
    assert.equal((await b.call(url, { data: 'two', base: 1, version: 7 })).rev, 2);
    assert.equal((await a.call(url, { data: 'old game', base: 2, version: 6 })).error, 'newer_version');
    assert.equal((await a.call(url, { data: null, base: 2, version: 7 })).rev, 3);
    assert.equal((await b.call('/api/saves/col-strat')).slots.save.deleted, true);
    assert.equal((await other.call(url)).status, 404);
    await a.call(url, { data: 'three', base: 3, version: 7 });
    await a.call('/api/saves/col-strat', { wipe: true });
    assert.equal((await b.call('/api/saves/col-strat')).slots.save.deleted, true);
    assert.equal((await a.call(url, { data: 'x'.repeat(1024 * 1024 + 1), base: 5, version: 7 })).status, 413);
    assert.equal((await new Device(app).call(url)).status, 401);
  } finally { await app.close(); }
});
