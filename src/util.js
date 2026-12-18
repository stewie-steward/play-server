import crypto from 'node:crypto';

// code alphabet without look-alikes (no 0/O, 1/I/L)
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function randomCode(len = 4) {
  let s = '';
  const b = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[b[i] % CODE_ALPHABET.length];
  return s;
}
export function normCode(c) {
  return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0').slice(0, 8);
}
export const randomId = (bytes = 8) => crypto.randomBytes(bytes).toString('hex');
export const randomSeed = () => crypto.randomBytes(4).readUInt32BE(0);

export function sanitizeName(n) {
  let s = String(n ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩<>&"'`]/g, '');
  s = [...s.trim().replace(/\s+/g, ' ')].slice(0, 12).join('').trim();
  return s;
}

/** Chat text: no control, bidi or zero-width characters, one line, at most 200 characters. Rendered by the clients as text, never as HTML. */
export function sanitizeChat(t) {
  let s = String(t ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ');
  return [...s.replace(/\s+/g, ' ').trim()].slice(0, 200).join('').trim();
}

/** Token bucket. */
export class Bucket {
  constructor(capacity, perSecond) { this.cap = capacity; this.rate = perSecond; this.tokens = capacity; this.t = Date.now(); }
  take(n = 1) {
    const now = Date.now();
    this.tokens = Math.min(this.cap, this.tokens + (now - this.t) / 1000 * this.rate);
    this.t = now;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

export function intEnv(name, def) {
  const v = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) ? v : def;
}
export function log(...a) { console.log(new Date().toISOString(), ...a); }
