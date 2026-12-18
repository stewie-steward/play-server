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
 */
export function validateGames(raw) {
  const list = Array.isArray(raw) ? raw : raw && raw.games;
  if (!Array.isArray(list)) throw new Error('games.json: expected {"games":[...]}');
  const seen = new Set();
  const out = [];
  for (const g of list) {
    if (!g || typeof g !== 'object') throw new Error('games.json: entry is not an object');
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(g.id || '')) throw new Error(`games.json: bad id ${JSON.stringify(g.id)} (a-z, 0-9, -)`);
    if (['api', 'health', 'ws', 'vendor', 'admin'].includes(g.id)) throw new Error(`games.json: id "${g.id}" is reserved`);
    if (seen.has(g.id)) throw new Error(`games.json: duplicate id ${g.id}`);
    seen.add(g.id);
    const mode = g.mode || 'versus';
    if (!MODES.includes(mode)) throw new Error(`games.json: ${g.id}: mode must be one of ${MODES.join(', ')}`);
    const min = Math.max(1, (g.players && g.players.min) | 0 || 2);
    const max = Math.max(min, (g.players && g.players.max) | 0 || min);
    if (max > 16) throw new Error(`games.json: ${g.id}: players.max > 16`);
    if (!g.dir && !/^[\w.-]+\/[\w.-]+$/.test(g.repo || '')) throw new Error(`games.json: ${g.id}: repo must be "owner/name" (or set dir)`);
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

export const resolveDir = (appDir, d) => (path.isAbsolute(d) ? d : path.join(appDir, d));
