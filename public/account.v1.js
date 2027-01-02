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

  // ---------- a game behind the hub: savegames that follow the player, and the shared leaderboard ----------
  // ui.js calls PlayAccount.game(config) once. config:
  //   id, version (number: the rules of this build), save: localStorage key of the running game,
  //   board: localStorage key of the local best list, merge: { key: function(mine, theirs) -> text } for other things that only grow,
  //   filters: [{ id, label, names: {value: shown} }], detail(entry) -> text, canWatch(code), watch(code),
  //   confirm(options) -> Promise<bool>, toast(text), idle() -> the menu is still up and nothing is being played
  var MIN_PUSH = 15000;

  function ls(k, v) {
    try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {}
    return null;
  }
  function json(k, def) { try { var v = JSON.parse(ls(k)); return v && typeof v === 'object' ? v : def; } catch (e) { return def; } }
  function hashOf(s) {
    if (s === null || s === undefined) return null;
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36) + ':' + s.length;
  }
  function parseList(t) { try { var a = JSON.parse(t); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  /** The local best lists of two devices: every game once, the best 20. */
  function mergeBoards(mine, theirs) {
    var seen = {}, all = [];
    parseList(mine).concat(parseList(theirs)).forEach(function (r) {
      if (!r || typeof r.score !== 'number' || seen[r.id]) return;
      seen[r.id] = 1; all.push(r);
    });
    all.sort(function (a, b) { return b.score - a.score || a.id - b.id; });
    return all.length ? JSON.stringify(all.slice(0, 20)) : mine;
  }
  function ago(t) { var m = Math.round((Date.now() - t) / 60000); return m < 2 ? 'just now' : m < 90 ? m + ' min ago' : m < 48 * 60 ? Math.round(m / 60) + ' h ago' : new Date(t).toLocaleDateString(); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }

  A.merge = { boards: mergeBoards };

  A.game = function (cfg) {
    var STATE = 'play.sync.' + cfg.id, CLAIM = 'play.claim.' + cfg.id, me = null, enabled = false, busy = null, lastPush = {}, held = {}, outdated = false, reloading = false;
    var slots = [];                                   // [key, merge function or null]
    if (cfg.save) slots.push([cfg.save, null]);
    if (cfg.board) slots.push([cfg.board, mergeBoards]);
    for (var k in cfg.merge || {}) slots.push([k, cfg.merge[k]]);

    function state() { var s = json(STATE, {}); if (s.account !== (me && me.name)) s = { account: me && me.name, slots: {}, sent: {} }; s.slots = s.slots || {}; s.sent = s.sent || {}; return s; }
    function keep(s) { ls(STATE, JSON.stringify(s)); }
    function note(key, rev, data) { var s = state(); s.slots[key] = { rev: rev, hash: hashOf(data) }; keep(s); }
    function url(key) { return '/api/saves/' + cfg.id + (key ? '/' + encodeURIComponent(key) : ''); }

    /** Write one slot on the server. Resolves to 'ok', 'conflict' or 'newer'. */
    function put(key, data, base) {
      return api(url(key), { data: data, base: base, version: cfg.version }).then(function (r) { note(key, r.rev, data); return 'ok'; }, function (e) {
        if (e.code === 'newer_version') { tooOld(); return 'newer'; }
        if (e.code === 'conflict') return 'conflict';
        if (e.code === 'full' || e.code === 'too_large') cfg.toast(e.message);
        throw e;
      });
    }
    function tooOld() { if (!outdated) { outdated = true; cfg.toast('A save is from a newer version of the game: reload to update'); } }

    function ask(key, theirs) {
      return cfg.confirm({
        title: 'Two saved games',
        text: 'This device and ' + (theirs.device || 'another device') + ' (' + ago(theirs.updated) + ') have different saved games. Which one do you want to keep? The other one is lost.',
        ok: 'Use the other', cancel: 'Keep this one',
      });
    }

    /** Bring one slot in step. `apply`: collects what has to change on this device. */
    function step(key, merge, remote, apply) {
      var s = state(), st = s.slots[key] || { rev: 0, hash: null }, local = ls(key), lh = hashOf(local);
      var rev = remote ? remote.rev : 0, here = lh !== st.hash, there = rev !== st.rev;
      if (!here && !there) return null;
      if (!there) return put(key, local, st.rev);
      if (remote && !remote.deleted && remote.version > cfg.version) { tooOld(); return null; }
      return (remote && !remote.deleted ? api(url(key)) : Promise.resolve({ rev: rev, data: null, deleted: true })).then(function (got) {
        var data = got.data === undefined ? null : got.data;
        if (data === local) { note(key, got.rev, local); return; }
        if (merge) {
          if (data === null && local === null) { note(key, got.rev, null); return; }
          if (data === null) return put(key, local, got.rev);
          var both = local === null ? data : merge(local, data);
          if (both !== local) apply.push({ key: key, data: both, rev: got.rev, server: data });
          else return put(key, both, got.rev);
          return;
        }
        // a running game: one of the two has to win
        var mineChanged = here && !(local === null && !st.rev);
        if (data === null && local !== null && !st.rev) return put(key, local, got.rev);
        if (!mineChanged || local === null) { apply.push({ key: key, data: data, rev: got.rev, server: data }); return; }
        if (data === null) return put(key, local, got.rev);
        return ask(key, got).then(function (other) {
          if (other) apply.push({ key: key, data: data, rev: got.rev, server: data });
          else return put(key, local, got.rev);
        });
      });
    }

    /** Apply what came from the server: the game has read its storage already, so the page is loaded again and ui.js writes first. */
    function take(apply) {
      if (!apply.length || !cfg.idle()) return;       // somebody is playing: the next start takes care of it
      try { sessionStorage.setItem('play.pending', JSON.stringify(apply.map(function (a) { return { key: a.key, data: a.data, state: STATE, account: me.name, rev: a.rev, hash: hashOf(a.server) }; }))); } catch (e) { return; }
      reloading = true;
      location.reload();
    }

    function sync() {
      if (!me || busy) return busy || Promise.resolve();
      busy = api(url()).then(function (index) {
        var apply = [], chain = Promise.resolve();
        slots.forEach(function (x) { chain = chain.then(function () { return step(x[0], x[1], index.slots[x[0]], apply); }); });
        return chain.then(function () { take(apply); });
      }).then(function () { return offer(); }).catch(function () {}).then(function () { busy = null; });
      return busy;
    }

    /** While playing: send what changed here. A slot that was changed elsewhere too waits for the next full sync. */
    function push(now) {
      if (!me || busy) return;
      var s = state();
      slots.forEach(function (x) {
        var key = x[0], st = s.slots[key] || { rev: 0, hash: null }, local = ls(key);
        if (hashOf(local) === st.hash || held[key] || (!now && Date.now() - (lastPush[key] || 0) < MIN_PUSH)) return;
        lastPush[key] = Date.now();
        put(key, local, st.rev).then(function (r) { if (r === 'conflict') { held[key] = true; if (cfg.idle()) { held[key] = false; sync(); } else cfg.toast('Saved differently on another device: choose at the next start'); } }).catch(function () {});
      });
    }

    // ---- scores ----
    function entries() { return parseList(ls(cfg.board)).filter(function (r) { return r && r.code && (!cfg.canWatch || cfg.canWatch(r.code)); }); }
    function upload(list) {
      return api('/api/scores/' + cfg.id, { entries: list.map(function (r) { return cfg.entry ? cfg.entry(r) : { replay: r.code, at: r.id }; }) }).then(function (res) {
        var s = state();
        list.forEach(function (r) { s.sent[r.id] = 1; });
        keep(s);
        return res.results;
      });
    }
    /** The first time on a device: ask whether the games already played here go on the shared list. */
    function offer() {
      if (!me || !cfg.board) return;
      var s = state(), fresh = entries().filter(function (r) { return !s.sent[r.id]; }).slice(0, 20), claim = ls(CLAIM) === '1';
      if (!fresh.length || (s.offered && !claim) || !cfg.idle()) return;
      var go = claim ? Promise.resolve(true) : cfg.confirm({ title: 'Your games so far', text: 'Put your ' + fresh.length + ' best games from this device on the shared leaderboard?', ok: 'Upload', cancel: 'No' });
      return go.then(function (yes) {
        var t = state(); t.offered = true; if (!yes) fresh.forEach(function (r) { t.sent[r.id] = 1; }); keep(t);
        ls(CLAIM, null);
        if (!yes) return;
        return upload(fresh).then(function (res) {
          var ok = res.filter(function (r) { return r.ok; }).length;
          cfg.toast(ok === res.length ? 'Uploaded ' + ok + (ok === 1 ? ' game' : ' games') : 'Uploaded ' + ok + ' of ' + res.length + ' games');
        });
      });
    }

    function query(filters, extra) {
      var q = [];
      for (var k in filters) if (filters[k] !== '') q.push((k === 'version' ? 'version' : 'f.' + k) + '=' + encodeURIComponent(filters[k]));
      return '/api/scores/' + cfg.id + '?' + q.concat(extra || []).join('&');
    }
    function signInLink(text, claim) {
      var b = el('button', 'gu-act wide', text); b.type = 'button';
      b.onclick = function () { if (claim) ls(CLAIM, '1'); if (cfg.leave) cfg.leave(); location.href = A.page(); };
      return b;
    }

    // ---- the shared list ----
    var chosen = { version: String(cfg.version) }, allScores = false, tab = 'mine';
    function world(box) {
      box.textContent = '';
      var bar = el('div'), list = el('div', 'gu-list');
      bar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px';
      box.appendChild(bar); box.appendChild(list);
      list.appendChild(el('div', 'none', 'Loading...'));
      api(query(chosen, allScores ? ['all=1'] : [])).then(function (r) {
        function select(id, label, values, shown, any) {
          var sel = el('select', 'gu-in'); sel.style.cssText = 'flex:1;min-width:130px;font-size:13px;min-height:44px;padding:6px 8px'; sel.setAttribute('aria-label', label);
          [['', any]].concat(values.map(function (v) { return [String(v), shown(v)]; })).forEach(function (o) {
            var x = el('option', '', o[1]); x.value = o[0]; if ((chosen[id] || '') === o[0]) x.selected = true; sel.appendChild(x);
          });
          sel.onchange = function () { chosen[id] = sel.value; world(box); };
          bar.appendChild(sel);
        }
        var versions = r.versions.indexOf(cfg.version) < 0 ? [cfg.version].concat(r.versions) : r.versions;
        select('version', 'Version', versions, function (v) { return 'Version ' + v + (v === cfg.version ? ' (this one)' : ''); }, 'All versions');
        (cfg.filters || []).forEach(function (f) {
          var name = function (v) { return f.names && f.names[v] !== undefined ? f.names[v] : v; };
          select(f.id, f.label, r.filters[f.id] || [], name, 'All: ' + f.label.toLowerCase());
        });
        var one = el('button', 'gu-act', allScores ? 'All scores' : 'Best per player'); one.type = 'button'; one.style.flex = '1';
        one.onclick = function () { allScores = !allScores; world(box); };
        bar.appendChild(one);
        list.textContent = '';
        if (!r.entries.length) list.appendChild(el('div', 'none', 'No scores yet with these filters'));
        r.entries.forEach(function (e, i) {
          var row = el('div', 'e' + (e.mine ? ' me' : ''));
          row.appendChild(el('span', '', (i + 1) + '.'));
          var mid = el('div'); mid.style.minWidth = '0';
          mid.appendChild(el('div', 'nm', e.name));
          var d = [cfg.detail ? cfg.detail(e) : ''];
          if (chosen.version === '') d.push('v' + e.version);
          if (!e.checked) d.push('not checked');
          mid.appendChild(el('div', 'dt', d.filter(Boolean).join(', ')));
          row.appendChild(mid);
          row.appendChild(el('span', 'sc', String(e.score)));
          var bt = el('div', 'bt');
          if (e.replay && cfg.watch && (!cfg.canWatchVersion || cfg.canWatchVersion(e.version))) {
            var w = el('button', 'pl', '\u25b6'); w.type = 'button'; w.title = 'Watch replay'; w.setAttribute('aria-label', 'Watch replay of ' + e.name);
            w.onclick = function () { api('/api/scores/' + cfg.id + '/' + e.id + '/replay').then(function (x) { cfg.watch(x.replay); }).catch(function (err) { cfg.toast(err.message); }); };
            bt.appendChild(w);
          }
          bt.style.minWidth = '44px';
          row.appendChild(bt);
          list.appendChild(row);
        });
        if (!me) box.appendChild(signInLink('Sign in to put your scores here'));
      }).catch(function () { list.textContent = ''; list.appendChild(el('div', 'none', 'The shared leaderboard cannot be reached')); });
    }

    var asked = /[?&]replay=(\d+)/.exec(location.search), wanted = asked && asked[1];
    /** `?replay=<id>`: the link of the hub's leaderboard. */
    function watchAsked() {
      if (!wanted || !cfg.watch || reloading) return;      // a reload keeps the address, the next start watches
      var id = wanted; wanted = null;
      try { history.replaceState(null, '', location.pathname); } catch (e) {}
      api('/api/scores/' + cfg.id + '/' + id + '/replay').then(function (x) {
        if (cfg.canWatchVersion && !cfg.canWatchVersion(x.version)) { cfg.toast('This replay is from another version of the game'); return; }
        cfg.watch(x.replay);
      }).catch(function (e) { cfg.toast(e.message); });
    }

    var handle = {
      /** Leaderboard screen: this device, or everyone. */
      board: function (box, local) {
        if (!enabled) return local(box);
        box.textContent = '';
        var seg = el('div', 'gu-seg'), body = el('div');
        seg.style.marginBottom = '8px';
        [['mine', 'This device'], ['all', 'Everyone']].forEach(function (t) {
          var b = el('button', tab === t[0] ? 'on' : '', t[1]); b.type = 'button';
          b.onclick = function () { tab = t[0]; handle.board(box, local); };
          seg.appendChild(b);
        });
        box.appendChild(seg); box.appendChild(body);
        if (tab === 'mine') local(body); else world(body);
      },
      /** End screen: send the score, or say what place it would get. */
      end: function (box, o) {
        if (!enabled) return;
        var line = el('div', 'gu-hint'); line.style.cssText = 'text-align:center;font-size:12px;margin:0';
        box.appendChild(line);
        var f = { version: String(cfg.version) };
        for (var k in o.filters || {}) f[k] = String(o.filters[k]);
        function place(prefix) {
          return api(query(f, ['score=' + o.score])).then(function (r) { line.textContent = prefix + r.place + ' on the shared leaderboard'; });
        }
        if (!me) {
          place('This would be place #').then(function () { box.appendChild(signInLink('Sign in to claim it', true)); }).catch(function () {});
          return;
        }
        line.textContent = cfg.checked === false ? 'Sending your score...' : 'The server checks your score...';
        // the game has put the entry on the local list just before
        var r = parseList(ls(cfg.board)).filter(function (x) { return x.code === o.code; })[0] || { id: Date.now(), code: o.code, score: o.score };
        upload([r]).then(function (res) {
          if (!res[0].ok) { line.textContent = res[0].error; return; }
          return place('Place #');
        }).catch(function () { var s = state(); delete s.sent[r.id]; s.offered = s.offered || false; keep(s); ls(CLAIM, '1'); line.textContent = 'Not sent, it goes up at the next start'; });
      },
      /** "Delete save data": the copy on the server goes too. */
      wipe: function () {
        var done = function () { ls(STATE, null); ls(CLAIM, null); };
        if (!me) { done(); return Promise.resolve(); }
        me = null;                                  // nothing more goes up
        return api(url(), { wipe: true }).then(done, done);
      },
      signedIn: function () { return me && me.name; },
      enabled: function () { return enabled; },
      sync: sync,
      push: push,
      ready: null,
    };

    handle.ready = A.me().then(function (r) {
      enabled = !!r.enabled; me = r.account || null;
      // a signed-in player first gets the savegames of other devices: that may load the page again
      if (enabled) setTimeout(function () { sync().then(function () { if (me) setTimeout(watchAsked, 100); else watchAsked(); }); }, 100);
      if (!me) return handle;
      setInterval(function () { push(false); }, 4000);
      document.addEventListener('visibilitychange', function () { if (document.hidden) push(true); else if (cfg.idle()) sync(); });
      return handle;
    });
    return handle;
  };
  root.PlayAccount = A;
})(typeof self !== 'undefined' ? self : this);
