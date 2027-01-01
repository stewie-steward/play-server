import fs from 'node:fs';
import path from 'node:path';

export const MODES = ['versus', 'coop', 'teams'];

/**
 * games.json: { "games": [ { id, name, repo, ref, enabled, players:{min,max}, mode, teams, dir?, description? } ] }
 *  - repo:    "owner/name" on GitHub (public), fetched as tarball at `ref` (default "main")
 *  - dir:     serve a local directory instead of fetching (relative to the server's app dir, or absolute)
 *  - mode:    versus = every player is their own team, coop = everybody on one team,
 *             teams  = players pick teams in the game session (needs players.max >= 3 to make sense)
 *  - multiplayer: true/false. Left out = automatic: a game whose index.html loads mp.v1.js can be played in a game session,
 *             any other game stays single player (it would start a separate game for every player)
 *  - teams:   (informational, derived from mode === 'teams') hub shows a team picker
 *  - options: what the session leader chooses, picks: what every player chooses for themselves. Both are lists of
 *             { id, label, values: [[value, label], ...], def }; the game gets them as match.state options / players[].pick
 *  - bots:    true = the leader may fill seats with computer players (the game's own sim plays them)
 *  - turnMs:  50 or 100 (default): length of a turn. 50 for action games
 *  - startWait: seconds a match waits for slow pages after the first player is there (default 15)
 */
function choices(list, where) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > 8) throw new Error(`games.json: ${where} must be a list of at most 8 entries`);
  return list.map((o) => {
    const values = o && Array.isArray(o.values) ? o.values.map((v) => (Array.isArray(v) ? [String(v[0]), String(v[1] ?? v[0]).slice(0, 40)] : [String(v), String(v)])) : [];
    if (!/^[\w-]{1,24}$/.test((o && o.id) || '') || values.length < 2 || values.length > 24) throw new Error(`games.json: ${where}: an entry needs an id and 2 to 24 values`);
    if (values.some((v) => !/^[\w.-]{1,24}$/.test(v[0]))) throw new Error(`games.json: ${where}: ${o.id}: values are short words (a-z, 0-9, . _ -)`);
    const def = o.def != null && values.some((v) => v[0] === String(o.def)) ? String(o.def) : values[0][0];
    return { id: o.id, label: String(o.label || o.id).slice(0, 40), values, def };
  });
}
/** The chosen values of a list from choices(): every id is there, anything unknown becomes the default. */
export function chosen(list, from) {
  const out = {};
  for (const o of list || []) { const v = from && Object.hasOwn(from, o.id) ? String(from[o.id]) : ''; out[o.id] = o.values.some((x) => x[0] === v) ? v : o.def; }
  return out;
}

export function validateGames(raw) {
  const list = Array.isArray(raw) ? raw : raw && raw.games;
  if (!Array.isArray(list)) throw new Error('games.json: expected {"games":[...]}');
  const seen = new Set();
  const out = [];
  for (const g of list) {
    if (!g || typeof g !== 'object') throw new Error('games.json: entry is not an object');
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(g.id || '')) throw new Error(`games.json: bad id ${JSON.stringify(g.id)} (a-z, 0-9, -)`);
    if (['api', 'health', 'ws', 'vendor', 'admin', 'library', 'account', 'link', 'leaderboard', 'spike', 'data'].includes(g.id)) throw new Error(`games.json: id "${g.id}" is reserved`);
    if (seen.has(g.id)) throw new Error(`games.json: duplicate id ${g.id}`);
    seen.add(g.id);
    const mode = g.mode || 'versus';
    if (!MODES.includes(mode)) throw new Error(`games.json: ${g.id}: mode must be one of ${MODES.join(', ')}`);
    const min = Math.max(1, (g.players && g.players.min) | 0 || 2);
    const max = Math.max(min, (g.players && g.players.max) | 0 || min);
    if (max > 16) throw new Error(`games.json: ${g.id}: players.max > 16`);
    if (!g.dir && !/^[\w.-]+\/[\w.-]+$/.test(g.repo || '')) throw new Error(`games.json: ${g.id}: repo must be "owner/name" (or set dir)`);
    if (g.turnMs != null && ![50, 100].includes(g.turnMs)) throw new Error(`games.json: ${g.id}: turnMs must be 50 or 100`);
    if (g.ref != null && !/^[\w./-]{1,80}$/.test(g.ref)) throw new Error(`games.json: ${g.id}: bad ref`);
    out.push({
      id: g.id,
      name: String(g.name || g.id).slice(0, 40),
      description: String(g.description || '').slice(0, 200),
      repo: g.repo || null,
      ref: g.ref || 'main',
      dir: g.dir || null,
      enabled: g.enabled !== false,
      multiplayer: typeof g.multiplayer === 'boolean' ? g.multiplayer : null,
      players: { min, max },
      mode,
      teams: mode === 'teams',
      options: choices(g.options, `${g.id}: options`),
      picks: choices(g.picks, `${g.id}: picks`),
      bots: g.bots === true,
      turnMs: g.turnMs || 100,
      startWait: Math.min(180, Math.max(5, Number(g.startWait) || 15)),
    });
  }
  return out;
}

export function loadGames(file, fallback) {
  for (const f of [file, fallback]) {
    if (!f || !fs.existsSync(f)) continue;
    return { file: f, games: validateGames(JSON.parse(fs.readFileSync(f, 'utf8'))) };
  }
  throw new Error('no games.json found');
}

/**
 * Where the game library comes from (its pages are the Games and Visuals tabs of the hub):
 * `owner/name[@ref]` on GitHub, a local folder (starts with . or /), or `off`.
 */
export function librarySource(v) {
  const s = String(v || 'stewie-steward/game-library').trim();
  if (s === 'off') return null;
  if (s.startsWith('.') || s.startsWith('/')) return { id: 'library', enabled: true, dir: s };
  const m = /^([\w.-]+\/[\w.-]+)(?:@([\w./-]{1,80}))?$/.exec(s);
  if (!m) throw new Error('GAME_LIBRARY: owner/name[@ref], a folder, or off');
  return { id: 'library', enabled: true, repo: m[1], ref: m[2] || 'main', dir: null };
}

export const resolveDir = (appDir, d) => path.resolve(appDir, d);   // normalised: the file server compares paths as text
