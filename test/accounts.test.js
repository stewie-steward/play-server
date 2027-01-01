import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { boot, connect } from './helpers.js';
import { Device } from './authenticator.js';

const withAccounts = () => boot({ opts: { persist: true, trustProxy: true } });

test('accounts are off without a lasting data folder', async () => {
  const app = await boot({ opts: { trustProxy: true } });
  try {
    const d = new Device(app);
    assert.equal((await d.call('/api/me')).enabled, false);
    assert.equal((await d.call('/api/account/register/start', { name: 'Anna' })).status, 503);
    assert.equal(fs.existsSync(path.join(app.root, 'data', 'play.db')), false);
  } finally { await app.close(); }
});

test('create, sign out, sign in; names are unique and reserved ones refused; the database is copied', async () => {
  const app = await withAccounts();
  try {
    const d = new Device(app);
    const made = await d.create('Anna');
    assert.equal(made.status, 200, JSON.stringify(made));
    assert.match(made.recovery, /^[A-Z0-9]{5}(-[A-Z0-9]{5}){3}$/);
    assert.equal(await d.me(), 'Anna');
    assert.equal((await new Device(app).create('anna')).error, 'name_taken');
    assert.equal((await new Device(app).create('King')).error, 'bad_name');
    assert.equal((await new Device(app).create('x')).error, 'bad_name');
    await d.call('/api/account/logout', {});
    assert.equal(await d.me(), null);
    assert.equal((await d.signIn()).name, 'Anna');
    assert.equal(await d.me(), 'Anna');
    assert.equal(fs.readdirSync(path.join(app.root, 'data', 'backup')).length, 1);
  } finally { await app.close(); }
});

test('a foreign origin cannot write, and a write without an origin does not use the cookie', async () => {
  const app = await withAccounts();
  try {
    const d = new Device(app);
    await d.create('Anna');
    assert.equal((await d.call('/api/account/logout', {}, { origin: 'https://evil.example' })).status, 403);
    const r = await fetch(app.url + '/api/account/logout', { method: 'POST', headers: { 'content-type': 'application/json', cookie: d.cookie }, body: '{}' });
    assert.equal(r.status, 401);
    assert.equal(await d.me(), 'Anna');
  } finally { await app.close(); }
});

test('sign in by code; removing a passkey signs out everything that came from it', async () => {
  const app = await withAccounts();
  try {
    const phone = new Device(app), tv = new Device(app), laptop = new Device(app);
    await phone.create('Anna');
    const l = await tv.call('/api/account/link/start', {});
    const held = tv.call('/api/account/link/wait', { secret: l.secret });
    assert.ok(l.url.endsWith('/link?c=' + l.code));
    assert.ok(l.qr.length >= 21 && l.qr.every((row) => row.length === l.qr.length && /^[01]+$/.test(row)));
    assert.equal((await tv.call('/api/account/link/approve', { code: l.code })).status, 401);
    assert.ok((await phone.call('/api/account/link/info', { code: l.code })).device);
    assert.equal((await phone.call('/api/account/link/approve', { code: l.code })).status, 200);
    assert.equal((await held).status, 200);
    assert.equal(await tv.me(), 'Anna');
    assert.equal((await phone.call('/api/account/link/approve', { code: l.code })).error, 'no_code', 'a code works once');
    // the tv adds its own passkey; a laptop signs in with it
    assert.equal((await tv.addPasskey()).status, 200);
    laptop.auth.keys = tv.auth.keys;
    await laptop.signIn();
    const list = await phone.call('/api/account/devices');
    assert.equal(list.passkeys.length, 2);
    assert.equal(list.sessions.length, 3);
    // the phone's own passkey is the first one: the tv came from it and goes with it, the laptop came from the tv's passkey
    const own = list.passkeys.find((k) => k.current);
    const r = await laptop.call('/api/account/passkey/remove', { id: own.id });
    assert.equal(r.signedOut, false);
    assert.equal(await phone.me(), null);
    assert.equal(await tv.me(), null);
    assert.equal(await laptop.me(), 'Anna');
    assert.equal((await phone.signIn()).error, 'unknown_passkey');
  } finally { await app.close(); }
});

test('the recovery code throws everybody else out and is replaced; a session alone cannot get a new one', async () => {
  const app = await withAccounts();
  try {
    const owner = new Device(app);
    const { recovery } = await owner.create('Anna');
    const thief = new Device(app);
    thief.cookie = owner.cookie;                       // somebody else holds a signed-in session
    const list = await thief.call('/api/account/devices');
    await thief.addPasskey();
    await thief.call('/api/account/passkey/remove', { id: list.passkeys[0].id });
    const again = new Device(app);
    assert.equal((await again.call('/api/account/recover', { name: 'anna', code: 'AAAAA-AAAAA-AAAAA-AAAAA' })).status, 403);
    const r = await again.call('/api/account/recover', { name: 'anna', code: recovery.toLowerCase() });
    assert.equal(r.status, 200);
    assert.notEqual(r.recovery, recovery);
    assert.equal(await thief.me(), null);
    assert.equal(await again.me(), 'Anna');
    assert.equal((await again.call('/api/account/recover', { name: 'anna', code: recovery })).status, 403);
    assert.equal((await again.addPasskey()).status, 200);
    assert.equal((await again.call('/api/account/devices')).passkeys.length, 1);
  } finally { await app.close(); }
});

test('the hub: the account name is used when signed in, and nobody else may take it', async () => {
  const app = await withAccounts();
  try {
    const d = new Device(app);
    await d.create('Anna');
    const me = await connect(app, 'Somebody', {}, { cookie: d.cookie, origin: d.origin, 'x-forwarded-host': `localhost:${app.port}` });
    assert.equal(me.welcome.name, 'Anna');
    assert.equal(me.welcome.account, 'Anna');
    const guest = await connect(app, 'ANNA');
    assert.equal(guest.welcome.name, 'Player');
    assert.equal((await guest.wait('error')).code, 'name_taken');
    guest.send({ type: 'name', name: 'anna' });
    assert.equal((await guest.next('error')).code, 'name_taken');
    me.send({ type: 'name', name: 'Other' });
    assert.equal((await me.next('error')).code, 'name_fixed');
    me.close(); guest.close();
  } finally { await app.close(); }
});
