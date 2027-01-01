import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { loadGames, librarySource } from './config.js';
import { GameStore } from './games.js';
import { Hub } from './hub.js';
import { serveFile, notFound } from './static.js';
import { spawn } from 'node:child_process';
import { intEnv, log } from './util.js';
import { StateStore } from './state.js';
import { openDb } from './db.js';
import { Accounts } from './accounts.js';
import { Api } from './api.js';
import { Scores } from './scores.js';
import { Saves } from './saves.js';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version;
const MAX_MSG = 4096;
const SPIKE_IDS = ['col-strat', 'castle-storm', 'conquering-settlers']; // games with a plan in public/spike/run.js

/**
 * Start the server. All options default to environment variables so tests can pass them directly.
 */
export async function start(o = {}) {
  const port = o.port ?? intEnv('PORT', 8080);
  const dataDir = o.dataDir ?? process.env.DATA_DIR ?? path.join(APP_DIR, 'data');
  const gamesFile = o.gamesConfig ?? process.env.GAMES_CONFIG ?? '/config/games.json';
  const trustProxy = o.trustProxy ?? process.env.TRUST_PROXY === '1';
  const extraOrigins = (o.allowedOrigins ?? process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const maxPerIp = o.maxConnPerIp ?? intEnv('MAX_CONN_PER_IP', 30);
  fs.mkdirSync(dataDir, { recursive: true });

  let secret = o.secret ?? process.env.PLAY_SECRET;
  if (!secret) {
    const f = path.join(dataDir, 'secret');
    try { secret = fs.readFileSync(f, 'utf8').trim(); } catch {}
    if (!secret) { secret = crypto.randomBytes(32).toString('hex'); try { fs.writeFileSync(f, secret, { mode: 0o600 }); } catch {} }
  }

  const source = {
    appDir: APP_DIR,
    archiveUrl: o.archiveUrl ?? process.env.GAME_ARCHIVE_URL, token: o.githubToken ?? process.env.GITHUB_TOKEN,
  };
  // PERSIST=1 says: DATA_DIR is a volume that lasts. Only then are matches announced to go on after a restart (and accounts offered).
  const persist = o.persist ?? process.env.PERSIST === '1';
  let hub = null;
  const store = new GameStore({ ...source, cacheDir: path.join(dataDir, 'games'), hold: (id) => !!hub?.isPlaying(id) });
  // the game library is fetched like a game, into its own cache; the hub works without it
  const library = librarySource(o.library ?? process.env.GAME_LIBRARY);
  const libraryStore = new GameStore({ ...source, cacheDir: path.join(dataDir, 'library') });
  const fallback = path.join(APP_DIR, 'games.default.json');
  const reloadGames = async (opts) => {
    const { file, games } = loadGames(gamesFile, fallback);
    log(`games config: ${file} (${games.filter((g) => g.enabled).map((g) => g.id).join(', ') || 'none enabled'})`);
    await Promise.all([store.sync(games, opts), libraryStore.sync(library ? [library] : [], opts)]);
  };
  // accounts, leaderboard and savegames need a data folder that lasts
  let db = null, accounts = null;
  if (persist && (o.accounts ?? process.env.ACCOUNTS !== '0')) {
    try { db = await openDb(dataDir); accounts = new Accounts(db); }
    catch (e) { log('accounts are off, the data folder cannot be used:', e.message); }
  }
  hub = new Hub({ secret, store, state: await StateStore.open(dataDir), resume: persist, accounts });
  await reloadGames({ background: true });
  const updater = setInterval(() => { try { store.applyPending(); } catch (e) { log('update failed', e.message); } }, 5000);
  updater.unref();

  const publicDir = path.join(APP_DIR, 'public');
  // determinism spike: the reference run happens in a child process (a few seconds of CPU, must not stall live matches)
  const spikeCache = new Map();
  const spike = (id) => {
    const root = store.rootOf(id);
    if (!root || !fs.existsSync(path.join(root, 'sim.js')) || !SPIKE_IDS.includes(id)) return Promise.resolve(null);
    const key = id + ':' + (store.status[id]?.fetchedAt || 0);
    if (!spikeCache.has(key)) {
      spikeCache.set(key, new Promise((resolve, reject) => {
        const cp = spawn(process.execPath, [path.join(APP_DIR, 'src', 'spike-node.js'), path.join(root, 'sim.js'), id], { stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        cp.stdout.on('data', (d) => { out += d; });
        cp.on('close', (c) => { if (c !== 0) { spikeCache.delete(key); return reject(new Error('spike failed')); } resolve(JSON.parse(out)); });
      }));
    }
    return spikeCache.get(key);
  };
  const clientIp = (req) => {
    if (trustProxy) { const x = req.headers['x-forwarded-for']; if (x) return String(x).split(',')[0].trim(); }
    return req.socket.remoteAddress || '?';
  };
  const hostOf = (req) => String((trustProxy && req.headers['x-forwarded-host']) || req.headers.host || '').toLowerCase();

  const json = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(JSON.stringify(obj));
    return true;
  };

  const originOk = (req) => {
    const origin = req.headers.origin;
    let oh = '';
    try { oh = new URL(origin).host.toLowerCase(); } catch {}
    return oh === hostOf(req) || extraOrigins.includes(String(origin).toLowerCase()) || extraOrigins.includes(oh);
  };
  const api = new Api({ accounts, originOk, hostOf, clientIp });
  if (accounts) api.data(new Scores(db, store), new Saves(db), (c) => c.body.device || c.session.label || c.ctx.device);

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return notFound(res); }
    const pathname = url.pathname;
    if (api.handles(pathname)) return api.handle(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); return res.end(); }
    if (pathname === '/account' || pathname === '/link') return serveFile(req, res, publicDir, '/account.html');
    if (pathname === '/leaderboard') return serveFile(req, res, publicDir, '/leaderboard.html');
    if (pathname === '/spike') { res.writeHead(301, { location: '/spike/' }); return res.end(); }
    if (pathname === '/health') return json(res, 200, { ok: true, version: VERSION, uptime: Math.round(process.uptime()), ...hub.stats() });
    if (pathname === '/api/games') {
      return json(res, 200, {
        games: hub.publicGames(),
        status: Object.fromEntries(store.games.filter((g) => g.enabled).map((g) => [g.id, { ok: !!store.status[g.id]?.ok, stale: !!store.status[g.id]?.stale, fetchedAt: store.status[g.id]?.fetchedAt || null }])),
      });
    }
    if (pathname.startsWith('/api/spike/')) {
      spike(decodeURIComponent(pathname.slice(11))).then((r) => json(res, r ? 200 : 404, r || { error: 'no_spike' }), (e) => json(res, 500, { error: String(e.message) }));
      return;
    }
    if (pathname.startsWith('/api/room/')) {
      const info = hub.roomInfo(decodeURIComponent(pathname.slice(10)));
      return info ? json(res, 200, info) : json(res, 404, { error: 'no_room' });
    }
    if (pathname === '/library' || pathname.startsWith('/library/')) {
      const root = libraryStore.rootOf('library');
      if (!root) return notFound(res);
      if (pathname === '/library') { res.writeHead(301, { location: '/library/' }); return res.end(); }
      return serveFile(req, res, root, pathname.slice(8));
    }
    // /<gameid>/...
    const m = /^\/([a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(pathname);
    if (m && store.games.some((g) => g.id === m[1] && g.enabled)) {
      const root = store.rootOf(m[1]);
      if (!root) { res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '30' }); return res.end('game not available yet'); }
      if (!m[2]) { res.writeHead(301, { location: `/${m[1]}/${url.search}` }); return res.end(); }
      return serveFile(req, res, root, m[2]);
    }
    return serveFile(req, res, publicDir, pathname === '/' ? '/index.html' : pathname);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG, perMessageDeflate: false });
  const perIp = new Map();
  server.on('upgrade', (req, socket, head) => {
    const deny = (code, why) => { socket.write(`HTTP/1.1 ${code} ${why}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    if (hub.shuttingDown) return deny(503, 'Service Unavailable');
    if (new URL(req.url, 'http://x').pathname !== '/ws') return deny(404, 'Not Found');
    const origin = req.headers.origin;
    if (origin && !originOk(req)) return deny(403, 'Forbidden');
    // the cookie only counts for a page of this server
    const session = accounts?.session(accounts.tokenOf(req, !!origin));
    const ip = clientIp(req);
    if ((perIp.get(ip) || 0) >= maxPerIp) return deny(429, 'Too Many Requests');
    wss.handleUpgrade(req, socket, head, (ws) => {
      perIp.set(ip, (perIp.get(ip) || 0) + 1);
      ws.on('close', () => { const n = (perIp.get(ip) || 1) - 1; if (n) perIp.set(ip, n); else perIp.delete(ip); hub.detach(ws); });
      ws.on('error', () => {});
      ws.session = session || null;
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      const helloTimer = setTimeout(() => { if (!ws.ctx) ws.close(4001, 'hello timeout'); }, 10000);
      ws.on('close', () => clearTimeout(helloTimer));
      ws.on('message', (data, isBinary) => {
        if (isBinary) return ws.close(4002, 'text only');
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return ws.close(4003, 'bad json'); }
        if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return ws.close(4003, 'bad message');
        try {
          if (!ws.ctx) {
            if (msg.type !== 'hello') return ws.close(4004, 'hello first');
            hub.hello(ws, msg, ip);
          } else if (msg.type === 'hello') {
            return ws.close(4004, 'already said hello');
          } else hub.handle(ws, msg);
        } catch (e) { log('handler error', e); try { ws.close(1011, 'error'); } catch {} }
      });
    });
  });

  // drop dead sockets (phones that vanished)
  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false; try { ws.ping(); } catch {}
    }
  }, 20000);
  pinger.unref();
  const refreshH = o.refreshHours ?? intEnv('REFRESH_HOURS', 0);
  let refresher = null;
  if (refreshH > 0) { refresher = setInterval(() => reloadGames().catch((e) => log('refresh failed', e.message)), refreshH * 3600_000); refresher.unref(); }

  await new Promise((r) => server.listen(port, o.host ?? '0.0.0.0', r));
  const actualPort = server.address().port;
  log(`play-server ${VERSION} listening on :${actualPort}`);

  const close = async () => {
    hub.shutdown();
    clearInterval(pinger); clearInterval(updater); if (refresher) clearInterval(refresher);
    await new Promise((r) => setTimeout(r, 150)); // let the shutdown frames out
    for (const ws of wss.clients) ws.terminate();
    accounts?.close();
    db?.close();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  };
  return { server, hub, store, port: actualPort, close, reloadGames };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await start();
  process.on('SIGHUP', () => app.reloadGames().catch((e) => log('reload failed', e.message)));
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => { log(`${sig}: shutting down`); await app.close(); process.exit(0); });
  }
}
