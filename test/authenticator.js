// A passkey in software: enough of WebAuthn to register and to sign in (no attestation, ES256).
import crypto from 'node:crypto';

const b64 = (b) => Buffer.from(b).toString('base64url');
const sha = (b) => crypto.createHash('sha256').update(b).digest();
const head = (major, n) => (n < 24 ? Buffer.from([major << 5 | n]) : n < 256 ? Buffer.from([major << 5 | 24, n]) : Buffer.from([major << 5 | 25, n >> 8, n & 255]));
function cbor(v) {
  if (typeof v === 'number') return v < 0 ? head(1, -1 - v) : head(0, v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  const e = v instanceof Map ? [...v] : Object.entries(v);
  return Buffer.concat([head(5, e.length), ...e.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

export class Authenticator {
  constructor(origin) { this.origin = origin; this.rpID = new URL(origin).hostname; this.keys = []; this.count = 0; }

  client(type, challenge) { return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false })); }

  create(options) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' }), id = crypto.randomBytes(16);
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
    const authData = Buffer.concat([sha(this.rpID), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
    this.keys.push({ id: b64(id), privateKey, user: options.user.id });
    return {
      id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64(this.client('webauthn.create', options.challenge)), attestationObject: b64(cbor({ fmt: 'none', attStmt: {}, authData })), transports: ['internal'] },
    };
  }

  get(options, key = this.keys.at(-1)) {
    const count = Buffer.alloc(4); count.writeUInt32BE(++this.count);
    const authData = Buffer.concat([sha(this.rpID), Buffer.from([0x05]), count]);
    const client = this.client('webauthn.get', options.challenge);
    return {
      id: key.id, rawId: key.id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64(client), authenticatorData: b64(authData), signature: b64(crypto.sign('sha256', Buffer.concat([authData, sha(client)]), key.privateKey)), userHandle: key.user },
    };
  }
}

/** A browser of one device: keeps the cookie, sends the origin, has its own passkeys. */
export class Device {
  constructor(app) { this.app = app; this.origin = `http://localhost:${app.port}`; this.cookie = ''; this.auth = new Authenticator(this.origin); }

  async call(path, body, headers = {}) {
    const r = await fetch(this.app.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin: this.origin, host: `localhost:${this.app.port}`, 'x-forwarded-host': `localhost:${this.app.port}`, ...(this.cookie ? { cookie: this.cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = r.headers.get('set-cookie');
    if (set) this.cookie = /=;/.test(set) ? '' : set.split(';')[0];
    const j = await r.json().catch(() => ({}));
    return { ...j, status: r.status };
  }

  async create(name) {
    const s = await this.call('/api/account/register/start', { name });
    if (!s.options) return s;
    return this.call('/api/account/register/finish', { flow: s.flow, response: this.auth.create(s.options) });
  }

  async signIn(key) {
    const s = await this.call('/api/account/login/start', {});
    return this.call('/api/account/login/finish', { flow: s.flow, response: this.auth.get(s.options, key) });
  }

  async addPasskey() {
    const s = await this.call('/api/account/passkey/start', {});
    return this.call('/api/account/passkey/finish', { flow: s.flow, response: this.auth.create(s.options) });
  }

  async me() { return (await this.call('/api/me')).account?.name ?? null; }
}
