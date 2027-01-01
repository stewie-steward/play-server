import crypto from 'node:crypto';
import { chosen } from './config.js';
import { nameKey } from './names.js';
import { randomCode, normCode, randomId, randomSeed, sanitizeName, sanitizeChat, Bucket, log } from './util.js';

export const TURN_MS = 100;              // default length of a turn; a game can ask for 50
const BEAT_MS = 50;                      // the clock behind all matches
const ROOM_CAP = 16;
const GROUPS_PER_ROOM = 8;
const MAX_ROOMS = 300;
const OFFLINE_ROOM_MS = 60_000;          // leave the room after this long offline (hub)
const OFFLINE_MATCH_MS = 10 * 60_000;    // ... but keep the seat this long while a match runs
const ROOM_IDLE_MS = 2 * 3600_000;
const MATCH_ENDED_KEEP_MS = 10 * 60_000;
const MATCH_ABANDONED_MS = 30 * 60_000;
const MATCH_MAX_MS = 12 * 3600_000;      // a war in Continuous Steel can take an evening
const MAX_TEAMS = 8;
const CHAT_KEEP = 50;
const BOT_LEVELS = ['easy', 'normal', 'hard'];
const RESUME_WAIT_MS = 20_000;           // after a restart the clock waits this long for the players who were there
const PERSIST_MS = 1000;
const PID_RE = /^[0-9a-f]{16}$/;
const TOKEN_RE = /^[0-9a-f]{32}$/;

const send = (ws, obj) => { if (ws && ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); };
const err = (ws, code, msg, ref) => { send(ws, { type: 'error', code, msg, ref }); return false; };

export class Hub {
  /**
   * @param {{secret:string, store:{games:any[], isAvailable:(id:string)=>boolean}, state?:import('./state.js').StateStore, resume?:boolean}} o
   * `state` keeps rooms and matches over a restart; `resume`: the data folder lasts, so players are told that the match goes on.
   */
  constructor({ secret, store, state = null, resume = false, accounts = null }) {
    this.accounts = accounts;
    this.state = state;
    this.resume = resume && !!state;
    this.newTurns = [];
    this.secret = secret;
    this.store = store;
    this.players = new Map();   // pid -> player
    this.rooms = new Map();     // code -> room
    this.matches = new Map();   // mid -> match
    this.ipFails = new Map();   // ip -> Bucket (wrong room codes)
    this.dirty = new Set();
    this.shuttingDown = false;
    this.startWaitMs = 0;       // tests: overrides the wait of every game
    this.beat = 0;
    this.turnTimer = setInterval(() => this.tick(), BEAT_MS);
    this.sweepTimer = setInterval(() => this.sweep(), 5000);
    this.turnTimer.unref(); this.sweepTimer.unref();
    if (state) {
      try { this.restore(state.load()); } catch (e) { log('state: could not restore', e.message); }
      this.persistTimer = setInterval(() => this.persist(), PERSIST_MS);
      this.persistTimer.unref();
    }
  }

  // ---------- keeping rooms and matches over a restart ----------

  persist() {
    if (!this.state) return;
    const players = [...this.players.values()].filter((p) => p.room || [...this.matches.values()].some((m) => m.players.some((x) => x.pid === p.pid)))
      .map((p) => ({ pid: p.pid, name: p.name, room: p.room }));
    const rooms = [...this.rooms.values()].map((r) => ({ code: r.code, members: [...r.members], groups: [...r.groups.values()], chat: r.chat, chatSeq: r.chatSeq, createdAt: r.createdAt }));
    const matches = [...this.matches.values()].map((m) => ({
      id: m.id, roomCode: m.roomCode, groupId: m.groupId, game: m.game, seed: m.seed, options: m.options, players: m.players,
      turnMs: m.turnMs, startWaitMs: m.startWaitMs, people: m.people, turn: m.turn, pending: m.pending, started: m.started,
      everJoined: [...m.everJoined], desynced: [...m.desynced], ended: m.ended, result: m.result, startedAt: m.startedAt, endedAt: m.endedAt,
      // who was playing: the clock waits a moment for them
      present: m.waitFor ? [...m.waitFor] : [...m.joined],
    }));
    const turns = this.newTurns; this.newTurns = [];
    try { this.state.save({ v: 1, players, rooms, matches }, turns, matches.map((m) => m.id)); }
    catch (e) { this.newTurns = turns.concat(this.newTurns); log('state: not saved', e.message); }
  }

  restore(snap) {
    if (!snap || snap.v !== 1) return;
    const now = Date.now();
    for (const s of snap.players) {
      const p = this.newPlayer(s.pid);
      p.name = s.name; p.room = s.room; p.offlineSince = now;
    }
    for (const r of snap.rooms) {
      this.rooms.set(r.code, { code: r.code, members: new Set(r.members), groups: new Map(r.groups.map((g) => [g.id, g])), chat: r.chat, chatSeq: r.chatSeq, createdAt: r.createdAt, lastActive: now });
    }
    for (const m of snap.matches) {
      const { present, ...rest } = m;
      this.matches.set(m.id, {
        ...rest, joined: new Set(), spectators: new Set(), hashes: new Map(), desynced: new Set(m.desynced), everJoined: new Set(m.everJoined),
        firstJoinAt: 0, lastJoined: now, waitFor: new Set(present), waitUntil: 0,
      });
    }
    if (this.rooms.size || this.matches.size) log(`state: restored ${this.rooms.size} rooms and ${this.matches.size} matches`);
  }

  /** Is a match of this game running? Its files stay as they are until it is over. */
  isPlaying(game) {
    for (const m of this.matches.values()) if (!m.ended && m.game === game) return true;
    return false;
  }

  stats() {
    let online = 0;
    for (const p of this.players.values()) if (p.ws) online++;
    return { players: online, rooms: this.rooms.size, matches: this.matches.size };
  }

  game(id) { return this.store.games.find((g) => g.id === id && g.enabled && this.store.isAvailable(id)); }
  /** A game a game session can be about: available and multiplayer-capable. */
  sessionGame(id) { const g = this.game(id); return g && this.store.supportsMp(id) ? g : null; }
  tokenFor(pid) { return crypto.createHmac('sha256', this.secret).update(pid).digest('hex').slice(0, 32); }

  // ---------- connection lifecycle ----------

  /** First message of every connection. Returns the context or null (connection should be closed). */
  hello(ws, msg, ip) {
    let p = null;
    let issued = false;
    if (PID_RE.test(msg.pid || '') && TOKEN_RE.test(msg.token || '') && crypto.timingSafeEqual(Buffer.from(msg.token), Buffer.from(this.tokenFor(msg.pid)))) {
      p = this.players.get(msg.pid);
      if (!p) { p = this.newPlayer(msg.pid); }
    } else {
      p = this.newPlayer(randomId(8));
      issued = true;
    }
    // signed in: a browser by its cookie, a desktop game by the token it sends
    const account = ws.session || this.accounts?.session(/^[0-9a-f]{64}$/.test(msg.session || '') ? msg.session : null) || null;
    ws.session = account;
    let refused = false;
    const name = sanitizeName(msg.name);
    if (account) p.name = account.name;
    else {
      if (name) { if (this.accounts?.taken(name)) refused = true; else p.name = name; }
      if (!p.name || this.accounts?.taken(p.name)) p.name = 'Player';
    }
    if (p.ws && p.ws !== ws) { try { p.ws.close(4000, 'replaced'); } catch {} this.detach(p.ws, true); }
    p.ws = ws;
    p.offlineSince = 0;
    p.lastSeen = Date.now();
    const ctx = { player: p, ip, bucket: new Bucket(40, 25), matchBucket: new Bucket(120, 60), matchId: null };
    ws.ctx = ctx;
    const room = p.room && this.rooms.get(p.room);
    const out = { type: 'welcome', pid: p.pid, short: p.short, name: p.name, serverTime: Date.now(), turnMs: TURN_MS, games: this.publicGames() };
    if (issued) out.token = this.tokenFor(p.pid);
    if (account) out.account = account.name;
    out.room = room ? this.snapshot(room) : { type: 'room', code: null };
    const g = room && this.groupOf(room, p.pid);
    if (g && g.state === 'playing' && this.matches.has(g.matchId)) out.match = { mid: g.matchId, game: g.game, url: `/${g.game}/?mp=${g.matchId}` };
    send(ws, out);
    if (refused) err(ws, 'name_taken', `${name} belongs to an account. Sign in to use it.`, 'name');
    if (room) { this.sendChatHistory(p, room); this.markDirty(room); }
    return ctx;
  }

  newPlayer(pid) {
    const p = { pid, short: pid.slice(0, 4).toUpperCase(), name: '', ws: null, room: null, offlineSince: 0, lastSeen: Date.now(), chatBucket: new Bucket(4, 0.5) };
    this.players.set(pid, p);
    return p;
  }

  publicGames() {
    return this.store.games.filter((g) => g.enabled && this.store.isAvailable(g.id)).map((g) => ({
      id: g.id, name: g.name, description: g.description, players: g.players, mode: g.mode, teams: g.teams, options: g.options, picks: g.picks, bots: g.bots, url: `/${g.id}/`, multiplayer: this.store.supportsMp(g.id),
    }));
  }

  /** Socket closed. `replaced`: another connection took over, don't mark offline. */
  detach(ws, replaced = false) {
    const ctx = ws.ctx;
    if (!ctx) return;
    const p = ctx.player;
    if (p.ws !== ws) return;
    p.ws = null;
    ws.ctx = null;
    if (ctx.matchId) this.matchPresence(ctx.matchId, p);
    if (replaced) return;
    p.offlineSince = Date.now();
    const room = p.room && this.rooms.get(p.room);
    if (room) this.markDirty(room);
  }

  // ---------- message dispatch ----------

  handle(ws, msg) {
    const ctx = ws.ctx;
    if (!ctx || this.shuttingDown) return;      // what arrives after the last save would be lost: do not act on it
    const p = ctx.player;
    p.lastSeen = Date.now();
    const t = msg.type;
    const inMatch = t === 'match.input' || t === 'match.hash';      // an action game sends one input per turn: a lost one would be a stuck key
    if (!(inMatch ? ctx.matchBucket : ctx.bucket).take()) return err(ws, 'rate_limited', 'too many messages', t);
    switch (t) {
      case 'ping': return send(ws, { type: 'pong', t: msg.t, serverTime: Date.now() });
      case 'name': {
        const n = sanitizeName(msg.name);
        if (!n) return err(ws, 'bad_request', 'empty name', t);
        if (ws.session && nameKey(n) !== nameKey(ws.session.name)) return err(ws, 'name_fixed', 'Signed in, you play under the name of your account', t);
        if (!ws.session && this.accounts?.taken(n)) return err(ws, 'name_taken', `${n} belongs to an account. Sign in to use it.`, t);
        p.name = n;
        const room = this.roomOf(p);
        if (room) this.markDirty(room);
        return send(ws, { type: 'name', name: n });
      }
      case 'room.create': return this.roomCreate(ctx, msg);
      case 'room.join': return this.roomJoin(ctx, msg);
      case 'room.leave': return this.leaveRoom(p);
      case 'chat': return this.chatSend(ctx, msg);
      case 'group.create': return this.groupCreate(ctx, msg);
      case 'group.join': return this.groupJoin(ctx, msg);
      case 'group.leave': return this.groupLeave(p);
      case 'group.ready': return this.groupMut(ctx, (room, g, m) => { m.ready = !!msg.ready; });
      case 'group.team': return this.groupMut(ctx, (room, g, m) => {
        const tm = msg.team | 0;
        if (!this.gameOf(g)?.teams) return err(ws, 'bad_request', 'this game has no teams', t);
        if (tm < 0 || tm >= MAX_TEAMS) return err(ws, 'bad_request', 'bad team', t);
        m.team = tm; m.ready = m.pid === g.leader;
      });
      case 'group.pick': return this.groupMut(ctx, (room, g, m) => { m.pick = chosen(this.gameOf(g)?.picks, { ...m.pick, ...cleanOptions(msg.pick) }); });
      case 'group.bot': return this.groupLeader(ctx, (room, g) => this.groupBot(ws, g, msg, t));
      case 'group.game': return this.groupLeader(ctx, (room, g) => {
        const def = this.sessionGame(msg.game);
        if (!def) return err(ws, 'bad_game', 'game not available for multiplayer', t);
        if (g.members.length > def.players.max) return err(ws, 'too_many', `${def.name} allows at most ${def.players.max} players`, t);
        g.game = def.id; g.options = chosen(def.options, null);
        for (const m of g.members) m.pick = chosen(def.picks, null);
        if (!def.bots) g.members = g.members.filter((m) => !m.bot);
        if (!def.teams) for (const m of g.members) m.team = 0;
        this.resetReady(g);
      });
      case 'group.options': return this.groupLeader(ctx, (room, g) => {
        const o = cleanOptions(msg.options);
        if (!o) return err(ws, 'bad_request', 'options must be a small flat object', t);
        const list = this.gameOf(g)?.options || [];
        g.options = list.length ? chosen(list, { ...g.options, ...o }) : o;      // a game without a list takes any small object
        this.resetReady(g);
      });
      case 'group.kick': return this.groupLeader(ctx, (room, g) => {
        const pid = String(msg.pid || '');
        if (pid === p.pid) return;
        const k = this.players.get(pid);
        if (!k || !g.members.some((m) => m.pid === pid)) return;
        this.removeFromGroup(room, k);
        if (k.ws) send(k.ws, { type: 'kicked', msg: 'removed from the game session' });
      });
      case 'group.start': return this.groupStart(ctx);
      case 'match.join': return this.matchJoin(ctx, msg);
      case 'match.input': return this.matchInput(ctx, msg);
      case 'match.hash': return this.matchHash(ctx, msg);
      case 'match.end': return this.matchEnd(ctx, msg);
      default: return err(ws, 'bad_request', 'unknown message type', t);
    }
  }

  // ---------- rooms ----------

  roomOf(p) { return p.room ? this.rooms.get(p.room) : null; }
  groupOf(room, pid) { for (const g of room.groups.values()) if (g.members.some((m) => m.pid === pid)) return g; return null; }
  gameOf(g) { return this.store.games.find((x) => x.id === g.game); }

  roomCreate(ctx, msg) {
    const p = ctx.player;
    if (p.room) this.leaveRoom(p);
    if (this.rooms.size >= MAX_ROOMS) return err(p.ws, 'busy', 'server is full', 'room.create');
    let code; do { code = randomCode(4); } while (this.rooms.has(code));
    const room = { code, members: new Set(), groups: new Map(), chat: [], chatSeq: 0, createdAt: Date.now(), lastActive: Date.now() };
    this.rooms.set(code, room);
    this.enterRoom(room, p);
    log(`room ${code} created`);
    if (msg.game) {
      const def = this.sessionGame(msg.game);
      if (def) this.newGroup(room, p, def);
    }
    this.markDirty(room);
  }

  roomJoin(ctx, msg) {
    const p = ctx.player;
    const code = normCode(msg.code);
    let b = this.ipFails.get(ctx.ip);
    if (!b) { b = new Bucket(8, 1 / 6); this.ipFails.set(ctx.ip, b); }
    const room = this.rooms.get(code);
    if (!room) {
      if (!b.take()) return err(p.ws, 'rate_limited', 'too many wrong codes, wait a moment', 'room.join');
      return err(p.ws, 'no_room', 'no such room', 'room.join');
    }
    if (p.room === code) return this.markDirty(room);
    if (room.members.size >= ROOM_CAP) return err(p.ws, 'room_full', 'room is full', 'room.join');
    if (p.room) this.leaveRoom(p);
    this.enterRoom(room, p);
    if (msg.game && !room.groups.size) {
      const def = this.sessionGame(msg.game);
      if (def && room.members.size === 1) this.newGroup(room, p, def);
    }
    this.markDirty(room);
  }

  enterRoom(room, p) {
    room.members.add(p.pid); p.room = room.code; room.lastActive = Date.now();
    this.sendChatHistory(p, room);
    this.chatPush(room, { sys: true, text: `${p.name} joined` });
  }

  leaveRoom(p) {
    const room = this.roomOf(p);
    if (!room) { if (p.ws) send(p.ws, { type: 'room', code: null }); return; }
    this.removeFromGroup(room, p, true);
    room.members.delete(p.pid);
    p.room = null;
    if (room.members.size) this.chatPush(room, { sys: true, text: `${p.name} left` });
    if (p.ws) send(p.ws, { type: 'room', code: null });
    if (!room.members.size) { this.rooms.delete(room.code); this.dirty.delete(room); log(`room ${room.code} closed`); }
    else this.markDirty(room);
  }

  // ---------- groups ----------

  newGroup(room, p, def) {
    const g = { id: randomId(3), game: def.id, leader: p.pid, state: 'lobby', matchId: null, options: chosen(def.options, null), members: [], lastResult: null, botSeq: 0 };
    g.members.push({ pid: p.pid, ready: true, team: 0, pick: chosen(def.picks, null) });
    room.groups.set(g.id, g);
    return g;
  }

  groupCreate(ctx, msg) {
    const p = ctx.player; const room = this.roomOf(p);
    if (!room) return err(p.ws, 'no_room', 'join a room first', 'group.create');
    const def = this.sessionGame(msg.game);
    if (!def) return err(p.ws, 'bad_game', 'game not available for multiplayer', 'group.create');
    if (room.groups.size >= GROUPS_PER_ROOM) return err(p.ws, 'too_many', 'too many game sessions in this room', 'group.create');
    const old = this.groupOf(room, p.pid);
    if (old) { if (old.state === 'playing') return err(p.ws, 'in_match', 'your game session is playing', 'group.create'); this.removeFromGroup(room, p); }
    this.newGroup(room, p, def);
    this.markDirty(room);
  }

  groupJoin(ctx, msg) {
    const p = ctx.player; const room = this.roomOf(p);
    if (!room) return err(p.ws, 'no_room', 'join a room first', 'group.join');
    const g = room.groups.get(String(msg.gid || ''));
    if (!g) return err(p.ws, 'no_group', 'no such game session', 'group.join');
    if (g.members.some((m) => m.pid === p.pid)) return;
    if (g.state !== 'lobby') return err(p.ws, 'in_match', 'game session is playing', 'group.join');
    const def = this.gameOf(g);
    if (g.members.length >= def.players.max) return err(p.ws, 'group_full', `${def.name} allows at most ${def.players.max} players`, 'group.join');
    const old = this.groupOf(room, p.pid);
    if (old) { if (old.state === 'playing') return err(p.ws, 'in_match', 'your game session is playing', 'group.join'); this.removeFromGroup(room, p); }
    g.members.push({ pid: p.pid, ready: false, team: def.teams ? this.defaultTeam(g) : 0, pick: chosen(def.picks, null) });
    this.markDirty(room);
  }

  /** Computer seats: { add:true, team, level } | { id, team, level } | { id, remove:true }. Only for games with `bots`. */
  groupBot(ws, g, msg, ref) {
    const def = this.gameOf(g);
    if (!def || !def.bots) return err(ws, 'bad_request', 'this game has no computer players', ref);
    const level = BOT_LEVELS.includes(msg.level) ? msg.level : null, team = Number.isInteger(msg.team) && msg.team >= 0 && msg.team < MAX_TEAMS ? msg.team : null;
    if (msg.add) {
      if (g.members.length >= def.players.max) return err(ws, 'group_full', `${def.name} allows at most ${def.players.max} players`, ref);
      g.botSeq = (g.botSeq || 0) + 1;
      g.members.push({ pid: 'bot:' + g.botSeq, bot: level || 'normal', name: 'Computer ' + g.botSeq, ready: true, team: def.teams ? team ?? this.defaultTeam(g) : 0, pick: chosen(def.picks, null) });
    } else {
      const m = g.members.find((x) => x.bot && x.pid === msg.id);
      if (!m) return;
      if (msg.remove) g.members = g.members.filter((x) => x !== m);
      else { if (level) m.bot = level; if (team != null && def.teams) m.team = team; if (msg.pick) m.pick = chosen(def.picks, { ...m.pick, ...cleanOptions(msg.pick) }); }
    }
    this.resetReady(g);
  }

  defaultTeam(g) {
    const counts = new Array(MAX_TEAMS).fill(0);
    for (const m of g.members) counts[m.team]++;
    let best = 0;
    for (let i = 1; i < 2; i++) if (counts[i] < counts[best]) best = i; // default: balance two teams
    return best;
  }

  groupLeave(p) {
    const room = this.roomOf(p);
    if (!room) return;
    const g = this.groupOf(room, p.pid);
    if (g && g.state === 'playing') return err(p.ws, 'in_match', 'your game session is playing', 'group.leave');
    this.removeFromGroup(room, p);
    this.markDirty(room);
  }

  removeFromGroup(room, p, force = false) {
    const g = this.groupOf(room, p.pid);
    if (!g) return;
    g.members = g.members.filter((m) => m.pid !== p.pid);
    const next = g.members.find((m) => !m.bot);
    if (!next) {
      room.groups.delete(g.id);
    } else if (g.leader === p.pid) {
      g.leader = next.pid;
      next.ready = true;
    }
    this.markDirty(room);
  }

  groupMut(ctx, fn) {
    const p = ctx.player; const room = this.roomOf(p);
    const g = room && this.groupOf(room, p.pid);
    if (!g) return err(p.ws, 'no_group', 'you are not in a game session');
    if (g.state !== 'lobby') return err(p.ws, 'in_match', 'game session is playing');
    const m = g.members.find((x) => x.pid === p.pid);
    if (fn(room, g, m) !== false) { if (g.leader === p.pid) m.ready = true; this.markDirty(room); }
  }

  groupLeader(ctx, fn) {
    const p = ctx.player; const room = this.roomOf(p);
    const g = room && this.groupOf(room, p.pid);
    if (!g) return err(p.ws, 'no_group', 'you are not in a game session');
    if (g.leader !== p.pid) return err(p.ws, 'not_leader', 'only the session leader can do that');
    if (g.state !== 'lobby') return err(p.ws, 'in_match', 'game session is playing');
    fn(room, g);
    this.markDirty(room);
  }

  groupStart(ctx) {
    const p = ctx.player; const room = this.roomOf(p);
    const g = room && this.groupOf(room, p.pid);
    const ref = 'group.start';
    if (!g) return err(p.ws, 'no_group', 'you are not in a game session', ref);
    if (g.leader !== p.pid) return err(p.ws, 'not_leader', 'only the session leader can start', ref);
    if (g.state !== 'lobby') return err(p.ws, 'in_match', 'game session is already playing', ref);
    const def = this.sessionGame(g.game);
    if (!def) return err(p.ws, 'bad_game', 'game not available for multiplayer', ref);
    const n = g.members.length;
    if (n < def.players.min) return err(p.ws, 'too_few', `${def.name} needs at least ${def.players.min} players`, ref);
    if (n > def.players.max) return err(p.ws, 'too_many', `${def.name} allows at most ${def.players.max} players`, ref);
    for (const m of g.members) {
      if (m.bot) continue;
      const mp = this.players.get(m.pid);
      if (!mp.ws) return err(p.ws, 'offline', `${mp.name} is offline`, ref);
      if (!m.ready && m.pid !== g.leader) return err(p.ws, 'not_ready', `${mp.name} is not ready`, ref);
    }
    if (def.mode === 'teams' && new Set(g.members.map((m) => m.team)).size < 2) return err(p.ws, 'one_team', 'need at least two teams', ref);
    const players = g.members.map((m, slot) => {
      const mp = m.bot ? { short: '', name: m.name } : this.players.get(m.pid);
      return { slot, pid: m.pid, short: mp.short, name: mp.name, team: def.mode === 'versus' ? slot : def.mode === 'coop' ? 0 : m.team, pick: chosen(def.picks, m.pick), bot: m.bot || null };
    });
    const mid = randomId(6);
    const match = {
      id: mid, roomCode: room.code, groupId: g.id, game: def.id, seed: randomSeed(), options: { ...g.options }, players,
      turnMs: def.turnMs, startWaitMs: def.startWait * 1000, people: players.filter((x) => !x.bot).length,
      turn: 0, log: {}, pending: [], joined: new Set(), spectators: new Set(), hashes: new Map(), desynced: new Set(),
      started: false, everJoined: new Set(), firstJoinAt: 0,
      ended: false, result: null, startedAt: Date.now(), endedAt: 0, lastJoined: Date.now(),
    };
    this.matches.set(mid, match);
    g.state = 'playing'; g.matchId = mid; g.lastResult = null;
    log(`match ${mid} (${def.id}) started in room ${room.code} with ${n} players`);
    for (const pl of players) if (!pl.bot) send(this.players.get(pl.pid).ws, { type: 'launch', mid, game: def.id, url: `/${def.id}/?mp=${mid}` });
    const lp = this.players.get(g.leader);
    this.chatPush(room, { sys: true, text: `${lp ? lp.name : 'The leader'} started ${def.name} (${players.map((x) => x.name).join(def.mode === 'versus' ? ' vs ' : ', ')})` });
    this.markDirty(room);
  }

  // ---------- chat ----------

  /** The leader is always ready; changing the game or its options un-readies everybody else. */
  resetReady(g) { for (const m of g.members) m.ready = !!m.bot || m.pid === g.leader; }

  sendChatHistory(p, room) { if (p.ws) send(p.ws, { type: 'chat.history', msgs: room.chat }); }

  chatPush(room, m) {
    const e = { id: ++room.chatSeq, t: Date.now(), ...m };
    room.chat.push(e);
    if (room.chat.length > CHAT_KEEP) room.chat.shift();
    room.lastActive = Date.now();
    const s = JSON.stringify({ type: 'chat', m: e });
    for (const pid of room.members) { const pl = this.players.get(pid); if (pl && pl.ws) send(pl.ws, s); }
  }

  chatSend(ctx, msg) {
    const p = ctx.player, room = this.roomOf(p);
    if (!room) return err(p.ws, 'no_room', 'join a room first', 'chat');
    const text = sanitizeChat(msg.text);
    if (!text) return;
    if (!p.chatBucket.take()) return err(p.ws, 'rate_limited', 'slow down a little', 'chat');
    this.chatPush(room, { pid: p.pid, name: p.name, text });
  }

  // ---------- room snapshots ----------

  markDirty(room) { this.dirty.add(room); if (!this.flushQueued) { this.flushQueued = true; setImmediate(() => this.flush()); } }
  flush() {
    this.flushQueued = false;
    for (const room of this.dirty) {
      if (!this.rooms.has(room.code)) continue;
      const s = JSON.stringify(this.snapshot(room));
      for (const pid of room.members) { const pl = this.players.get(pid); if (pl && pl.ws) send(pl.ws, s); }
    }
    this.dirty.clear();
  }

  snapshot(room) {
    return {
      type: 'room', code: room.code,
      players: [...room.members].map((pid) => { const q = this.players.get(pid); return { pid, short: q.short, name: q.name, online: !!q.ws }; }),
      groups: [...room.groups.values()].map((g) => ({
        id: g.id, game: g.game, leader: g.leader, state: g.state, matchId: g.matchId, options: g.options, lastResult: g.lastResult,
        members: g.members.map((m) => ({ pid: m.pid, ready: m.ready, team: m.team, pick: m.pick, ...(m.bot ? { bot: m.bot, name: m.name } : {}) })),
      })),
    };
  }

  // ---------- matches ----------

  matchPlayer(match, pid) { return match.players.find((x) => x.pid === pid); }

  matchJoin(ctx, msg) {
    const p = ctx.player;
    const match = this.matches.get(String(msg.mid || ''));
    if (!match) return err(p.ws, 'no_match', 'match not found (finished or server restarted)', 'match.join');
    const me = this.matchPlayer(match, p.pid);
    let slot = -1;
    if (me) slot = me.slot;
    else if (msg.spectate && p.room === match.roomCode) slot = -1;
    else return err(p.ws, 'not_in_match', 'you are not part of this match', 'match.join');
    if (ctx.matchId && ctx.matchId !== match.id) this.matchLeave(ctx);
    ctx.matchId = match.id;
    (me ? match.joined : match.spectators).add(p.pid);
    match.lastJoined = Date.now();
    if (me) { match.everJoined.add(p.pid); if (!match.firstJoinAt) match.firstJoinAt = Date.now(); }
    if (match.waitFor && !match.waitUntil) match.waitUntil = Date.now() + RESUME_WAIT_MS;
    send(p.ws, {
      type: 'match.state', mid: match.id, game: match.game, seed: match.seed, options: match.options, players: match.players,
      you: slot, turn: match.turn, log: match.log, turnMs: match.turnMs, started: match.started, ended: match.ended, result: match.result,
      online: match.players.filter((x) => match.joined.has(x.pid)).map((x) => x.slot),
    });
    this.matchPresence(match.id, p);
    if (!match.started && match.everJoined.size === match.people) this.startMatch(match);
  }

  startMatch(match) {
    match.started = true;
    this.matchBroadcast(match, { type: 'match.start', turn: match.turn, late: match.players.filter((x) => !x.bot && !match.everJoined.has(x.pid)).map((x) => x.slot) });
    log(`match ${match.id} clock started`);
  }

  matchLeave(ctx) {
    const match = this.matches.get(ctx.matchId);
    ctx.matchId = null;
    if (match) { match.joined.delete(ctx.player.pid); match.spectators.delete(ctx.player.pid); }
  }

  matchPresence(mid, p) {
    const match = this.matches.get(mid);
    if (!match) return;
    const me = this.matchPlayer(match, p.pid);
    const online = !!(p.ws && p.ws.ctx && p.ws.ctx.matchId === mid);
    if (!online) { match.joined.delete(p.pid); match.spectators.delete(p.pid); }
    if (me) this.matchBroadcast(match, { type: 'match.presence', slot: me.slot, online });
  }

  matchBroadcast(match, obj) {
    const s = JSON.stringify(obj);
    for (const set of [match.joined, match.spectators]) for (const pid of set) {
      const pl = this.players.get(pid);
      if (pl && pl.ws) send(pl.ws, s);
    }
  }

  matchInput(ctx, msg) {
    const match = this.matches.get(ctx.matchId);
    if (!match) return err(ctx.player.ws, 'no_match', 'join a match first', 'match.input');
    const me = this.matchPlayer(match, ctx.player.pid);
    if (!me) return; // spectators cannot act
    if (match.ended) return;
    if (msg.d === undefined) return err(ctx.player.ws, 'bad_request', 'input needs d', 'match.input');
    if (match.pending.length >= 200) return; // flood guard, the per-connection bucket normally hits first
    match.pending.push([me.slot, msg.d]);
  }

  matchHash(ctx, msg) {
    const match = this.matches.get(ctx.matchId);
    const me = match && this.matchPlayer(match, ctx.player.pid);
    if (!me) return;
    const n = msg.n | 0;
    const h = String(msg.h ?? '').slice(0, 40);
    if (n < 0 || n >= match.turn || !h) return;
    let m = match.hashes.get(n);
    if (!m) { m = new Map(); match.hashes.set(n, m); }
    m.set(me.slot, h);
    if (new Set(m.values()).size > 1 && !match.desynced.has(n)) {
      match.desynced.add(n);
      const hashes = Object.fromEntries(m);
      log(`match ${match.id}: DESYNC at turn ${n} ${JSON.stringify(hashes)}`);
      this.matchBroadcast(match, { type: 'desync', n, hashes });
    }
    for (const k of match.hashes.keys()) if (k < match.turn - 400) match.hashes.delete(k);
  }

  matchEnd(ctx, msg) {
    const match = this.matches.get(ctx.matchId);
    const me = match && this.matchPlayer(match, ctx.player.pid);
    if (!me || match.ended) return;
    const result = msg.result === undefined ? null : msg.result;
    if (JSON.stringify(result ?? null).length > 1000) return err(ctx.player.ws, 'bad_request', 'result too large', 'match.end');
    this.finishMatch(match, result, me.slot);
  }

  finishMatch(match, result, by) {
    match.ended = true; match.result = result; match.endedAt = Date.now();
    this.matchBroadcast(match, { type: 'match.ended', result, by, turn: match.turn });
    const room = this.rooms.get(match.roomCode);
    const g = room && room.groups.get(match.groupId);
    if (g && g.matchId === match.id) {
      g.state = 'lobby'; g.matchId = null; g.lastResult = { game: match.game, result, players: match.players.map((x) => ({ pid: x.pid, name: x.name, team: x.team })) };
      this.resetReady(g);
      this.chatPush(room, { sys: true, text: `${this.gameOf(g)?.name || match.game} finished` });
      this.markDirty(room);
    }
    log(`match ${match.id} ended`);
  }

  tick() {
    this.beat++;
    for (const match of this.matches.values()) {
      if (match.ended || (this.beat * BEAT_MS) % match.turnMs) continue;
      if (!match.started) {
        // hold turn 0 until every seat has loaded the page once, or the wait is over
        if (match.firstJoinAt && Date.now() - match.firstJoinAt > (this.startWaitMs || match.startWaitMs)) this.startMatch(match); else continue;
      }
      if (!match.joined.size && !match.spectators.size) continue; // clock only runs while somebody watches
      if (match.waitFor) {        // restored after a restart: the others get a moment to come back
        if (Date.now() < match.waitUntil && [...match.waitFor].some((pid) => !match.joined.has(pid))) continue;
        match.waitFor = null;
      }
      const n = match.turn++;
      const inputs = match.pending; match.pending = [];
      if (inputs.length) { match.log[n] = inputs; if (this.state) this.newTurns.push([match.id, n, inputs]); }
      this.matchBroadcast(match, { type: 'turn', n, i: inputs });
    }
  }

  sweep() {
    const now = Date.now();
    for (const p of this.players.values()) {
      if (p.ws) continue;
      const room = this.roomOf(p);
      if (room) {
        const g = this.groupOf(room, p.pid);
        const limit = g && g.state === 'playing' ? OFFLINE_MATCH_MS : OFFLINE_ROOM_MS;
        if (now - p.offlineSince > limit) this.leaveRoom(p);
      } else if (now - p.offlineSince > 3600_000) this.players.delete(p.pid);
    }
    for (const room of this.rooms.values()) {
      if (now - room.lastActive > ROOM_IDLE_MS && ![...room.members].some((pid) => this.players.get(pid)?.ws)) {
        for (const pid of [...room.members]) { const q = this.players.get(pid); if (q) this.leaveRoom(q); }
      } else if ([...room.members].some((pid) => this.players.get(pid)?.ws)) room.lastActive = now;
    }
    for (const match of [...this.matches.values()]) {
      const idle = !match.joined.size && !match.spectators.size;
      if (match.ended ? now - match.endedAt > MATCH_ENDED_KEEP_MS && idle
        : now - match.startedAt > MATCH_MAX_MS || (idle && now - match.lastJoined > MATCH_ABANDONED_MS)) {
        if (!match.ended) this.finishMatch(match, { abandoned: true }, -1);
        this.matches.delete(match.id);
      }
    }
    for (const [ip, b] of this.ipFails) if (now - b.t > 600_000) this.ipFails.delete(ip);
  }

  /** Room existence check for invite pages. */
  roomInfo(code) {
    const room = this.rooms.get(normCode(code));
    if (!room) return null;
    const g = [...room.groups.values()][0];
    return { code: room.code, players: room.members.size, game: g ? g.game : null };
  }

  shutdown() {
    this.persist();             // first: who is connected now is who the matches wait for
    this.shuttingDown = true;
    clearInterval(this.turnTimer); clearInterval(this.sweepTimer); clearInterval(this.persistTimer);
    for (const p of this.players.values()) if (p.ws) { send(p.ws, { type: 'server.shutdown', reconnectMs: 3000, resume: this.resume }); try { p.ws.close(1012, 'restart'); } catch {} }
    this.state?.close();
    this.state = null;
  }
}

function cleanOptions(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const keys = Object.keys(o);
  if (keys.length > 16) return null;
  const out = {};
  for (const k of keys) {
    if (!/^[\w.-]{1,32}$/.test(k)) return null;
    const v = o[k];
    if (typeof v === 'string') { if (v.length > 64) return null; out[k] = v; }
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
    else return null;
  }
  return out;
}
