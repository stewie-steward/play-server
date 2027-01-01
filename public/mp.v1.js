/* mp.v1.js - browser client for play-server (identity, rooms, groups, lockstep driver).
 * Served at /mp.v1.js by the server. Breaking changes get a new file name (mp.v2.js), old games keep working.
 *
 *   const mp = new MP.Client();               // identity comes from localStorage, shared by hub and games
 *   await mp.connect();
 *   mp.on('room', (snap) => ...);              // hub state
 *   const id = MP.launchId();                  // ?mp=<match id> in a game page
 *   const st = await mp.joinMatch(id);         // {seed, players, you, options, log, turn, ...}
 *   const drv = mp.driver({ ticksPerTurn: 6, init(st) {...reset sim...}, applyInput(slot, data, turn) {}, tick() {}, hash() { return '...'; } });
 *   // in the render loop: drv.pump(dtMs);  to act: mp.input({...});  when over: mp.end(result); mp.backToHub();
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.MP = factory(root);
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';
  var STORE_KEY = 'play.identity';

  function Emitter() { this._h = {}; }
  Emitter.prototype.on = function (t, f) { (this._h[t] = this._h[t] || []).push(f); return this; };
  Emitter.prototype.off = function (t, f) { this._h[t] = (this._h[t] || []).filter(function (x) { return x !== f; }); return this; };
  Emitter.prototype.emit = function (t, a, b) {
    var l = this._h[t] || [];
    for (var i = 0; i < l.length; i++) { try { l[i](a, b); } catch (e) { if (root.console) console.error('mp handler', t, e); } }
  };

  function loadId(storage) {
    try { var s = storage && storage.getItem(STORE_KEY); if (s) return JSON.parse(s) || {}; } catch (e) {}
    return {};
  }
  function saveId(storage, id) { try { if (storage) storage.setItem(STORE_KEY, JSON.stringify(id)); } catch (e) {} }

  function Client(opts) {
    Emitter.call(this);
    opts = opts || {};
    this.WS = opts.WebSocket || root.WebSocket;
    this.storage = 'storage' in opts ? opts.storage : (function () { try { return root.localStorage; } catch (e) { return null; } })();
    var loc = root.location || {};
    this.url = opts.url || ((loc.protocol === 'https:' ? 'wss://' : 'ws://') + loc.host + '/ws');
    var id = loadId(this.storage);
    this.pid = id.pid || null; this.token = id.token || null;
    this.name = opts.name || id.name || '';
    this.short = this.pid ? this.pid.slice(0, 4).toUpperCase() : '';
    this.room = { code: null }; this.chatLog = []; this.games = []; this.pendingMatch = null;
    this.rtt = 0; this.online = false; this.matchId = null; this.matchOpts = null;
    this._closed = false; this._retry = 0; this._queue = [];
    this._drivers = [];
    this.updating = false;     // the server restarts and keeps the match: show that instead of a lost connection
  }
  Client.prototype = Object.create(Emitter.prototype);

  Client.prototype.connect = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      var first = true;
      self._closed = false;
      function open() {
        var ws; try { ws = new self.WS(self.url); } catch (e) { return fail(e); }
        self.ws = ws;
        ws.onopen = function () {
          ws.send(JSON.stringify({ type: 'hello', pid: self.pid, token: self.token, name: self.name }));
        };
        ws.onmessage = function (ev) {
          var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
          if (m.type === 'welcome') {
            self.pid = m.pid; self.short = m.short; self.name = m.name;
            if (m.token) self.token = m.token;
            saveId(self.storage, { pid: self.pid, token: self.token, name: self.name });
            self.games = m.games; self.room = m.room; self.turnMs = m.turnMs; self.pendingMatch = m.match || null;
            self.online = true; self._retry = 0; self.updating = false;
            self._startPing();
            self.emit('welcome', m);
            if (first) { first = false; resolve(self); } else self.emit('reconnected', m);
            if (self.matchId) self._rejoin();
            return;
          }
          self._dispatch(m);
        };
        ws.onclose = function (ev) {
          self.online = false; self._stopPing();
          self.emit('close', ev);
          if (self._closed) return;
          if (ev && (ev.code === 4000)) { self.emit('replaced'); return; } // another tab took over this identity
          if (first && self._retry >= 3) { first = false; return reject(new Error('cannot connect')); }
          var delay = Math.min(5000, 400 * Math.pow(2, self._retry++));
          setTimeout(open, delay);
        };
        ws.onerror = function () {};
      }
      function fail(e) { if (first) { first = false; reject(e); } }
      open();
    });
  };

  Client.prototype.close = function () { this._closed = true; this._stopPing(); try { this.ws.close(); } catch (e) {} };
  Client.prototype._startPing = function () {
    var self = this; this._stopPing();
    this._pt = setInterval(function () { self.send({ type: 'ping', t: Date.now() }); }, 15000);
  };
  Client.prototype._stopPing = function () { if (this._pt) clearInterval(this._pt); this._pt = null; };

  Client.prototype.send = function (m) {
    if (this.ws && this.ws.readyState === 1) { this.ws.send(JSON.stringify(m)); return true; }
    return false;
  };

  Client.prototype._dispatch = function (m) {
    switch (m.type) {
      case 'pong': this.rtt = Date.now() - m.t; break;
      case 'room': this.room = m; if (!m.code) this.chatLog = []; break;
      case 'chat.history': this.chatLog = (m.msgs || []).slice(); break;
      case 'chat': this.chatLog = (this.chatLog || []).concat([m.m]).slice(-50); break;
      case 'name': this.name = m.name; saveId(this.storage, { pid: this.pid, token: this.token, name: this.name }); break;
      case 'match.state': this._matchState(m); return;
      case 'turn': for (var i = 0; i < this._drivers.length; i++) this._drivers[i]._turn(m); break;
      case 'match.ended': this.ended = m; for (var j = 0; j < this._drivers.length; j++) this._drivers[j].ended = m; break;
      case 'server.shutdown': this.updating = !!m.resume; this.emit('shutdown', m); break;
    }
    this.emit(m.type, m);
  };

  // ---- hub actions ----
  Client.prototype.setName = function (n) { this.name = n; return this.send({ type: 'name', name: n }); };
  Client.prototype.createRoom = function (game) { return this.send({ type: 'room.create', game: game || undefined }); };
  Client.prototype.joinRoom = function (code, game) { return this.send({ type: 'room.join', code: code, game: game || undefined }); };
  Client.prototype.leaveRoom = function () { return this.send({ type: 'room.leave' }); };
  /** Room chat (text only, max 200 characters, a few messages per second). Incoming: 'chat.history' on entering a room, then 'chat' {m:{id,t,pid,name,text,sys}}; mp.chatLog holds the last 50. */
  Client.prototype.chat = function (text) { return this.send({ type: 'chat', text: String(text || '') }); };
  Client.prototype.createGroup = function (game) { return this.send({ type: 'group.create', game: game }); };
  Client.prototype.joinGroup = function (gid) { return this.send({ type: 'group.join', gid: gid }); };
  Client.prototype.leaveGroup = function () { return this.send({ type: 'group.leave' }); };
  Client.prototype.ready = function (r) { return this.send({ type: 'group.ready', ready: r !== false }); };
  Client.prototype.setTeam = function (t) { return this.send({ type: 'group.team', team: t }); };
  Client.prototype.setGame = function (g) { return this.send({ type: 'group.game', game: g }); };
  Client.prototype.setOptions = function (o) { return this.send({ type: 'group.options', options: o }); };
  /** Own choices (the game's `picks`, for example {deck:'CD'}). */
  Client.prototype.pick = function (o) { return this.send({ type: 'group.pick', pick: o }); };
  /** Computer seats, leader only: bot({add:true, team, level}), bot({id, team, level, pick}), bot({id, remove:true}). */
  Client.prototype.bot = function (o) { return this.send(Object.assign({}, o, { type: 'group.bot' })); };
  Client.prototype.kick = function (pid) { return this.send({ type: 'group.kick', pid: pid }); };
  Client.prototype.start = function () { return this.send({ type: 'group.start' }); };

  // ---- match ----
  Client.prototype.joinMatch = function (mid, o) {
    var self = this; o = o || {};
    this.matchId = mid; this.matchOpts = o;
    return new Promise(function (resolve, reject) {
      function ok(st) { cleanup(); resolve(st); }
      function bad(e) { if (e.ref === 'match.join') { cleanup(); self.matchId = null; reject(new Error(e.msg || e.code)); } }
      function cleanup() { self.off('match.state', ok); self.off('error', bad); }
      self.on('match.state', ok); self.on('error', bad);
      self.send({ type: 'match.join', mid: mid, spectate: !!o.spectate });
    });
  };
  Client.prototype._rejoin = function () { this.send({ type: 'match.join', mid: this.matchId, spectate: !!(this.matchOpts && this.matchOpts.spectate) }); };
  Client.prototype._matchState = function (m) {
    this.matchState = m;
    for (var i = 0; i < this._drivers.length; i++) this._drivers[i]._state(m);
    this.emit('match.state', m);
  };
  Client.prototype.input = function (d) { return this.send({ type: 'match.input', d: d }); };
  Client.prototype.hash = function (n, h) { return this.send({ type: 'match.hash', n: n, h: h }); };
  Client.prototype.end = function (result) { return this.send({ type: 'match.end', result: result }); };
  Client.prototype.backToHub = function () { this.close(); if (root.location) root.location.href = '/'; };

  /**
   * Lockstep driver. Turns arrive every turnMs from the server; each turn applies its inputs (in order) and then
   * runs ticksPerTurn sim ticks. pump(dtMs) spreads those ticks evenly over the turn, so that things move smoothly although the
   * server only speaks every turnMs, and catches up fast after a reconnect. The hash is taken after the last tick of a turn.
   * opts: { ticksPerTurn, init(state), applyInput(slot, data, turn), tick(), hash() -> string, hashEvery (turns, default 50), onReady() }
   */
  Client.prototype.driver = function (opts) {
    var d = new Driver(this, opts);
    this._drivers.push(d);
    if (this.matchState) d._state(this.matchState);
    return d;
  };

  function Driver(client, o) {
    this.c = client; this.o = o; this.hashEvery = o.hashEvery || 50;
    this.queue = []; this.next = 0; this.acc = 0; this.ready = false; this.desync = null; this.ended = null; this.turnsRun = 0;
    this.cur = null; this.done = 0;      // the turn that is being played and how many of its ticks have run
    var self = this;
    client.on('desync', function (m) { self.desync = m; if (o.onDesync) o.onDesync(m); });
  }
  Driver.prototype._state = function (st) {
    this.queue = []; this.next = 0; this.acc = 0; this.ready = false; this.state = st; this.turnsRun = 0; this.cur = null; this.done = 0;
    this.ended = st.ended ? { result: st.result } : null;
    this.o.init(st);
    for (var n = 0; n < st.turn; n++) this.queue.push({ n: n, i: st.log[n] || [] });
    this.next = st.turn;
    this.catchup = this.queue.length;
  };
  Driver.prototype._turn = function (m) {
    if (!this.state) return;
    if (m.n < this.next) return;
    if (m.n > this.next) { this.c._rejoin(); return; } // gap: resync from the log
    this.queue.push({ n: m.n, i: m.i }); this.next = m.n + 1;
  };
  /** One tick. False if there is no turn to play. */
  Driver.prototype._step = function () {
    if (!this.cur) {
      if (!this.queue.length) return false;
      var t = this.cur = this.queue.shift(); this.done = 0;
      for (var k = 0; k < t.i.length; k++) this.o.applyInput(t.i[k][0], t.i[k][1], t.n);
    }
    this.o.tick();
    if (++this.done >= this.o.ticksPerTurn) {
      var n = this.cur.n; this.cur = null; this.turnsRun++;
      if (this.o.hash && n % this.hashEvery === this.hashEvery - 1 && this.state.you >= 0) this.c.hash(n, this.o.hash());
    }
    return true;
  };
  /** Number of queued turns not yet run. */
  Driver.prototype.backlog = function () { return this.queue.length; };
  /** How far the clock is between two ticks, 0..1: for drawing things between their last two places. */
  Driver.prototype.alpha = function () { var ms = this.state ? this.state.turnMs / this.o.ticksPerTurn : 1; return Math.min(1, this.acc / ms); };
  /** Runs what is due. Returns the number of ticks. */
  Driver.prototype.pump = function (dtMs) {
    if (!this.state) return 0;
    var turnMs = this.state.turnMs, per = this.o.ticksPerTurn, ran = 0;
    if (this.queue.length * turnMs > 3000) { // fast-forward (reconnect / background tab), as much as fits into about 60 ms, so that the page stays alive
      var t0 = Date.now();
      while (this.queue.length * turnMs > 800 && (Date.now() - t0 < 60 || ran < per)) { this._step(); ran++; }
      this.acc = 0;
    } else {
      var late = this.queue.length * turnMs, step = turnMs / per / (late > 800 ? 3 : late > 300 ? 2 : late > 150 ? 1.1 : 1);
      this.acc += dtMs;
      while (this.acc >= step && this._step()) { this.acc -= step; ran++; }
      if (this.acc > step) this.acc = step; // stalled waiting for the server, do not bank time
    }
    if (!this.ready && this.queue.length <= 3) { this.ready = true; if (this.o.onReady) this.o.onReady(); }
    return ran;
  };

  return {
    Client: Client,
    launchId: function () { try { return new URLSearchParams(root.location.search).get('mp'); } catch (e) { return null; } },
    joinCode: function () { try { return new URLSearchParams(root.location.search).get('join'); } catch (e) { return null; } },
    inviteLink: function (code) { return root.location.origin + '/?join=' + encodeURIComponent(code); },
    shortId: function (pid) { return pid ? pid.slice(0, 4).toUpperCase() : ''; },
  };
});
