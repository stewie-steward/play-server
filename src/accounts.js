// Accounts with passkeys: no password, no email. A login (session) does not expire; every signed-in session can remove
// passkeys, and with a passkey go the logins that came from it.
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { accountName, nameKey } from './names.js';
import { fail } from './http.js';
import { randomCode, normCode, randomId, Bucket, log } from './util.js';

const COOKIE = 'play_session';
const COOKIE_AGE = 400 * 24 * 3600;       // the longest a browser keeps a cookie; renewed on every visit
const FLOW_MS = 5 * 60_000;
const LINK_MS = 10 * 60_000;
const LINK_HOLD_MS = 25_000;
const MAX_PASSKEYS = 20;
const MAX_SESSIONS = 40;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const secret = () => crypto.randomBytes(32).toString('hex');
/** 20 characters without look-alikes, in groups of five. */
const recoveryCode = () => randomCode(20).replace(/(.{5})(?=.)/g, '$1-');
const recoveryHash = (code) => sha(normCode20(code));
const normCode20 = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
const label = (s, fallback = 'Unknown device') => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40) || fallback;

/** A few words for the list of devices, from the browser's user agent. */
// the vendored QR library of the account page (plain script, no exports for ES modules)
const qrcode = new Function(fs.readFileSync(new URL('../public/vendor/qrcode.js', import.meta.url), 'utf8') + '\nreturn qrcode;')();
/** A QR code as rows of 0 and 1. */
function qrRows(text) {
  const q = qrcode(0, 'M');
  q.addData(text); q.make();
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => (q.isDark(r, c) ? '1' : '0')).join(''));
}

export function deviceLabel(ua) {
  ua = String(ua || '');
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /SteamOS/.test(ua) ? 'Steam Deck' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS|Chromium/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  return [br, os].filter(Boolean).join(' on ') || 'Unknown device';
}

export class Accounts {
  constructor(db) {
    this.db = db;
    this.flows = new Map();      // id -> a passkey ceremony that was started
    this.links = new Map();      // code -> a device that waits to be signed in
    this.buckets = new Map();
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  close() {
    clearInterval(this.sweeper);
    for (const l of this.links.values()) l.waiting?.();
  }

  limit(kind, key, capacity, perSecond) {
    const k = kind + ':' + key;
    let b = this.buckets.get(k);
    if (!b) { b = new Bucket(capacity, perSecond); this.buckets.set(k, b); }
    if (!b.take()) fail(429, 'rate_limited', 'Too many tries, wait a moment');
  }

  sweep() {
    const now = Date.now();
    for (const [k, f] of this.flows) if (now - f.at > FLOW_MS) this.flows.delete(k);
    for (const [k, l] of this.links) if (now - l.at > LINK_MS) { l.waiting?.(); this.links.delete(k); }
    for (const [k, b] of this.buckets) if (now - b.t > 3600_000) this.buckets.delete(k);
  }

  // ---------- sessions ----------

  /** Token from the Authorization header (desktop games) or the cookie (browsers; `cookie` false: ignore it). */
  tokenOf(req, cookie = true) {
    const auth = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '');
    if (auth) return auth[1];
    if (!cookie) return null;
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})`).exec(req.headers.cookie || '');
    return m ? m[1] : null;
  }

  /** The session and account of a token, or null. */
  session(token) {
    if (!token) return null;
    const s = this.db.get('SELECT s.hash, s.id, s.passkey, s.account, s.used, s.label, a.name FROM sessions s JOIN accounts a ON a.id = s.account WHERE s.hash = ?', sha(token));
    if (!s) return null;
    if (Date.now() - s.used > 60_000) this.db.run('UPDATE sessions SET used = ? WHERE hash = ?', Date.now(), s.hash);
    return s;
  }

  newSession(account, passkey, device) {
    const token = secret(), now = Date.now();
    this.db.run('INSERT INTO sessions (hash, id, account, passkey, label, created, used) VALUES (?, ?, ?, ?, ?, ?, ?)',
      sha(token), randomId(8), account, passkey, device, now, now);
    // the oldest go when there are very many (a browser that forgets its cookie every time)
    this.db.run('DELETE FROM sessions WHERE account = ?1 AND hash NOT IN (SELECT hash FROM sessions WHERE account = ?1 ORDER BY used DESC LIMIT ?2)', account, MAX_SESSIONS);
    return token;
  }

  cookie(token, ctx) {
    return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? COOKIE_AGE : 0}${ctx.secure ? '; Secure' : ''}`;
  }

  // ---------- names ----------

  taken(name) { return !!this.db.get('SELECT 1 FROM accounts WHERE key = ?', nameKey(name)); }

  // ---------- passkeys ----------

  flow(data) {
    if (this.flows.size > 500) fail(503, 'busy', 'Too many sign-ins at once');
    const id = randomId(16);
    this.flows.set(id, { ...data, at: Date.now() });
    return id;
  }

  takeFlow(id, type) {
    const f = this.flows.get(String(id));
    this.flows.delete(String(id));
    if (!f || f.type !== type || Date.now() - f.at > FLOW_MS) fail(400, 'expired', 'That took too long, please try again');
    return f;
  }

  creationOptions(ctx, name, userId, exclude) {
    return generateRegistrationOptions({
      rpName: 'Play Hub', rpID: ctx.rpID, userName: name, userDisplayName: name, userID: userId,
      attestationType: 'none', excludeCredentials: exclude,
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    });
  }

  async verifyCreation(ctx, flow, response) {
    let v;
    try {
      v = await verifyRegistrationResponse({ response, expectedChallenge: flow.challenge, expectedOrigin: ctx.origin, expectedRPID: ctx.rpID, requireUserVerification: false });
    } catch (e) { log('passkey refused:', e.message); }
    if (!v?.verified) fail(400, 'bad_passkey', 'The passkey could not be checked');
    return v.registrationInfo.credential;
  }

  storePasskey(account, c, device) {
    if (this.db.get('SELECT 1 FROM passkeys WHERE id = ?', c.id)) fail(400, 'bad_passkey', 'This passkey is already in use');
    const now = Date.now();
    this.db.run('INSERT INTO passkeys (id, account, public_key, counter, transports, label, created, used) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      c.id, account, Buffer.from(c.publicKey), c.counter, JSON.stringify(c.transports || []), device, now, now);
  }

  async registerStart(ctx, body) {
    this.limit('register', ctx.ip, 6, 1 / 60);
    const name = accountName(body.name);
    if (!name) fail(400, 'bad_name', 'Choose another name (2 to 12 characters)');
    if (this.taken(name)) fail(409, 'name_taken', 'This name is taken');
    const options = await this.creationOptions(ctx, name, crypto.randomBytes(16), []);
    return { flow: this.flow({ type: 'register', name, challenge: options.challenge }), options };
  }

  async registerFinish(ctx, body) {
    const f = this.takeFlow(body.flow, 'register');
    const credential = await this.verifyCreation(ctx, f, body.response);
    const device = label(body.device, ctx.device), code = recoveryCode();
    const token = this.db.tx(() => {
      if (this.taken(f.name)) fail(409, 'name_taken', 'This name is taken');
      const { lastInsertRowid } = this.db.run('INSERT INTO accounts (name, key, recovery, created) VALUES (?, ?, ?, ?)', f.name, nameKey(f.name), recoveryHash(code), Date.now());
      this.storePasskey(Number(lastInsertRowid), credential, device);
      return this.newSession(Number(lastInsertRowid), credential.id, device);
    });
    log(`account ${f.name} created`);
    return { body: { name: f.name, recovery: code, token }, cookie: token };
  }

  async loginStart(ctx) {
    this.limit('login', ctx.ip, 30, 1 / 5);
    const options = await generateAuthenticationOptions({ rpID: ctx.rpID, userVerification: 'preferred' });
    return { flow: this.flow({ type: 'login', challenge: options.challenge }), options };
  }

  async loginFinish(ctx, body) {
    const f = this.takeFlow(body.flow, 'login');
    const key = this.db.get('SELECT p.*, a.name FROM passkeys p JOIN accounts a ON a.id = p.account WHERE p.id = ?', String(body.response?.id || ''));
    if (!key) fail(404, 'unknown_passkey', 'This passkey was removed or belongs to no account here');
    let v;
    try {
      v = await verifyAuthenticationResponse({
        response: body.response, expectedChallenge: f.challenge, expectedOrigin: ctx.origin, expectedRPID: ctx.rpID, requireUserVerification: false,
        credential: { id: key.id, publicKey: new Uint8Array(key.public_key), counter: key.counter, transports: JSON.parse(key.transports) },
      });
    } catch (e) { log('passkey sign-in refused:', e.message); }
    if (!v?.verified) fail(400, 'bad_passkey', 'The passkey could not be checked');
    this.db.run('UPDATE passkeys SET counter = ?, used = ? WHERE id = ?', v.authenticationInfo.newCounter, Date.now(), key.id);
    const token = this.newSession(key.account, key.id, label(body.device, ctx.device));
    return { body: { name: key.name, token }, cookie: token };
  }

  async passkeyStart(ctx, s) {
    const keys = this.db.all('SELECT id, transports FROM passkeys WHERE account = ?', s.account);
    if (keys.length >= MAX_PASSKEYS) fail(400, 'too_many', 'Remove a passkey first');
    const userId = crypto.createHash('sha256').update('user:' + s.account + ':' + nameKey(s.name)).digest().subarray(0, 16);
    const options = await this.creationOptions(ctx, s.name, userId, keys.map((k) => ({ id: k.id, transports: JSON.parse(k.transports) })));
    return { flow: this.flow({ type: 'add', account: s.account, challenge: options.challenge }), options };
  }

  async passkeyFinish(ctx, s, body) {
    const f = this.takeFlow(body.flow, 'add');
    if (f.account !== s.account) fail(400, 'expired', 'Please try again');
    const credential = await this.verifyCreation(ctx, f, body.response);
    this.db.tx(() => {
      this.storePasskey(s.account, credential, label(body.device, ctx.device));
      // a login from the recovery code belongs to no passkey yet: from now on to this one
      this.db.run('UPDATE sessions SET passkey = ? WHERE hash = ? AND passkey IS NULL', credential.id, s.hash);
    });
    return { ok: true };
  }

  devices(s) {
    const passkeys = this.db.all('SELECT id, label, created, used FROM passkeys WHERE account = ? ORDER BY created', s.account)
      .map((k) => ({ ...k, current: k.id === s.passkey }));
    const sessions = this.db.all('SELECT id, label, created, used, passkey FROM sessions WHERE account = ? ORDER BY used DESC', s.account)
      .map((x) => ({ ...x, current: x.id === s.id }));
    return { name: s.name, passkeys, sessions };
  }

  /** The passkey and every login that came from it. */
  removePasskey(s, id) {
    this.db.tx(() => {
      const r = this.db.run('DELETE FROM passkeys WHERE id = ? AND account = ?', String(id), s.account);
      if (r.changes) this.db.run('DELETE FROM sessions WHERE passkey = ? AND account = ?', String(id), s.account);
    });
    return { ok: true, signedOut: !this.db.get('SELECT 1 FROM sessions WHERE hash = ?', s.hash) };
  }

  removeSession(s, id) {
    this.db.run('DELETE FROM sessions WHERE id = ? AND account = ?', String(id), s.account);
    return { ok: true, signedOut: String(id) === s.id };
  }

  logout(s) { this.db.run('DELETE FROM sessions WHERE hash = ?', s.hash); }

  /** With the recovery code: sign in, by default throw out every passkey and login there was, and give out a new code. */
  recover(ctx, body) {
    this.limit('recover', ctx.ip, 6, 1 / 120);
    const key = nameKey(body.name);
    this.limit('recover-name', key, 10, 1 / 300);
    const a = this.db.get('SELECT id, name, recovery FROM accounts WHERE key = ?', key);
    if (!a || a.recovery !== recoveryHash(body.code)) fail(403, 'bad_code', 'Name or recovery code is wrong');
    const code = recoveryCode();
    const token = this.db.tx(() => {
      if (body.removeOthers !== false) {
        this.db.run('DELETE FROM passkeys WHERE account = ?', a.id);
        this.db.run('DELETE FROM sessions WHERE account = ?', a.id);
      }
      this.db.run('UPDATE accounts SET recovery = ? WHERE id = ?', recoveryHash(code), a.id);
      return this.newSession(a.id, null, label(body.device, ctx.device));
    });
    log(`account ${a.name} recovered`);
    return { body: { name: a.name, recovery: code, token }, cookie: token };
  }

  // ---------- sign in by code (a device without camera or keyboard) ----------

  linkStart(ctx, body) {
    this.limit('link-start', ctx.ip, 10, 1 / 10);
    if (this.links.size > 200) fail(503, 'busy', 'Too many devices are waiting');
    let code; do { code = randomCode(6); } while (this.links.has(code));
    const key = secret();
    this.links.set(code, { at: Date.now(), secret: sha(key), device: label(body.device, ctx.device), grant: null, waiting: null });
    // the address to confirm on, also as a QR code for programs that cannot draw one themselves
    const url = `${ctx.base}/link?c=${code}`;
    return { code, secret: key, ttl: LINK_MS / 1000, url, qr: qrRows(url) };
  }

  findLink(ctx, code) {
    this.limit('link-code', ctx.ip, 12, 1 / 20);
    const l = this.links.get(normCode(code));
    if (!l || l.grant || Date.now() - l.at > LINK_MS) fail(404, 'no_code', 'This code is not waiting (any more)');
    return l;
  }

  linkInfo(ctx, body) { return { device: this.findLink(ctx, body.code).device }; }

  linkApprove(ctx, s, body) {
    const l = this.findLink(ctx, body.code);
    l.grant = { account: s.account, passkey: s.passkey, name: s.name };
    l.waiting?.();
    return { ok: true, device: l.device };
  }

  /** Held open until somebody approves the code or the wait is over. */
  async linkWait(ctx, body, res) {
    const hash = sha(String(body.secret || ''));
    const entry = [...this.links].find(([, l]) => l.secret === hash);
    if (!entry) fail(404, 'no_code', 'This code has expired');
    const [code, l] = entry;
    if (!l.grant) {
      await new Promise((resolve) => {
        l.waiting?.();
        const done = () => { clearTimeout(t); l.waiting = null; resolve(); };
        const t = setTimeout(done, LINK_HOLD_MS);
        l.waiting = done;
        res.on('close', done);
      });
    }
    if (res.destroyed || !l.grant || !this.links.delete(code)) return { body: { status: 'waiting' } };   // single use
    // the passkey of the approver may have been removed while we waited
    if (l.grant.passkey && !this.db.get('SELECT 1 FROM passkeys WHERE id = ?', l.grant.passkey)) fail(404, 'no_code', 'This code has expired');
    const token = this.newSession(l.grant.account, l.grant.passkey, l.device);
    return { body: { status: 'ok', name: l.grant.name, token }, cookie: token };
  }
}
