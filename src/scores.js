// The shared leaderboard of each game. Where the rules run in node, the server plays the replay and takes the score from it;
// the Godot games cannot be replayed here, their scores are marked as not checked.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fail } from './http.js';
import { log } from './util.js';

/** `checked`: the server replays the game. `filters`: what a list can be narrowed to, besides the version. */
export const SCORED = {
  'col-strat': { checked: true, filters: ['difficulty', 'income'] },
  'castle-storm': { checked: true, filters: ['difficulty'] },
  'conquering-settlers': { checked: true, filters: ['difficulty', 'size'] },
  'card-skirmish': { checked: true, filters: ['difficulty', 'deck'] },
  'cool-smash': { filters: ['game', 'difficulty', 'speed'] },
  'continuous-steel': { filters: ['start', 'difficulty'] },
  'clashing-shadows': { filters: ['army', 'difficulty'] },
  'consuming-shadows': { filters: ['hero'] },
};
export const MAX_REPLAY = 400 * 1024;
export const MAX_BATCH = 20;
export const ACCOUNT_QUOTA = 20 * 1024 * 1024;
const TOP = 100;

const here = path.dirname(fileURLToPath(import.meta.url));
const int = (v, max = 1e9) => (Number.isSafeInteger(v) && v >= 0 && v <= max ? v : null);
const word = (v) => { const s = String(v ?? ''); return /^[\w. +-]{1,24}$/.test(s) ? s : null; };

/** Bytes an account uses: savegames and replays. */
export const usedBy = (db, account) =>
  db.get('SELECT (SELECT IFNULL(SUM(size), 0) FROM saves WHERE account = ?1) + (SELECT IFNULL(SUM(LENGTH(replay)), 0) FROM scores WHERE account = ?1) AS n', account).n;

export class Scores {
  constructor(db, store, { timeout = 30_000, parallel = 2 } = {}) {
    Object.assign(this, { db, store, timeout, parallel, running: 0, queue: [] });
  }

  /** One replay in a process of its own, so that a long or broken one cannot stall the matches. */
  async check(game, replay) {
    const root = this.store.rootOf(game);
    const sim = root && path.join(root, 'sim.js');
    if (!sim || !fs.existsSync(sim)) fail(503, 'no_game', 'This game is not available at the moment');
    if (this.running >= this.parallel) {
      if (this.queue.length >= 50) fail(503, 'busy', 'The server is busy checking scores, try again');
      await new Promise((r) => this.queue.push(r));
    } else this.running++;
    try {
      return await new Promise((resolve) => {
        const cp = spawn(process.execPath, ['--max-old-space-size=384', path.join(here, 'verify-child.js')], { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '', err = '';
        const t = setTimeout(() => cp.kill('SIGKILL'), this.timeout);
        cp.stdout.on('data', (d) => { out += d; });
        cp.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
        cp.stdin.on('error', () => {});
        cp.on('close', () => {
          clearTimeout(t);
          if (err) log(`score check ${game}:`, err.trim().slice(0, 500));
          try { resolve(JSON.parse(out)); } catch { resolve({ error: 'This replay could not be checked' }); }
        });
        cp.stdin.end(JSON.stringify({ sim, game, replay }));
      });
    } finally {
      const next = this.queue.shift();
      if (next) next(); else this.running--;
    }
  }

  /** One entry of an upload; returns { ok, id, score } or { error }. */
  async addOne(s, game, e) {
    const cfg = SCORED[game];
    let row;
    if (cfg.checked) {
      if (typeof e.replay !== 'string' || !e.replay || e.replay.length > MAX_REPLAY) return { error: 'A score needs its replay' };
      const r = await this.check(game, e.replay);
      if (r.error) return { error: r.error };
      row = { score: r.score, version: r.version, filters: r.filters, detail: r.detail, uniq: r.uniq, checked: 1, replay: e.replay.trim() };
    } else {
      const score = int(e.score), version = int(e.version, 100000);
      if (score === null || version === null) return { error: 'Not a score' };
      const filters = {};
      for (const f of cfg.filters) { const v = word(e.filters?.[f]); if (v !== null) filters[f] = v; }
      const detail = {};
      for (const [k, v] of Object.entries(e.detail || {}).slice(0, 8)) if (/^\w{1,16}$/.test(k) && (typeof v === 'boolean' || int(v) !== null || word(v) !== null)) detail[k] = v;
      const replay = typeof e.replay === 'string' && e.replay.length <= MAX_REPLAY && e.replay ? e.replay : null;
      // the same game sent twice (two uploads of one device) is one entry; a run that grows (`run`) stays one entry too
      const run = word(e.run);
      const uniq = crypto.createHash('sha256').update(JSON.stringify(run !== null ? [s.account, 'run', run, version] : [s.account, score, version, filters, String(e.at || ''), replay])).digest('hex');
      row = { score, version, filters, detail, uniq, checked: 0, replay };
    }
    const old = this.db.get('SELECT id, account, score FROM scores WHERE game = ? AND uniq = ?', game, row.uniq);
    if (old) {
      if (old.account !== s.account) return { error: 'This game is already on the leaderboard' };
      if (!row.checked && row.score > old.score) {
        this.db.run('UPDATE scores SET score = ?, filters = ?, detail = ?, replay = ? WHERE id = ?', row.score, JSON.stringify(row.filters), JSON.stringify(row.detail), row.replay, old.id);
      }
      return { ok: true, id: old.id, score: row.score, known: true };
    }
    if (usedBy(this.db, s.account) + (row.replay?.length || 0) > ACCOUNT_QUOTA) return { error: 'Your storage on the server is full' };
    const at = int(e.at, Date.now() + 86400_000) || Date.now();
    const { lastInsertRowid } = this.db.run('INSERT INTO scores (game, account, score, version, filters, checked, replay, uniq, detail, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      game, s.account, row.score, row.version, JSON.stringify(row.filters), row.checked, row.replay, row.uniq, JSON.stringify(row.detail), at);
    return { ok: true, id: Number(lastInsertRowid), score: row.score, version: row.version, filters: row.filters };
  }

  async add(s, game, entries) {
    if (!SCORED[game]) fail(404, 'no_game', 'This game has no leaderboard');
    if (!Array.isArray(entries) || !entries.length || entries.length > MAX_BATCH) fail(400, 'bad_request', `1 to ${MAX_BATCH} scores at a time`);
    const results = [];
    for (const e of entries) results.push(await this.addOne(s, game, e && typeof e === 'object' ? e : {}));
    return { results };
  }

  /**
   * The list of a game. `q`: version (a number or "all"), f.<filter>, all=1 (every score instead of the best of each player),
   * score (which place would this score get). Also says which values there are to filter by.
   */
  list(game, q, session) {
    const cfg = SCORED[game];
    if (!cfg) fail(404, 'no_game', 'This game has no leaderboard');
    const where = ['game = ?'], args = [game];
    const version = q.get('version');
    if (/^\d{1,6}$/.test(version || '')) { where.push('version = ?'); args.push(Number(version)); }
    for (const f of cfg.filters) {
      const v = word(q.get('f.' + f));
      if (v !== null) { where.push(`json_extract(filters, '$.${f}') = ?`); args.push(v); }
    }
    const cond = where.join(' AND ');
    // one line per player: their best under these filters (the older one of two equal scores)
    const from = q.get('all') === '1' ? `(SELECT *, 1 AS rn FROM scores WHERE ${cond})`
      : `(SELECT *, ROW_NUMBER() OVER (PARTITION BY account ORDER BY score DESC, created) AS rn FROM scores WHERE ${cond})`;
    const rows = this.db.all(`SELECT x.id, x.account, a.name, x.score, x.version, x.filters, x.checked, x.detail, x.created, x.replay IS NOT NULL AS replay
      FROM ${from} x JOIN accounts a ON a.id = x.account WHERE x.rn = 1 ORDER BY x.score DESC, x.created LIMIT ${TOP}`, ...args);
    const out = {
      entries: rows.map((r) => ({ id: r.id, name: r.name, score: r.score, version: r.version, filters: JSON.parse(r.filters), detail: JSON.parse(r.detail), checked: !!r.checked, at: r.created, replay: !!r.replay, mine: r.account === session?.account })),
      versions: this.db.all('SELECT DISTINCT version FROM scores WHERE game = ? ORDER BY version DESC', game).map((r) => r.version),
      filters: {},
      checked: !!cfg.checked,
    };
    for (const f of cfg.filters) out.filters[f] = this.db.all(`SELECT DISTINCT json_extract(filters, '$.${f}') AS v FROM scores WHERE game = ? ORDER BY v`, game).map((r) => r.v).filter((v) => v !== null);
    const score = q.get('score');
    if (/^\d{1,9}$/.test(score || '')) out.place = 1 + this.db.get(`SELECT COUNT(*) AS n FROM ${from} x WHERE x.rn = 1 AND x.score > ?`, ...args, Number(score)).n;
    return out;
  }

  replay(game, id) {
    const r = this.db.get('SELECT replay, version FROM scores WHERE game = ? AND id = ?', game, Number(id));
    if (!r?.replay) fail(404, 'not_found', 'No replay for this score');
    return r;
  }

  wipe(s, game) { this.db.run('DELETE FROM scores WHERE account = ? AND game = ?', s.account, game); }
}
