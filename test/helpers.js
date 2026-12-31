import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { start } from '../src/server.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function tmp(prefix = 'play-test-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

export function fakeGame(dir, title = 'g') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><title>${title}</title><script src="/mp.v1.js"></script>`);
  fs.writeFileSync(path.join(dir, 'sim.js'), '// sim');
  fs.writeFileSync(path.join(dir, '.secret'), 'nope');
  return dir;
}

export const DEFAULT_GAMES = (root) => ({
  games: [
    { id: 'duel', name: 'Duel', dir: fakeGame(path.join(root, 'duel'), 'duel'), players: { min: 2, max: 2 }, mode: 'versus' },
    { id: 'coop2', name: 'Coop', dir: fakeGame(path.join(root, 'coop2'), 'coop'), players: { min: 2, max: 2 }, mode: 'coop' },
    { id: 'wide', name: 'Wide', dir: fakeGame(path.join(root, 'wide'), 'wide'), players: { min: 2, max: 8 }, mode: 'teams' },
    { id: 'off', name: 'Off', dir: fakeGame(path.join(root, 'off'), 'off'), enabled: false, players: { min: 1, max: 1 } },
  ],
});

export async function boot(extra = {}) {
  const root = tmp();
  const cfg = path.join(root, 'games.json');
  fs.writeFileSync(cfg, JSON.stringify(extra.games || DEFAULT_GAMES(root)));
  const app = await start({ port: 0, host: '127.0.0.1', dataDir: path.join(root, 'data'), gamesConfig: cfg, secret: 'test-secret', library: 'off', ...extra.opts });
  app.root = root;
  app.url = `http://127.0.0.1:${app.port}`;
  app.wsUrl = `ws://127.0.0.1:${app.port}/ws`;
  return app;
}

/** Minimal raw client: collects messages, lets tests await a message by predicate. */
export class TC {
  constructor(url, headers = {}) {
    this.msgs = []; this.waiters = []; this.closed = null;
    this.ws = new WebSocket(url, { headers });
    this.ready = new Promise((res, rej) => { this.ws.on('open', res); this.ws.on('error', rej); this.ws.on('unexpected-response', (q, r) => rej(new Error('HTTP ' + r.statusCode))); });
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      this.msgs.push(m);
      this.waiters = this.waiters.filter((w) => { if (w.pred(m)) { w.res(m); return false; } return true; });
    });
    this.closedP = new Promise((res) => this.ws.on('close', (code, reason) => { this.closed = { code, reason: reason.toString() }; res(this.closed); }));
  }
  send(o) { this.ws.send(typeof o === 'string' ? o : JSON.stringify(o)); }
  wait(pred, ms = 3000) {
    const p = typeof pred === 'string' ? (m) => m.type === pred : pred;
    const hit = this.msgs.find(p);
    if (hit) return Promise.resolve(hit);
    return new Promise((res, rej) => {
      const w = { pred: p, res };
      this.waiters.push(w);
      setTimeout(() => { this.waiters = this.waiters.filter((x) => x !== w); rej(new Error('timeout waiting for message; got ' + this.msgs.map((m) => m.type).join(','))); }, ms);
    });
  }
  /** Wait for the next message matching pred that arrives after this call. */
  next(pred, ms = 3000) { this.msgs.length = 0; return this.wait(pred, ms); }
  close() { try { this.ws.close(); } catch {} }
}

export async function connect(app, name, identity = {}, headers = {}) {
  const c = new TC(app.wsUrl, headers);
  await c.ready;
  c.send({ type: 'hello', name, ...identity });
  c.welcome = await c.wait('welcome');
  c.pid = c.welcome.pid; c.token = c.welcome.token || identity.token;
  return c;
}

/** Load the browser client library into a vm context (as a browser would). */
export function loadMP(extra = {}) {
  const src = fs.readFileSync(path.join(ROOT, 'public/mp.v1.js'), 'utf8');
  const store = {};
  const ctx = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, Date, JSON, Math, URLSearchParams,
    WebSocket, localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } },
    location: { protocol: 'http:', host: 'x', search: '', origin: 'http://x' }, ...extra,
  };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.store = store;
  return ctx;
}
