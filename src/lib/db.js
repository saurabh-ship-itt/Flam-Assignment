'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.QUEUECTL_HOME || path.join(process.cwd(), '.queuectl');
const DB_PATH = path.join(DATA_DIR, 'queue.db');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

let _db = null;

function getDb() {
  if (_db) return _db;
  ensureDataDir();
  _db = new Database(DB_PATH);

  // WAL mode is essential here: it lets multiple worker processes read/write
  // concurrently without blocking each other, while still giving us atomic,
  // serialized writes -- this is what prevents duplicate job processing.
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');
  _db.pragma('busy_timeout = 5000');

  _db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id            TEXT PRIMARY KEY,
      command       TEXT NOT NULL,
      state         TEXT NOT NULL DEFAULT 'pending',
      attempts      INTEGER NOT NULL DEFAULT 0,
      max_retries   INTEGER NOT NULL DEFAULT 3,
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL,
      run_at        TEXT NOT NULL,          -- earliest time this job is eligible to run
      locked_by     TEXT,                   -- worker id that currently owns this job
      locked_at     TEXT,
      last_error    TEXT,
      last_exit_code INTEGER,
      last_output   TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_state_run_at ON jobs(state, run_at);

    CREATE TABLE IF NOT EXISTS config (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS job_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id      TEXT NOT NULL,
      event       TEXT NOT NULL,
      detail      TEXT,
      created_at  TEXT NOT NULL
    );
  `);

  // seed default config
  const defaults = {
    'max-retries': '3',
    'backoff-base': '2',
  };
  const insert = _db.prepare(
    `INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)`
  );
  const tx = _db.transaction((entries) => {
    for (const [k, v] of entries) insert.run(k, v);
  });
  tx(Object.entries(defaults));

  return _db;
}

function nowIso() {
  return new Date().toISOString();
}

module.exports = { getDb, nowIso, DATA_DIR, DB_PATH };
