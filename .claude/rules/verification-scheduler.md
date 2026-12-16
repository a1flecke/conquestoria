---
paths:
  - "scripts/host-verification-lease.sh"
  - "scripts/run-under-host-lease.sh"
  - "scripts/run-durable-test-suite.sh"
  - "scripts/read-durable-test-result.sh"
  - "scripts/verify-before-push.sh"
  - "scripts/verify-pr.sh"
  - "scripts/run-test-suite.sh"
  - "scripts/run-with-timeout.mjs"
  - "scripts/read-verification-proof.sh"
  - "scripts/launch-local-verification.sh"
  - "scripts/stop-local-verification.sh"
  - "scripts/verify-local-status.sh"
  - "scripts/benchmark-verification-scheduler.mjs"
  - ".claude/hooks/require-green-before-push.sh"
  - ".claude/hooks/block-pattern-kill.sh"
  - "tests/hooks/host-verification-lease*.test.sh"
  - "tests/hooks/run-durable-test-suite*.test.sh"
  - "tests/hooks/run-test-suite*.test.sh"
  - "tests/hooks/run-with-timeout.test.sh"
  - "tests/hooks/verify-*.test.sh"
  - "tests/hooks/verification-proof.test.sh"
  - "tests/hooks/launch-local-verification.test.sh"
  - "tests/hooks/stop-local-verification.test.sh"
  - "tests/hooks/block-pattern-kill.test.sh"
  - "tests/hooks/benchmark-verification-scheduler.test.sh"
---

# Verification Scheduler Rules

## Shared local admission (#2085)

The lease lanes below still coordinate publication and durable work. After acquiring any required lease, local
execution also uses `scripts/verification-supervisor.py` (Python 3, standard library). The per-user SQLite
queue serializes admission across clones, worktrees and agents. `scripts/verification_budget.py` owns the
reservations. Six CPU units and 12 GiB are estimates, with two CPU units reserved for interactive work.
Only one build, one browser job and one heavy suite can run in their respective classes. A busy host admits
only interactive work at reduced capacity. Critical pressure pauses new work. Exit 75 means no admission
within three minutes. Check `./scripts/dev.sh verify-status` before retrying.

The client and independent owner share a private snapshot of observed descendants. Recheck PID start identity
immediately before each signal. The owner drains children on exit or client loss. If the owner dies the client
uses its private snapshot and fails closed. A lost pair, an unobservable child or one that reparents before
sampling can require manual investigation. Status reports possible orphans read-only, never as a kill list.
Nested work inherits the reservation. CI uses its own runner limits. Use the repository wrapper for all local work.

Split out of `hooks-and-tooling.md` (#2005). Why, and the long forms: `docs/rules-rationale/hooks-and-tooling.md`.

## Host verification lease (#892)
- `host-verification-lease.sh` (library) and `run-under-host-lease.sh` (CLI) give one host-wide publication mutex,
  held by `verify-pr.sh` (the push gate uses capacity only). Focused runs, watch mode and CI never acquire it.
- The root is `${TMPDIR:-/tmp}/conquestoria-verification/<uid>/<hash of git-common-dir>/`, shared by a clone's
  worktrees and never under `.git` (Codex's sandbox makes `.git` read-only).
- Callers run their job through `hvl_run_registering_job` and trap INT/TERM with `hvl_cancel_and_release`; a live
  registered job is never reclaimed.
- **Signal only pids descended from a pid the library spawned (`hvl_job_tree_pids`).** Never reintroduce
  process-group signalling (`set -m`, `setsid`, `kill -SIGNAL -$pgid`).

## A signal at any lock step leaves nothing behind (#1627)
- Never `trap - INT TERM` between a claim and the caller's traps. A lock directory holds only its owner record: stages
  and tokens go in its parent, named in `HVL_PENDING_*`; every cancel path calls `hvl_discard_pending`
  (`host-verification-lease-interrupt-every-step.test.sh`).

## The library's value helpers must be total (#1403)
- Under `set -euo pipefail` a value helper prints nothing and returns 0 for a vanished pid or file; only predicates
  (`hvl_pid_is_live`, `hvl_is_stale`) return non-zero (`host-verification-lease-pipefail.test.sh`).

## Lock order
- `run-durable-test-suite.sh` takes the worktree durable lock, then the lease, and releases in reverse.
- **Mutex before capacity (#1166):** mutex first, slot second, held only while a job runs. `hvl_acquire` refuses while
  its process tree holds a slot of the same scope.
- Give test suites that use fake Yarn a private lease root.

## Host resource budget (#1133 items H/J)
- The capacity semaphore (`hvl_acquire_budget_slot` / `hvl_release_budget_slot`) is pre-numbered slot directories;
  never count-then-write admission. Reentrancy is a depth counter per host scope, never global or per lane: one slot
  per process tree and scope, one per process (`host-verification-lease-invariants`, `verification-queue-time`).
- **A runaway ceiling times the run, not the queue:** take the slot before `run-with-timeout.mjs` (acquiring inside
  it exits 2); `verify-pr.sh` subtracts logged waits.

## Claim and reclaim owner records, never names (#1612)
- `hvl_owner_claim` stages the record and hard-links it (one winner, never half-written); `hvl_owner_reclaim` deletes
  the owner file only if it still holds the exact record judged abandoned. Judge one snapshot, never fields read one by
  one; a live pid with an empty start marker is inconclusive (`host-verification-lease-reclaim-aba.test.sh`).

## AI-long-horizon participates in the shared budget too (#1133 MR7)
- `run-ai-long-horizon.sh` takes its singleton mutex, then one background slot per attempt, released in retry
  backoff (#1166), resolved against the shared root.

## Capacity lanes, collision locks, and proof reuse (#1166)

Tables: the rationale doc ("Concurrent local verification"). Design:
`docs/superpowers/specs/2026-09-27-issue-1166-verification-scheduler-design.md`; benchmark:
`docs/verification-scheduler-benchmark.md`.

- **Publication** (the push gate and `yarn verify:pr`) holds the publication lease and the **foreground** lane; durable,
  `test`, `test:regular` and `test:intensive-simulations` runs use the background lane; ai-long holds a background slot
  **per attempt only**. Build, focused runs and watch use shared local admission outside these lanes. CI skips local admission.
- Lanes: `HOST_VERIFICATION_FOREGROUND_BUDGET` and `HOST_VERIFICATION_BACKGROUND_BUDGET` (the deprecated alias is
  `HOST_VERIFICATION_LEASE_BUDGET`); neither borrows from the other. `HVL_CAPACITY_LANE=foreground` is consumed by the
  acquisition (descendants default to background), an invalid value fails, and only `verify-before-push.sh` and
  `verify-pr.sh` set it.
- **Proof reuse:** `verify-pr.sh` writes `capabilities=build,test:full` only for a passing run on a tree clean before and
  after with an unmoved `HEAD`; `read-verification-proof.sh` accepts it only for the same worktree, `HEAD` and a clean
  tree. Stronger proof satisfies weaker; stale, dirty, failed or unknown proof never skips. Only the `--regular` gate
  consumes proofs (`VERIFY_REUSE_PROOF=0` opts out).
- **Time:** `VERIFY_PR_MAX_SECONDS` is a latency target that warns; `VERIFY_PR_HARD_MAX_SECONDS` is the runaway ceiling
  that fails. Phase ceilings are runaway guards (raise one for a single run on a loaded host); hangs are the
  watchdog's. The push gate fails closed at the hook's `VERIFY_DEADLINE_EPOCH`: a timed-out hook passes the push.

## PID-liveness checks must not trust `kill -0` alone across a privilege boundary (#1133 MR8)
- Use `hvl_pid_is_live` (falls back to `ps -p`, since `EPERM` means alive), never a raw `kill -0`, for a reclaim,
  duplicate-run or status decision (`host-verification-lease-pid-visibility.test.sh`).

## `yarn verify:local:status` (#1133 P2 / MR6)
- Status is read-only (`verify-local-status.test.sh`).
- Rank requests before claiming. Withdraw `waiting/$$` before publishing ownership. Keep `requests/$$` through the claim.
- `hvl_run_registering_job` restores errexit.

## Durable failure classification (#892)
- A failed full run with Vitest's `Failed Tests <N>` banner is `product-test`; otherwise a pool-runner, worker-exit or
  Node `FATAL ERROR` line is `runner-infrastructure`; anything else is `product-test`. Never classify a bare non-zero
  exit as infrastructure (`run-test-suite-classification.test.sh`).

## Stall watchdog in `run-with-timeout.mjs`
- Exit **125** (`STALL:`) means no CPU progress for `STALL_GRACE_SECONDS` after the boot grace; **124** is the absolute
  ceiling. Never fix a stall by raising a ceiling; widen `STALL_GRACE_SECONDS` for that call site
  (`run-with-timeout.test.sh`).

## Launching and stopping runs on a shared host

- **Never select a process by name or process group** (`pkill`, `killall`, `kill $(pgrep …)`, `… | xargs kill`,
  `kill -- -PGID`): that kills other agents' runs. Stop only a numeric pid you started
  (`block-pattern-kill.sh`, `.opencode/opencode.jsonc`).
- **Launch with `yarn verify:launch <scope>`** (`full`, `ai-long`, `ai-playability`, `perf`): it reuses a passing
  durable result for this exact clean `HEAD` (`--force` re-runs), and refuses a duplicate scope, more than
  `--max-mine` runs, or a dirty tree without `--allow-dirty`. Never edit files while a run is in progress.
- **Stop with `yarn verify:stop <scope>… | --all`:** only runs recorded in this worktree, with a live pid and that
  scope's supervisor command; escalation stays within the recorded job tree. Other agents' rows in
  `yarn verify:local:status` are never yours to stop. Never add name-based or process-group signalling to either
  script (`launch-local-verification.test.sh`, `stop-local-verification.test.sh`).
