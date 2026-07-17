# queuectl

A CLI-based background job queue system with worker processes, automatic
retries with exponential backoff, and a Dead Letter Queue (DLQ) for jobs
that permanently fail.

Built with **Node.js** and **SQLite** (`better-sqlite3`).

---

## 1. Setup Instructions

**Requirements:** Node.js 18+ (tested on Node 22).

```bash
git clone <your-repo-url>
cd queuectl
npm install
npm link          # makes the `queuectl` command available globally
```

`npm link` is optional — you can also always run it as `node bin/queuectl.js <command>`.

All data (SQLite DB, worker PID registry, worker logs) is stored in a
`.queuectl/` folder created in whatever directory you run the command from.
Set `QUEUECTL_HOME=/some/path` to override the location (also how the test
suite isolates itself from real data).

---

## 2. Usage Examples

### Enqueue a job

```bash
$ queuectl enqueue '{"id":"job1","command":"echo Hello World"}'
Job enqueued: job1
  command:     echo Hello World
  state:       pending
  max_retries: 3
```

Optional flags: `--max-retries <n>`, `--delay <seconds>` (schedule the job
to run N seconds from now), `--run-at <ISO timestamp>`.

```bash
$ queuectl enqueue '{"id":"job2","command":"sleep 2"}' --delay 30 --max-retries 5
```

### Start workers

```bash
$ queuectl worker start --count 3
Started 3 worker(s):
  pid=4821
  pid=4822
  pid=4823
```

Workers run as independent, detached OS processes so the CLI command
returns immediately. Their stdout/stderr is captured to
`.queuectl/logs/worker-<timestamp>-<n>.log`.

### Stop workers

```bash
$ queuectl worker stop
Stopping workers gracefully...
Stopped 3 worker(s).
```

Sends `SIGTERM`; each worker finishes its in-flight job before exiting.
If a worker doesn't exit within `--timeout <ms>` (default 30000), it is
force-killed with `SIGKILL`.

### Status

```bash
$ queuectl status
Job states:
  pending:    2
  processing: 1
  completed:  14
  failed:     0
  dead (DLQ): 1

Active workers: 3
  pid=4821  started=2026-07-17T08:49:55.924Z
  ...
```

### List jobs

```bash
$ queuectl list --state pending
ID                  STATE       ATTEMPTS  COMMAND                       UPDATED_AT
job5                pending     0/3       curl https://example.com     2026-07-17T08:50:00.000Z
```

### Dead Letter Queue

```bash
$ queuectl dlq list
job7  attempts=3/3  command="curl https://bad-host.invalid"
  last_error: Command exited with code 6
  updated_at: 2026-07-17T08:50:12.000Z

$ queuectl dlq retry job7
Job job7 re-enqueued and is now pending.
```

### Configuration

```bash
$ queuectl config set max-retries 5
$ queuectl config set backoff-base 3
$ queuectl config list
max-retries = 5
backoff-base = 3
```

`max-retries` is the default applied to newly enqueued jobs that don't
specify their own `max_retries`. `backoff-base` is used in the retry
delay formula (see below) and applies to all jobs.

---

## 3. Architecture Overview

### Storage

Everything is stored in a single SQLite database file
(`.queuectl/queue.db`), opened in **WAL (Write-Ahead Logging) mode**. WAL
lets multiple processes (the CLI and any number of worker processes) read
and write concurrently without blocking each other, while SQLite still
serializes actual writes — this is the foundation for safe multi-worker
access without a separate lock file or external service.

Tables:
- `jobs` — one row per job (id, command, state, attempts, max_retries,
  timestamps, `run_at` for scheduling/backoff, `locked_by`/`locked_at` for
  ownership, plus `last_exit_code`/`last_error`/`last_output` for
  debugging).
- `config` — key/value store for `max-retries` and `backoff-base`.
- `job_events` — an append-only audit trail (`enqueued`, `completed`,
  `retry_scheduled`, `dead`, `re_enqueued_from_dlq`) used for debugging and
  by the test suite to verify no job is ever processed twice.

### Job lifecycle

```
pending → processing → completed
                     ↘
                       failed (transient) → pending (after backoff delay)
                                          ↘
                                            dead (DLQ, after max_retries)
```

`failed` is a transient in-flight state during `markFailed()`; a job that
still has retries left is written straight back to `pending` with an
updated `run_at`, so `list --state failed` will rarely show anything — the
job is either currently `processing`, waiting in `pending` for its next
attempt, or has exhausted retries and moved to `dead`.

### Atomic job claiming (no duplicate processing)

This is the core correctness property. `claimNextJob()` runs a single
SQLite **IMMEDIATE transaction** that:
1. Selects the oldest eligible `pending` job (`run_at <= now`).
2. Updates it to `processing` with `WHERE id = ? AND state = 'pending'`.

If two workers race for the same job, SQLite serializes the two
transactions. Whichever commits first flips the row to `processing`; the
second transaction's `UPDATE` matches zero rows, so it returns `null` and
that worker simply polls again. This is verified directly by the test
suite (20 jobs, 3 concurrent workers, asserting each job's `completed`
event appears exactly once in `job_events`).

### Worker processes

`queuectl worker start --count N` spawns N detached, independent OS
processes (`src/worker-process.js`), each running its own poll loop
(`~500ms` interval, configurable via `QUEUECTL_POLL_MS`). Each worker:
1. On startup, reclaims any jobs left in `processing` by a worker that
   crashed without graceful shutdown (stale for more than 5 minutes),
   putting them back to `pending`.
2. Loops: claim a job → run it via `child_process.spawn` in a shell →
   record success/failure → repeat.
3. On `SIGTERM`/`SIGINT`, stops claiming new jobs but awaits the
   in-flight job before exiting (graceful shutdown).

PIDs are tracked in `.queuectl/workers.json` so `worker stop` / `worker
list` can find and signal them later, even from a different CLI
invocation.

### Retry & exponential backoff

On failure, `delay = backoff_base ^ attempts` seconds (attempts counted
*after* incrementing for the current failure), and the job's `run_at` is
pushed forward by that amount before it's set back to `pending`. Once
`attempts >= max_retries`, the job moves to `dead` instead.

### Job execution

Commands run via `/bin/sh -c "<command>"` (or `cmd.exe` on Windows), with
stdout/stderr captured into `last_output`. A non-zero exit code, or a
spawn error (e.g. command not found), is treated as failure and routed
into the retry/backoff logic — neither crashes the worker process.

---

## 4. Assumptions & Trade-offs

- **SQLite over flat JSON**: the spec allows either; SQLite was chosen
  specifically because it gives free, well-tested atomic transactions,
  which is the simplest reliable way to satisfy the "prevent duplicate
  processing" requirement across independent OS processes. A hand-rolled
  JSON + file-lock scheme would need to reimplement the same guarantees.
- **Workers are separate OS processes, not threads**: this matches "worker
  processes" in the spec literally, and means a crash in one worker (e.g.
  an unhandled exception while running a job) can't take down the others
  or the CLI.
- **Polling interval**: workers poll every 500ms rather than using
  SQLite's limited pub/sub capabilities. This is simple and reliable; the
  trade-off is up to ~500ms latency between a job becoming eligible and
  being picked up. Configurable via `QUEUECTL_POLL_MS`.
- **Stale job reclamation**: if a worker is killed with `SIGKILL` (not
  graceful), its in-flight job stays `processing` until another worker
  reclaims it after a 5-minute staleness threshold on startup. This avoids
  jobs being lost forever, at the cost of a fixed delay before reclaiming
  a genuinely abandoned job. There's currently no background sweep between
  worker restarts — reclamation happens on worker startup.
- **`max_retries` semantics**: `attempts` counts *failed* executions; a
  job with `max_retries: 3` gets up to 3 attempts total before moving to
  the DLQ (not 3 retries *after* an initial attempt). This was chosen to
  match the field name literally.
- **No priority queues**: jobs are claimed in `run_at` order (oldest
  eligible first). Priority queues were listed as a bonus and were left
  out in favor of hardening the core retry/DLQ/concurrency guarantees.
- **Shell execution**: commands run through a shell (`sh -c` / `cmd.exe`),
  so shell features (`&&`, pipes, env vars) work, but this also means the
  job queue trusts whatever commands it's given — no sandboxing is
  implemented, matching the assignment's own example commands (`sleep`,
  `echo`).

---

## 5. Testing Instructions

An automated integration test suite is included at `test/run.js` and runs
against a temporary, isolated `QUEUECTL_HOME` (never touches your real
`.queuectl/` data):

```bash
npm test
```

It exercises all 5 scenarios from the assignment spec:
1. Basic job completes successfully.
2. Failed job retries with backoff and moves to DLQ.
3. Multiple (3) workers process 20 jobs with no duplicate completions
   (checked directly against the `job_events` audit table).
4. Invalid/nonexistent commands fail gracefully (job → `dead`, CLI stays
   responsive).
5. Job data persists across separate CLI invocations (simulating a
   restart, since each `queuectl` command is already a fresh process
   reading from disk).

### Manual smoke test

```bash
queuectl worker start --count 3
queuectl enqueue '{"id":"job1","command":"echo Hello World"}'
queuectl enqueue '{"id":"job2","command":"exit 1","max_retries":2}'
sleep 3
queuectl status
queuectl dlq list
queuectl worker stop
```

---

## CLI Reference

| Command | Description |
|---|---|
| `queuectl enqueue '<json>' [--max-retries n] [--delay s] [--run-at iso]` | Add a job |
| `queuectl worker start --count n` | Start N worker processes |
| `queuectl worker stop [--timeout ms]` | Gracefully stop all workers |
| `queuectl worker list` | List running workers |
| `queuectl status` | Job state summary + active workers |
| `queuectl list [--state s]` | List jobs, optionally filtered |
| `queuectl dlq list` | List DLQ jobs |
| `queuectl dlq retry <id>` | Re-enqueue a DLQ job |
| `queuectl config set/get/list` | Manage `max-retries`, `backoff-base` |
