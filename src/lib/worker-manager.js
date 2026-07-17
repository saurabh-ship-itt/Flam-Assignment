'use strict';

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { DATA_DIR } = require('./db');

const PID_FILE = path.join(DATA_DIR, 'workers.json');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const WORKER_ENTRY = path.join(__dirname, '..', 'worker-process.js');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readWorkerRegistry() {
  ensureDataDir();
  if (!fs.existsSync(PID_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeWorkerRegistry(entries) {
  ensureDataDir();
  fs.writeFileSync(PID_FILE, JSON.stringify(entries, null, 2));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Start `count` worker processes, detached so they keep running after the
 * launching CLI invocation exits. PIDs are recorded so `worker stop` can
 * find and gracefully signal them later, and so restarts don't lose track
 * of already-running workers.
 */
function startWorkers(count) {
  const existing = readWorkerRegistry().filter((w) => isPidAlive(w.pid));
  const started = [];

  ensureDataDir();
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

  for (let i = 0; i < count; i++) {
    const logPath = path.join(LOG_DIR, `worker-${Date.now()}-${i}.log`);
    const out = fs.openSync(logPath, 'a');

    // spawn (not fork) so no IPC channel is created -- an IPC pipe would
    // keep the *launching* CLI process's event loop alive even after
    // child.unref(), so `worker start` would never return. Plain detached +
    // file stdio lets the CLI exit immediately while the worker keeps
    // running independently in the background.
    const child = spawn(process.execPath, [WORKER_ENTRY], {
      detached: true,
      stdio: ['ignore', out, out],
    });
    child.unref();
    started.push({ pid: child.pid, startedAt: new Date().toISOString(), logFile: logPath });
  }

  writeWorkerRegistry([...existing, ...started]);
  return started;
}

/**
 * Gracefully stop all tracked, currently-alive workers by sending SIGTERM.
 * Each worker finishes its in-flight job before exiting (see worker-process.js).
 */
function stopWorkers({ timeoutMs = 30000 } = {}) {
  const registry = readWorkerRegistry();
  const alive = registry.filter((w) => isPidAlive(w.pid));

  if (alive.length === 0) {
    writeWorkerRegistry([]);
    return { stopped: [], alreadyStopped: registry.length };
  }

  for (const w of alive) {
    try {
      process.kill(w.pid, 'SIGTERM');
    } catch {
      /* process may have exited between the liveness check and now */
    }
  }

  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const check = setInterval(() => {
      const stillAlive = alive.filter((w) => isPidAlive(w.pid));
      if (stillAlive.length === 0 || Date.now() > deadline) {
        clearInterval(check);
        // Force-kill anything that didn't exit in time
        for (const w of stillAlive) {
          try {
            process.kill(w.pid, 'SIGKILL');
          } catch {
            /* already gone */
          }
        }
        writeWorkerRegistry([]);
        resolve({
          stopped: alive.map((w) => w.pid),
          forceKilled: stillAlive.map((w) => w.pid),
        });
      }
    }, 300);
  });
}

function listWorkers() {
  const registry = readWorkerRegistry();
  const alive = registry.filter((w) => isPidAlive(w.pid));
  if (alive.length !== registry.length) writeWorkerRegistry(alive);
  return alive;
}

module.exports = { startWorkers, stopWorkers, listWorkers };
