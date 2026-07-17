'use strict';

const { getDb } = require('./db');

function getConfig(key) {
  const db = getDb();
  const row = db.prepare(`SELECT value FROM config WHERE key = ?`).get(key);
  return row ? row.value : undefined;
}

function setConfig(key, value) {
  const db = getDb();
  db.prepare(
    `INSERT INTO config (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, String(value));
}

function getAllConfig() {
  const db = getDb();
  const rows = db.prepare(`SELECT key, value FROM config`).all();
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

function getDefaultMaxRetries() {
  return parseInt(getConfig('max-retries') ?? '3', 10);
}

function getBackoffBase() {
  return parseFloat(getConfig('backoff-base') ?? '2');
}

module.exports = { getConfig, setConfig, getAllConfig, getDefaultMaxRetries, getBackoffBase };
