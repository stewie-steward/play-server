// Savegames on the server: named slots per game and account. Each write names the revision it builds on, so that two
// devices cannot silently overwrite each other, and an older version of a game never overwrites a newer save.
import { fail } from './http.js';
import { ACCOUNT_QUOTA, usedBy } from './scores.js';

export const MAX_SAVE = 1024 * 1024;
const MAX_SLOTS = 40;
const GAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
const SLOT = /^[\w.-]{1,60}$/;

export class Saves {
  constructor(db) { this.db = db; }

  check(game, slot) {
    if (!GAME.test(game) || (slot !== undefined && !SLOT.test(slot))) fail(400, 'bad_request', 'bad name');
  }

  meta(r) { return { rev: r.rev, version: r.version, updated: r.updated, device: r.device, deleted: r.data === null || r.data === undefined }; }

  index(s, game) {
    this.check(game);
    const slots = {};
    for (const r of this.db.all('SELECT slot, rev, version, updated, device, CASE WHEN data IS NULL THEN NULL ELSE 1 END AS data FROM saves WHERE account = ? AND game = ?', s.account, game)) slots[r.slot] = this.meta(r);
    return { slots };
  }

  read(s, game, slot) {
    this.check(game, slot);
    const r = this.db.get('SELECT * FROM saves WHERE account = ? AND game = ? AND slot = ?', s.account, game, slot);
    if (!r) fail(404, 'not_found', 'No such save');
    return { ...this.meta(r), data: r.data };
  }

  /** `data` null deletes (kept as an empty revision, so that other devices learn about it). */
  write(s, game, slot, { data, base, version, device, at }) {
    this.check(game, slot);
    if (data !== null && typeof data !== 'string') fail(400, 'bad_request', 'data must be text');
    const size = data === null ? 0 : Buffer.byteLength(data);
    if (size > MAX_SAVE) fail(413, 'too_large', 'This save is too large');
    const v = Number.isSafeInteger(version) && version >= 0 ? version : 0;
    return this.db.tx(() => {
      const old = this.db.get('SELECT * FROM saves WHERE account = ? AND game = ? AND slot = ?', s.account, game, slot);
      if (old && old.data !== null && v < old.version) fail(409, 'newer_version', 'The save on the server is from a newer version of the game', this.meta(old));
      if ((old?.rev || 0) !== (Number(base) || 0)) fail(409, 'conflict', 'The save was changed on another device', old ? this.meta(old) : { rev: 0 });
      if (!old && this.db.get('SELECT COUNT(*) AS n FROM saves WHERE account = ? AND game = ?', s.account, game).n >= MAX_SLOTS) fail(400, 'too_many', 'Too many saves');
      if (size > (old?.size || 0) && usedBy(this.db, s.account) - (old?.size || 0) + size > ACCOUNT_QUOTA) fail(413, 'full', 'Your storage on the server is full');
      // `at`: when the game made this save (it may go up much later)
      const rev = (old?.rev || 0) + 1, now = Number.isSafeInteger(at) && at > 0 && at < Date.now() ? at : Date.now();
      this.db.run(`INSERT INTO saves (account, game, slot, rev, version, data, size, device, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account, game, slot) DO UPDATE SET rev = excluded.rev, version = excluded.version, data = excluded.data, size = excluded.size, device = excluded.device, updated = excluded.updated`,
        s.account, game, slot, rev, v, data, size, String(device || '').slice(0, 40), now);
      return { rev, updated: now };
    });
  }

  /** Every slot of a game is emptied. */
  wipe(s, game) {
    this.check(game);
    this.db.run('UPDATE saves SET data = NULL, size = 0, rev = rev + 1, updated = ? WHERE account = ? AND game = ? AND data IS NOT NULL', Date.now(), s.account, game);
  }
}
