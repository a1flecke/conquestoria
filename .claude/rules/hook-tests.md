---
paths:
  - "tests/hooks/**"
  - "scripts/host-verification-lease.sh"
  - ".github/workflows/deploy.yml"
---

# Hook Test Rules

Why: `docs/rules-rationale/hooks-and-tooling.md` → "Hook test cost: budgets, shards and the record audit".

## Every hook test has a time budget
- `tests/hooks/time-budgets.txt` gives every `tests/hooks/*.test.sh` its expected seconds in the `hooks` CI job, read
  from a job log (`run.sh` prints `PASS <test> (<seconds>s, budget <n>s)`). A new test adds its line.
- The job is a matrix of shards split by those budgets (`tests/hooks/lib/hook-test-shards.sh`). Each shard's budgets
  plus `job-overhead` fit in 80% of the job's `timeout-minutes`, and on CI `run.sh` fails a test that runs past twice
  its budget plus 10 s (`hook-test-budgets.test.sh`).
- A test that does not fit is a finding: find what it waits on before raising its budget. When the work is real, add a
  shard (`shard: [1, ..., n]` with `HOOK_TEST_SHARD: ${{ matrix.shard }}/n`); raise the timeout only with the reason in
  the PR.

## A hook test never waits on a timer it does not mean to
- Seed a lease record only with fields its writers produce (`HVL_RECORD_FIELDS`): a judge sends a record it cannot read
  to its grace period, and the test still passes, seconds later. Under every hook test `hvl_audit_record` reports such
  a record and `run.sh` fails the test (`lease-record-schema.test.sh`). A test that seeds a foreign record on purpose
  unsets `HVL_RECORD_AUDIT_FILE` for that call.
- A process a test will signal waits on a background child (`hvl_run_registering_job ...; wait "$HVL_JOB_PID"`), never
  a foreground `sleep`: a shell runs its trap only after the foreground child exits, so `kill; wait` sits out the sleep.
- A test that drives a lease waiter through many polls sets `HOST_VERIFICATION_LEASE_POLL_SECONDS` low (default 1 s).
- A test checks invariants on wall time it controls, never on CPU work that stretches with host load: the scheduler
  benchmark test uses `--work sleep`. Independent scenarios in one test may run side by side (#2110).
- A test never proves a behaviour by how long it took on the real clock. Hold the resource until a release file, read
  a clock the test controls (a `date` shim on `FAKE_CLOCK_FILE`), or check what the slow path leaves behind.
  `no-wall-clock-durations.test.sh` fails `SECONDS` and any `$(( ))` subtracting two real-clock readings; a deliberate
  measurement says so on the line (`# wall-clock-ok: <reason>`).

## A hook test never reads the live worktree's `git status`
- Hook tests run in parallel shards, and one may be adding a file to this worktree. A test that compares two readings of
  its `git status` then fails for nothing it did, on any branch. Copy the scripts into a repository of the test's own
  (`verify-pr.test.sh`); to prove a test left this checkout alone, compare its `HEAD` and index
  (`block-commit-on-main.test.sh`).
- `run.sh` puts an auditing git (`lib/live-tree-bin/git`) first on `PATH` and fails the reader on every run, not only
  when two tests overlap (`hook-test-live-tree.test.sh`).
- `verify-local-status.sh` and `read-durable-test-result.sh` read it only once the worktree has a finished durable
  result. Run them from a copy (`lib/scripts-copy.sh`); the same test names a hook test that runs them from `$ROOT`.

## A hook test stops every process it starts (#2085)
- `run.sh` holds a marker open on a descriptor each test's processes inherit (`lib/leftover-processes.sh`). One still
  running 5 s after the test fails it, and `run.sh` stops exactly those pids (`hook-test-leftover-processes.test.sh`).
- A helper that waits for a release file also stops when its temp directory is gone: an EXIT trap that creates the file
  and deletes the directory in one breath strands it forever, and `wait` never waits for a grandchild.
