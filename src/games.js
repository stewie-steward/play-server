import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { resolveDir } from './config.js';
import { log } from './util.js';

const MAX_ARCHIVE = 60 * 1024 * 1024;
const COMPRESS = /\.(wasm|pck)$/;      // a Godot web build is 32 MB and more, a good third of that compressed

/**
 * Keeps one directory per enabled game under `cacheDir/<id>/` (atomic swap, last good copy stays on failure).
 * status[id] = { ok, ref, fetchedAt, error, source }
 */
export class GameStore {
  constructor({ appDir, cacheDir, archiveUrl, token, hold }) {
    this.hold = hold || (() => false);   // true: keep the copy that is served, a match of this game is running
    this.appDir = appDir;
    this.cacheDir = cacheDir;
    this.archiveUrl = archiveUrl || 'https://codeload.github.com/{repo}/tar.gz/{ref}';
    this.token = token || '';
    this.status = {};
    this.games = [];
    this.mpCache = new Map();
    fs.mkdirSync(cacheDir, { recursive: true });
  }

  /** Directory to serve for a game, or null if nothing is available. */
  rootOf(id) {
    const g = this.games.find((x) => x.id === id && x.enabled);
    if (!g) return null;
    if (g.dir) { const d = resolveDir(this.appDir, g.dir); return fs.existsSync(d) ? d : null; }
    const d = path.join(this.cacheDir, id);
    return fs.existsSync(path.join(d, 'index.html')) ? d : null;
  }

  isAvailable(id) { return !!this.rootOf(id); }

  /** Can the game be played in a game session? config `multiplayer` wins, else: does its index.html load mp.v1.js? */
  supportsMp(id) {
    const g = this.games.find((x) => x.id === id && x.enabled);
    if (!g) return false;
    if (typeof g.multiplayer === 'boolean') return g.multiplayer;
    const root = this.rootOf(id);
    if (!root) return false;
    try {
      const f = path.join(root, 'index.html'), st = fs.statSync(f), key = st.mtimeMs + ':' + st.size;
      const c = this.mpCache.get(f);
      if (c && c.key === key) return c.val;
      const val = fs.readFileSync(f, 'utf8').includes('mp.v1.js');
      this.mpCache.set(f, { key, val });
      return val;
    } catch { return false; }
  }

  /** `background`: return as soon as every game has some copy to serve, and fetch the newer ones meanwhile. */
  async sync(games, { background = false } = {}) {
    this.games = games;
    // drop cache dirs of games that are no longer configured
    for (const e of fs.readdirSync(this.cacheDir)) {
      if (!games.some((g) => g.id === e.replace(/\.next$/, ''))) fs.rmSync(path.join(this.cacheDir, e), { recursive: true, force: true });
    }
    const wanted = games.filter((g) => g.enabled);
    for (const g of wanted) if (background && !g.dir && this.isAvailable(g.id)) this.status[g.id] = { ok: true, stale: true, source: g.repo };
    await Promise.all(wanted.map((g) => {
      const later = background && this.isAvailable(g.id);
      const p = this.fetchGame(g);
      return later ? undefined : p;
    }));
  }

  /** Puts updates in place that waited for a match to end. */
  applyPending() {
    for (const g of this.games) {
      const final = path.join(this.cacheDir, g.id), next = final + '.next';
      if (!fs.existsSync(next) || this.hold(g.id)) continue;
      this.swap(g.id, next);
      log(`game ${g.id}: match over, new version in place`);
    }
  }

  swap(id, from) {
    const final = path.join(this.cacheDir, id), old = final + '.old';
    fs.rmSync(old, { recursive: true, force: true });
    if (fs.existsSync(final)) fs.renameSync(final, old);
    fs.renameSync(from, final);
    fs.rmSync(old, { recursive: true, force: true });
    compress(final).catch((e) => log(`game ${id}: not compressed (${e.message})`));   // not awaited: the plain file is served until the copy is there
  }

  async fetchGame(g) {
    if (g.dir) { this.status[g.id] = { ok: this.isAvailable(g.id), source: 'dir', fetchedAt: Date.now() }; return; }
    const final = path.join(this.cacheDir, g.id);
    const tmp = final + '.tmp';
    try {
      const url = this.archiveUrl.replace('{repo}', g.repo).replace('{ref}', encodeURIComponent(g.ref).replace(/%2F/g, '/'));
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      await download(url, tmp, this.token);
      if (!fs.existsSync(path.join(tmp, 'index.html'))) throw new Error('archive has no index.html at its root');
      const next = final + '.next';
      fs.rmSync(next, { recursive: true, force: true });
      const wait = this.hold(g.id) && this.isAvailable(g.id);
      if (wait) fs.renameSync(tmp, next); else this.swap(g.id, tmp);
      this.status[g.id] = { ok: true, ref: g.ref, source: g.repo, fetchedAt: Date.now(), ...(wait ? { pending: true } : {}) };
      log(`game ${g.id}: fetched ${g.repo}@${g.ref}${wait ? ', waits for the running match' : ''}`);
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      const keep = this.isAvailable(g.id);
      this.status[g.id] = { ok: keep, stale: keep, error: String(e.message || e), source: g.repo, fetchedAt: this.status[g.id]?.fetchedAt };
      log(`game ${g.id}: fetch failed (${e.message})${keep ? ', serving last good copy' : ''}`);
    }
  }
}

async function compress(dir) {
  for (const f of fs.readdirSync(dir)) {
    if (!COMPRESS.test(f)) continue;
    const from = path.join(dir, f), tmp = from + '.gz.tmp';
    await pipeline(fs.createReadStream(from), zlib.createGzip({ level: 6 }), fs.createWriteStream(tmp));
    fs.renameSync(tmp, from + '.gz');
  }
}

async function download(url, dest, token) {
  const headers = { 'user-agent': 'play-server' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_ARCHIVE) throw new Error('archive too large');
  // tar refuses absolute paths and ".." members by default; --strip-components drops the top folder
  const tar = spawn('tar', ['-xzf', '-', '-C', dest, '--strip-components=1'], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  tar.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve, reject) => {
    tar.on('error', reject);
    tar.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`tar exit ${c}: ${err.trim().slice(0, 200)}`))));
  });
  let size = 0;
  const src = Readable.fromWeb(res.body);
  src.on('data', (c) => { size += c.length; if (size > MAX_ARCHIVE) src.destroy(new Error('archive too large')); });
  src.on('error', (e) => tar.kill());
  src.pipe(tar.stdin);
  tar.stdin.on('error', () => {});
  await done;
  if (size > MAX_ARCHIVE) throw new Error('archive too large');
}
