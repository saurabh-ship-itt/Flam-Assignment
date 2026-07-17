'use strict';

// This file is spawned as an independent OS process (via child_process.fork)
// by `queuectl worker start`. Each worker polls the shared SQLite DB for
// pending jobs, executes them, and reports results back. Because claiming
// happens through an atomic SQLite transaction (see lib/jobs.js), any number
// of these processes can run in parallel against the same DB without two
// workers ever picking up the same job.

const os = require('os');
const jobs = require('./lib/jobs');
const { getBackoffBase } = require('./lib/config');
const { runCommand } = require('./lib/executor');

const workerId = `${os.hostname()}-${process.pid}`;
const POLL_INTERVAL_MS = parseInt(process.env.QUEUECTL_POLL_MS || '500', 10);

let shuttingDown = false;
let currentJobPromise = null;

function log(msg) {
  // stdout/stderr are redirected to a per-worker log file by the manager
  // (see lib/worker-manager.js), so plain console.log is sufficient.
  console.log(`[worker ${workerId}] ${new Date().toISOString()} ${msg}`);
}

async function pollLoop() {
  // On startup, reclaim jobs abandoned by a previous worker that crashed
  // without a graceful shutdown (e.g. kill -9), so they aren't stuck forever.
  const reclaimed = jobs.reclaimStaleJobs();
  if (reclaimed > 0) log(`reclaimed ${reclaimed} stale job(s) from a crashed worker`);

  log('started, polling for jobs');

  while (!shuttingDown) {
    const job = jobs.claimNextJob(workerId);

    if (!job) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    log(`claimed job ${job.id} (attempt ${job.attempts + 1}/${job.max_retries}): ${job.command}`);
    currentJobPromise = executeJob(job);
    await currentJobPromise;
    currentJobPromise = null;
  }

  log('stopped');
  process.exit(0);
}

async function executeJob(job) {
  const result = await runCommand(job.command);

  if (result.success) {
    jobs.markCompleted(job.id, { exitCode: result.exitCode, output: result.output });
    log(`job ${job.id} completed successfully`);
  } else {
    const backoffBase = getBackoffBase();
    jobs.markFailed(job.id, {
      exitCode: result.exitCode,
      error: result.error,
      output: result.output,
      backoffBase,
    });
    const updated = jobs.getJob(job.id);
    if (updated.state === 'dead') {
      log(`job ${job.id} moved to DLQ after ${updated.attempts} attempts: ${result.error}`);
    } else {
      log(`job ${job.id} failed (attempt ${updated.attempts}/${updated.max_retries}), will retry at ${updated.run_at}: ${result.error}`);
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Graceful shutdown: stop claiming new jobs, but let the in-flight job
// finish before exiting, per the "finish current job before exit" requirement.
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${signal}, finishing current job before exit...`);
  if (currentJobPromise) {
    await currentJobPromise;
  }
  log('graceful shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('message', (msg) => {
  if (msg === 'shutdown') gracefulShutdown('shutdown message');
});

pollLoop().catch((err) => {
  log(`fatal error: ${err.stack || err.message}`);
  process.exit(1);
});
