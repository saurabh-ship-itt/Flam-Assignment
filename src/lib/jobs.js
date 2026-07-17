'use strict';

const { getDb, nowIso } = require('./db');
const { getDefaultMaxRetries } = require('./config');

const VALID_STATES = ['pending', 'processing', 'completed', 'failed', 'dead'];

class JobExistsError extends Error {}
class JobNotFoundError extends Error {}

function logEvent(db, jobId, event, detail) {
  db.prepare(
    `INSERT INTO job_events (job_id, event, detail, created_at) VALUES (?, ?, ?, ?)`
  ).run(jobId, event, detail ?? null, nowIso());
}

/**
 * Enqueue a new job. Fields not supplied fall back to sane defaults.
 */
function enqueueJob(input) {
  const db = getDb();
  const id = input.id;
  if (!id) throw new Error('Job "id" is required');
  if (!input.command) throw new Error('Job "command" is required');

  const existing = db.prepare(`SELECT id FROM jobs WHERE id = ?`).get(id);
  if (existing) throw new JobExistsError(`Job with id "${id}" already exists`);

  const ts = nowIso();
  const maxRetries = Number.isInteger(input.max_retries)
    ? input.max_retries
    : getDefaultMaxRetries();
  const runAt = input.run_at || ts;

  db.prepare(
    `INSERT INTO jobs (id, command, state, attempts, max_retries, created_at, updated_at, run_at)
     VALUES (?, ?, 'pending', 0, ?, ?, ?, ?)`
  ).run(id, input.command, maxRetries, ts, ts, runAt);

  logEvent(db, id, 'enqueued', input.command);

  return getJob(id);
}

function getJob(id) {
  const db = getDb();
  return db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id);
}

function listJobs({ state } = {}) {
  const db = getDb();
  if (state) {
    return db
      .prepare(`SELECT * FROM jobs WHERE state = ? ORDER BY created_at ASC`)
      .all(state);
  }
  return db.prepare(`SELECT * FROM jobs ORDER BY created_at ASC`).all();
}

function statusSummary() {
  const db = getDb();
  const rows = db
    .prepare(`SELECT state, COUNT(*) as count FROM jobs GROUP BY state`)
    .all();
  const summary = { pending: 0, processing: 0, completed: 0, failed: 0, dead: 0 };
  for (const r of rows) summary[r.state] = r.count;
  return summary;
}

/**
 * Atomically claim the next eligible job for a worker.
 *
 * This is the linchpin of the "no duplicate processing" requirement.
 * better-sqlite3 executes synchronously and SQLite serializes writers,
 * so wrapping the SELECT + UPDATE in a single IMMEDIATE transaction means
 * two workers racing for the same row can never both win: whichever
 * transaction commits first flips the row to 'processing' and locked_by
 * to its own worker id, and the second transaction's UPDATE simply
 * matches zero rows (because the WHERE clause re-checks state='pending').
 */
const _claimTxCache = new WeakMap();

function claimNextJob(workerId) {
  const db = getDb();

  let claim = _claimTxCache.get(db);
  if (!claim) {
    const txn = db.transaction((wId) => {
      const candidate = db
        .prepare(
          `SELECT id FROM jobs
           WHERE state = 'pending' AND run_at <= ?
           ORDER BY run_at ASC
           LIMIT 1`
        )
        .get(nowIso());

      if (!candidate) return null;

      const ts = nowIso();
      const result = db
        .prepare(
          `UPDATE jobs
           SET state = 'processing', locked_by = ?, locked_at = ?, updated_at = ?
           WHERE id = ? AND state = 'pending'`
        )
        .run(wId, ts, ts, candidate.id);

      if (result.changes === 0) return null; // lost the race to another worker
      return getJob(candidate.id);
    });
    // IMMEDIATE mode grabs the write lock up front, closing the
    // SELECT-then-UPDATE race window between concurrent worker processes.
    claim = txn.immediate;
    _claimTxCache.set(db, claim);
  }

  return claim(workerId);
}

function markCompleted(jobId, { exitCode, output }) {
  const db = getDb();
  const ts = nowIso();
  db.prepare(
    `UPDATE jobs
     SET state = 'completed', updated_at = ?, locked_by = NULL, locked_at = NULL,
         last_exit_code = ?, last_output = ?
     WHERE id = ?`
  ).run(ts, exitCode, truncate(output), jobId);
  logEvent(db, jobId, 'completed', `exit=${exitCode}`);
}

/**
 * Handle a failed execution: either schedule a retry with exponential
 * backoff, or move the job to the Dead Letter Queue if retries are exhausted.
 */
function markFailed(jobId, { exitCode, error, output, backoffBase }) {
  const db = getDb();
  const job = getJob(jobId);
  if (!job) throw new JobNotFoundError(jobId);

  const attempts = job.attempts + 1;
  const ts = nowIso();

  if (attempts >= job.max_retries) {
    db.prepare(
      `UPDATE jobs
       SET state = 'dead', attempts = ?, updated_at = ?, locked_by = NULL, locked_at = NULL,
           last_exit_code = ?, last_error = ?, last_output = ?
       WHERE id = ?`
    ).run(attempts, ts, exitCode, truncate(error), truncate(output), jobId);
    logEvent(db, jobId, 'dead', `attempts=${attempts} exhausted max_retries=${job.max_retries}`);
  } else {
    const delaySeconds = Math.pow(backoffBase, attempts);
    const nextRunAt = new Date(Date.now() + delaySeconds * 1000).toISOString();
    db.prepare(
      `UPDATE jobs
       SET state = 'pending', attempts = ?, updated_at = ?, run_at = ?,
           locked_by = NULL, locked_at = NULL,
           last_exit_code = ?, last_error = ?, last_output = ?
       WHERE id = ?`
    ).run(attempts, ts, nextRunAt, exitCode, truncate(error), truncate(output), jobId);
    logEvent(db, jobId, 'retry_scheduled', `attempts=${attempts} delay=${delaySeconds}s`);
  }
}

function truncate(s, max = 4000) {
  if (s == null) return null;
  const str = String(s);
  return str.length > max ? str.slice(0, max) + '...[truncated]' : str;
}

// --- Dead Letter Queue operations ---

function listDlq() {
  return listJobs({ state: 'dead' });
}

function retryDlqJob(jobId) {
  const db = getDb();
  const job = getJob(jobId);
  if (!job) throw new JobNotFoundError(jobId);
  if (job.state !== 'dead') {
    throw new Error(`Job "${jobId}" is not in the DLQ (state=${job.state})`);
  }
  const ts = nowIso();
  db.prepare(
    `UPDATE jobs
     SET state = 'pending', attempts = 0, updated_at = ?, run_at = ?,
         locked_by = NULL, locked_at = NULL
     WHERE id = ?`
  ).run(ts, ts, jobId);
  logEvent(db, jobId, 're_enqueued_from_dlq', null);
  return getJob(jobId);
}

/**
 * Reclaim jobs that are stuck in 'processing' because their owning worker
 * crashed without a graceful shutdown. Called on worker startup.
 */
function reclaimStaleJobs(staleAfterMs = 5 * 60 * 1000) {
  const db = getDb();
  const cutoff = new Date(Date.now() - staleAfterMs).toISOString();
  const ts = nowIso();
  const result = db
    .prepare(
      `UPDATE jobs
       SET state = 'pending', locked_by = NULL, locked_at = NULL, updated_at = ?
       WHERE state = 'processing' AND locked_at < ?`
    )
    .run(ts, cutoff);
  return result.changes;
}

module.exports = {
  enqueueJob,
  getJob,
  listJobs,
  statusSummary,
  claimNextJob,
  markCompleted,
  markFailed,
  listDlq,
  retryDlqJob,
  reclaimStaleJobs,
  JobExistsError,
  JobNotFoundError,
  VALID_STATES,
};
