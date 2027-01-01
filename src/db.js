// Accounts, leaderboard and savegames: DATA_DIR/play.db, with a copy per day in DATA_DIR/backup.
import fs from 'node:fs';
import path from 'node:path';
import { log } from './util.js';

const KEEP_BACKUPS = 7;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, recovery TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL, label TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  passkey TEXT, label TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS scores (id INTEGER PRIMARY KEY, game TEXT NOT NULL, account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  score INTEGER NOT NULL, version INTEGER NOT NULL, filters TEXT NOT NULL, checked INTEGER NOT NULL, replay TEXT, uniq TEXT NOT NULL,
  detail TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE (game, uniq));
CREATE INDEX IF NOT EXISTS scores_top ON scores (game, score DESC);
CREATE TABLE IF NOT EXISTS saves (account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, game TEXT NOT NULL, slot TEXT NOT NULL,
  rev INTEGER NOT NULL, version INTEGER NOT NULL, data TEXT, size INTEGER NOT NULL, device TEXT NOT NULL, updated INTEGER NOT NULL,
  PRIMARY KEY (account, game, slot));
`;

export async function openDb(dataDir) {
  const { DatabaseSync, backup } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'play.db'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;' + SCHEMA);
  const dir = path.join(dataDir, 'backup');
  const copy = async () => {
    const file = path.join(dir, `play-${new Date().toISOString().slice(0, 10)}.db`);
    if (fs.existsSync(file)) return;
    fs.mkdirSync(dir, { recursive: true });
    await backup(db, file + '.tmp');
    fs.renameSync(file + '.tmp', file);
    for (const f of fs.readdirSync(dir).filter((x) => /^play-[\d-]+\.db$/.test(x)).sort().slice(0, -KEEP_BACKUPS)) fs.rmSync(path.join(dir, f));
    log(`database copied to ${file}`);
  };
  const run = () => copy().catch((e) => log('backup failed:', e.message));
  await run();
  const timer = setInterval(run, 3600_000);
  timer.unref();

  const cache = new Map();
  const q = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
  return {
    get: (sql, ...a) => q(sql).get(...a),
    all: (sql, ...a) => q(sql).all(...a),
    run: (sql, ...a) => q(sql).run(...a),
    tx(fn) { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } },
    close() { clearInterval(timer); try { db.close(); } catch {} },
  };
}
