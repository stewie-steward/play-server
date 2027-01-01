// The JSON API of accounts, leaderboard and savegames. Everything here is off until the server knows that its data
// folder lasts (PERSIST=1); then only /api/me answers, with enabled: false.
import { sendJson, readBody, HttpError, fail } from './http.js';
import { deviceLabel } from './accounts.js';
import { log } from './util.js';

const SMALL = 32 * 1024;

export class Api {
  /** @param {{accounts: import('./accounts.js').Accounts|null, originOk: (req:any)=>boolean, hostOf:(req:any)=>string, clientIp:(req:any)=>string}} o */
  constructor(o) {
    this.o = o;
    this.routes = new Map();
    const a = o.accounts;
    if (!a) return;
    const open = (path, fn) => this.routes.set(path, { fn, auth: false });
    const auth = (path, fn) => this.routes.set(path, { fn, auth: true });
    const done = (r, ctx) => ({ body: r.body, headers: { 'set-cookie': a.cookie(r.cookie, ctx) } });
    const out = (ctx) => ({ 'set-cookie': a.cookie('', ctx) });

    open('POST /api/account/register/start', (c) => a.registerStart(c.ctx, c.body));
    open('POST /api/account/register/finish', async (c) => done(await a.registerFinish(c.ctx, c.body), c.ctx));
    open('POST /api/account/login/start', (c) => a.loginStart(c.ctx));
    open('POST /api/account/login/finish', async (c) => done(await a.loginFinish(c.ctx, c.body), c.ctx));
    open('POST /api/account/recover', (c) => done(a.recover(c.ctx, c.body), c.ctx));
    auth('POST /api/account/passkey/start', (c) => a.passkeyStart(c.ctx, c.session));
    auth('POST /api/account/passkey/finish', (c) => a.passkeyFinish(c.ctx, c.session, c.body));
    auth('GET /api/account/devices', (c) => a.devices(c.session));
    auth('POST /api/account/passkey/remove', (c) => {
      const r = a.removePasskey(c.session, c.body.id);
      return r.signedOut ? { body: r, headers: out(c.ctx) } : r;
    });
    auth('POST /api/account/session/remove', (c) => {
      const r = a.removeSession(c.session, c.body.id);
      return r.signedOut ? { body: r, headers: out(c.ctx) } : r;
    });
    auth('POST /api/account/logout', (c) => { a.logout(c.session); return { body: { ok: true }, headers: out(c.ctx) }; });
    open('POST /api/account/link/start', (c) => a.linkStart(c.ctx, c.body));
    open('POST /api/account/link/wait', async (c) => {
      const r = await a.linkWait(c.ctx, c.body, c.res);
      return r.cookie ? done(r, c.ctx) : r.body;
    });
    auth('POST /api/account/link/info', (c) => a.linkInfo(c.ctx, c.body));
    auth('POST /api/account/link/approve', (c) => a.linkApprove(c.ctx, c.session, c.body));
  }

  /** A route with a variable part: `match(path)` returns the parameters or null. */
  add(method, pattern, fn, { auth = false, limit = SMALL } = {}) {
    (this.patterns ||= []).push({ method, pattern, fn, auth, limit });
  }

  find(method, pathname) {
    const r = this.routes.get(`${method} ${pathname}`);
    if (r) return { ...r, params: [], limit: SMALL };
    for (const p of this.patterns || []) {
      const m = p.method === method && p.pattern.exec(pathname);
      if (m) return { ...p, params: m.slice(1) };
    }
    return null;
  }

  handles(pathname) { return pathname === '/api/me' || /^\/api\/(account|scores|saves)(\/|$)/.test(pathname); }

  ctxOf(req) {
    const host = this.o.hostOf(req);
    const origin = String(req.headers.origin || '');
    return {
      ip: this.o.clientIp(req), origin, rpID: host.replace(/:\d+$/, ''), secure: origin.startsWith('https:') || req.headers['x-forwarded-proto'] === 'https',
      device: deviceLabel(req.headers['user-agent']),
    };
  }

  async handle(req, res, url) {
    try {
      const a = this.o.accounts;
      const ctx = this.ctxOf(req);
      const write = req.method !== 'GET' && req.method !== 'HEAD';
      // a browser always names the origin of a write; without one (a program) the cookie does not count
      if (write && req.headers.origin && !this.o.originOk(req)) fail(403, 'forbidden', 'foreign origin');
      const cookie = !write || !!req.headers.origin;
      if (url.pathname === '/api/me') {
        if (!a) return sendJson(res, 200, { enabled: false });
        const token = a.tokenOf(req, cookie), s = a.session(token);
        // a visit keeps the cookie alive: the login does not run out
        return sendJson(res, 200, { enabled: true, account: s ? { name: s.name } : null }, s && !req.headers.authorization ? { 'set-cookie': a.cookie(token, ctx) } : {});
      }
      if (!a) fail(503, 'off', 'Accounts are not switched on on this server');
      const route = this.find(req.method === 'HEAD' ? 'GET' : req.method, url.pathname);
      if (!route) fail(404, 'not_found');
      const session = a.session(a.tokenOf(req, cookie));
      if (route.auth && !session) fail(401, 'signed_out', 'Please sign in');
      let body = {};
      if (write) {
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) fail(415, 'bad_request', 'JSON only');
        if (session) a.limit('write', session.account, 120, 2);
        body = await readBody(req, route.limit);
      }
      const r = await route.fn({ req, res, url, ctx, body, session, params: route.params });
      if (res.destroyed) return;
      if (r && r.headers && r.body) return sendJson(res, r.status || 200, r.body, r.headers);
      return sendJson(res, 200, r ?? { ok: true });
    } catch (e) {
      if (res.headersSent || res.destroyed) return;
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.code, msg: e.message, ...e.extra });
      log('api error', url.pathname, e);
      sendJson(res, 500, { error: 'server', msg: 'Something went wrong on the server' });
    }
  }
}
