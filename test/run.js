'use strict';

/**
 * Minimal integration test suite for queuectl.
 * Runs the actual CLI (via `node bin/queuectl.js ...`) against a throwaway
 * QUEUECTL_HOME directory so it never touches real project data, and checks
 * the 5 scenarios called out in the assignment spec.
 *
 * Run with: npm test
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'bin', 'queuectl.js');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'queuectl-test-'));

let passed = 0;
let failed = 0;

function run(args) {
  return execFileSync('node', [CLI, ...args], {
    env: { ...process.env, QUEUECTL_HOME: TEST_HOME },
    encoding: 'utf8',
  });
}

function readDb() {
  const Database = require('better-sqlite3');
  return new Database(path.join(TEST_HOME, 'queue.db'), { readonly: true });
}

function getJobState(id) {
  const db = readDb();
  const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
  db.close();
  return row;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, msg) {
  if (cond) {
    console.log(`  PASS: ${msg}`);
    passed++;
  } else {
    console.log(`  FAIL: ${msg}`);
    failed++;
  }
}

async function waitFor(fn, { timeoutMs = 10000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(intervalMs);
  }
  return false;
}

async function main() {
  console.log(`Using isolated test home: ${TEST_HOME}\n`);

  run(['config', 'set', 'backoff-base', '1.2']);
  run(['worker', 'start', '--count', '3']);

  try {
    // --- Scenario 1: basic job completes successfully ---
    console.log('Scenario 1: basic job completes successfully');
    run(['enqueue', JSON.stringify({ id: 'test-basic', command: "echo 'Hello World'" })]);
    let ok = await waitFor(() => getJobState('test-basic')?.state === 'completed');
    assert(ok, 'job reaches completed state');

    // --- Scenario 2: failed job retries with backoff and moves to DLQ ---
    console.log('\nScenario 2: failed job retries with backoff, moves to DLQ');
    run(['enqueue', JSON.stringify({ id: 'test-fail', command: 'exit 1', max_retries: 2 })]);
    ok = await waitFor(() => getJobState('test-fail')?.state === 'dead');
    const failJob = getJobState('test-fail');
    assert(ok, 'job reaches dead state after exhausting retries');
    assert(failJob.attempts === 2, `attempts equals max_retries (got ${failJob.attempts})`);

    // --- Scenario 3: multiple workers process jobs without overlap ---
    console.log('\nScenario 3: multiple workers process jobs without overlap');
    const n = 20;
    for (let i = 0; i < n; i++) {
      run(['enqueue', JSON.stringify({ id: `test-parallel-${i}`, command: `sleep 0.1 && echo ${i}` })]);
    }
    ok = await waitFor(() => {
      const db = readDb();
      const row = db
        .prepare(`SELECT COUNT(*) c FROM jobs WHERE id LIKE 'test-parallel-%' AND state = 'completed'`)
        .get();
      db.close();
      return row.c === n;
    }, { timeoutMs: 15000 });
    assert(ok, `all ${n} parallel jobs complete`);

    const db = readDb();
    const dupCheck = db
      .prepare(
        `SELECT job_id, COUNT(*) c FROM job_events WHERE event = 'completed' AND job_id LIKE 'test-parallel-%' GROUP BY job_id HAVING c > 1`
      )
      .all();
    db.close();
    assert(dupCheck.length === 0, 'no job was completed more than once (no duplicate processing)');

    // --- Scenario 4: invalid commands fail gracefully ---
    console.log('\nScenario 4: invalid commands fail gracefully');
    run(['enqueue', JSON.stringify({ id: 'test-invalid', command: 'this_binary_does_not_exist_anywhere', max_retries: 1 })]);
    ok = await waitFor(() => getJobState('test-invalid')?.state === 'dead');
    assert(ok, 'invalid command job moves to dead state without crashing workers');

    // check workers are still alive / CLI still responsive
    const statusOut = run(['status']);
    assert(statusOut.includes('Active workers'), 'CLI still responsive after invalid command');
  } finally {
    run(['worker', 'stop']);
  }

  // --- Scenario 5: job data survives restart ---
  console.log('\nScenario 5: job data survives restart');
  const beforeList = run(['list']);
  // "Restart" = simply invoke the CLI again as a brand new process against
  // the same QUEUECTL_HOME; there is no in-memory state to lose.
  const afterList = run(['list']);
  assert(beforeList === afterList, 'job list is identical across separate CLI invocations (persisted to disk)');
  assert(getJobState('test-basic') !== undefined, 'previously completed job still present after "restart"');

  console.log(`\n${passed} passed, ${failed} failed`);
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Test run crashed:', err);
  process.exit(1);
});
