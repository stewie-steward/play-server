/* account.v1.js - passkey login of the play server, for the hub, the account page and the games behind it.
 * Served at /account.v1.js. Breaking changes get a new file name, old games keep working.
 *
 *   PlayAccount.me()          -> { enabled, account: { name } | null }
 *   PlayAccount.create(name)  -> { name, recovery }     PlayAccount.signIn()  PlayAccount.addPasskey()
 *   PlayAccount.api(path, body)   any other call of the server's API, as the signed-in player
 */
(function (root) {
  'use strict';
  function api(path, body) {
    var o = { credentials: 'same-origin', cache: 'no-store' };
    if (body !== undefined) { o.method = 'POST'; o.headers = { 'content-type': 'application/json' }; o.body = JSON.stringify(body); }
    return fetch(path, o).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.ok) return j;
        var e = new Error(j.msg || 'The server answered ' + r.status);
        e.status = r.status; e.code = j.error; e.data = j;
        throw e;
      });
    });
  }
  function bytes(s) {
    var t = atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), a = new Uint8Array(t.length);
    for (var i = 0; i < t.length; i++) a[i] = t.charCodeAt(i);
    return a.buffer;
  }
  function text(buf) {
    var a = new Uint8Array(buf), s = '';
    for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function supported() { return !!(root.PublicKeyCredential && root.navigator && navigator.credentials); }
  function explain(e) {
    if (e && e.name === 'NotAllowedError') return new Error('Cancelled, or no passkey was chosen.');
    if (e && e.name === 'InvalidStateError') return new Error('This device already has a passkey for your account.');
    if (e && e.name === 'SecurityError') return new Error('Passkeys do not work on this address.');
    return e;
  }
  function make(options) {
    options.challenge = bytes(options.challenge);
    options.user.id = bytes(options.user.id);
    (options.excludeCredentials || []).forEach(function (c) { c.id = bytes(c.id); });
    return navigator.credentials.create({ publicKey: options }).then(function (c) {
      var r = c.response;
      return { id: c.id, rawId: text(c.rawId), type: c.type, clientExtensionResults: {},
        response: { clientDataJSON: text(r.clientDataJSON), attestationObject: text(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] } };
    }, function (e) { throw explain(e); });
  }
  function use(options) {
    options.challenge = bytes(options.challenge);
    (options.allowCredentials || []).forEach(function (c) { c.id = bytes(c.id); });
    return navigator.credentials.get({ publicKey: options }).then(function (c) {
      var r = c.response;
      return { id: c.id, rawId: text(c.rawId), type: c.type, clientExtensionResults: {},
        response: { clientDataJSON: text(r.clientDataJSON), authenticatorData: text(r.authenticatorData), signature: text(r.signature), userHandle: r.userHandle ? text(r.userHandle) : undefined } };
    }, function (e) { throw explain(e); });
  }
  function need() { if (!supported()) return Promise.reject(new Error('This browser has no passkeys. Use "sign in by code" instead.')); return null; }

  var A = {
    api: api,
    supported: supported,
    me: function () { return api('/api/me').catch(function () { return { enabled: false }; }); },
    create: function (name) {
      return need() || api('/api/account/register/start', { name: name }).then(function (s) {
        return make(s.options).then(function (response) { return api('/api/account/register/finish', { flow: s.flow, response: response }); });
      });
    },
    signIn: function () {
      return need() || api('/api/account/login/start', {}).then(function (s) {
        return use(s.options).then(function (response) { return api('/api/account/login/finish', { flow: s.flow, response: response }); });
      });
    },
    addPasskey: function () {
      return need() || api('/api/account/passkey/start', {}).then(function (s) {
        return make(s.options).then(function (response) { return api('/api/account/passkey/finish', { flow: s.flow, response: response }); });
      });
    },
    /** The address of the account page, coming back to this page afterwards. */
    page: function () { return '/account?back=' + encodeURIComponent(location.pathname); },
  };
  root.PlayAccount = A;
})(typeof self !== 'undefined' ? self : this);
