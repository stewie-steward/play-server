// Running rooms and matches, kept in DATA_DIR/state.db so that they survive a restart of the server.
// The players' input log grows by rows, everything else is one snapshot that is rewritten.
import path from 'node:path';
import { log } from './util.js';

export class StateStore {
  /** Returns null when the file cannot be used: the server then runs as before, without keeping anything. */
  static async open(dataDir) {
    try {
      const { DatabaseSync } = await import('node:sqlite');
      return new StateStore(new DatabaseSync(path.join(dataDir, 'state.db')));
    } catch (e) { log('state: not kept over restarts:', e.message); return null; }
  }

  constructor(db) {
    this.db = db;
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;' +
      'CREATE TABLE IF NOT EXISTS snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS turns (mid TEXT NOT NULL, n INTEGER NOT NULL, i TEXT NOT NULL, PRIMARY KEY (mid, n));');
    this.put = db.prepare('INSERT INTO snapshot (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data');
    this.add = db.prepare('INSERT OR REPLACE INTO turns (mid, n, i) VALUES (?, ?, ?)');
    this.last = '';
  }

  /** `turns`: [[matchId, turn, inputs]] since the last call. `live`: ids of the matches that still exist. */
  save(snapshot, turns, live) {
    const data = JSON.stringify(snapshot);
    if (data === this.last && !turns.length) return;
    this.db.exec('BEGIN');
    try {
      for (const [mid, n, i] of turns) this.add.run(mid, n, JSON.stringify(i));
      this.put.run(data);
      this.db.prepare('DELETE FROM turns WHERE mid NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(live));
      this.db.exec('COMMIT');
      this.last = data;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  /** The stored snapshot with the input logs filled in, or null. */
  load() {
    const row = this.db.prepare('SELECT data FROM snapshot WHERE id = 1').get();
    if (!row) return null;
    const snap = JSON.parse(row.data);
    const q = this.db.prepare('SELECT n, i FROM turns WHERE mid = ? AND n < ?');
    for (const m of snap.matches || []) {
      m.log = {};
      for (const t of q.all(m.id, m.turn)) m.log[t.n] = JSON.parse(t.i);
    }
    return snap;
  }

  close() { try { this.db.close(); } catch {} }
}
