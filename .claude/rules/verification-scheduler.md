---
paths:
  - "scripts/host-verification-lease.sh"
  - "scripts/run-with-capacity-slot.sh"
  - "scripts/verification-supervisor.py"
  - "scripts/verification_*.py"
  - "scripts/run-durable-test-suite.sh"
  - "scripts/read-durable-test-result.sh"
  - "scripts/verify-before-push.sh"
  - "scripts/verify-pr.sh"
  - "scripts/run-test-suite.sh"
  - "scripts/run-campaign-games.mjs"
  - "scripts/run-with-timeout.mjs"
  - "scripts/read-verification-proof.sh"
  - "scripts/launch-local-verification.sh"
  - "scripts/stop-local-verification.sh"
  - "scripts/verify-local-status.sh"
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
---

# Verification Scheduler Rules

Split out of `hooks-and-tooling.md` (#2005). Why, and the long forms: `docs/rules-rationale/hooks-and-tooling.md`.

## Unified Python Scheduler (#2166)
- `verification_policy.py` + `verification_budget.py` (SQLite WAL) + `verification-supervisor.py` (process-tree owner + stall/runaway watchdog) are the only local admission authority (`INV-1`, #2003). Never add a shell lock, slot or queue across worktrees; add a rule to `verification_policy.py`.
- 10-core / 28+ GiB Macs admit 3 `heavy` suites (`pool: 'threads'`, 3–4 workers, 4-way local hook shards), 1 `long` 1-core diagnostic (`ai-long`/`perf`), and a 2-unit interactive reserve (`P0..P3` + `#2181` aging + unbounded batch waits `INV-2`).
- Telemetry: `./scripts/dev.sh verify-metrics` (`verification_metrics.py`, including `proof_reused`) and `mise run verify:ui:{start,stop,status}` (`verify-local-dashboard.sh`).

## The shell library (`host-verification-lease.sh`)
- It holds helpers only: process identity, owner records, the job runner and run markers. It decides nothing about when
  a job runs.
- Host-wide records live in `${TMPDIR:-/tmp}/conquestoria-verification/<uid>/<hash of git-common-dir>/`, shared by a
  clone's worktrees and never under `.git` (Codex's sandbox makes `.git` read-only). A test sets
  `HOST_VERIFICATION_LEASE_ROOT`; its parent replaces that directory.
- Callers run their job through `hvl_run_registering_job` (it restores errexit) and trap INT/TERM with
  `hvl_cancel_and_release`.
- **Signal only pids descended from a pid the library spawned (`hvl_job_tree_pids`).** Never reintroduce
  process-group signalling (`set -m`, `setsid`, `kill -SIGNAL -$pgid`).

## A signal at any lock step leaves nothing behind (#1627)
- Never `trap - INT TERM` between a claim and the caller's traps. A lock directory holds only its owner record: stages
  and tokens go in its parent, named in `HVL_PENDING_*`; every cancel path calls `hvl_discard_pending`
  (`host-verification-lease-interrupt-every-step.test.sh`).

## The library's value helpers must be total (#1403)
- Under `set -euo pipefail` a value helper prints nothing and returns 0 for a vanished pid or file; only predicates
  (`hvl_pid_is_live`, `hvl_record_is_live`) return non-zero (`host-verification-lease-pipefail.test.sh`).

## A runaway ceiling times the run, not the queue
- Ask for admission before `run-with-timeout.mjs`; the supervisor exits 2 when asked to queue inside a timer.
  `verify-pr.sh` subtracts the waits the supervisor logs (`verification-queue-time.test.sh`).

## Claim and reclaim owner records, never names (#1612)
- `hvl_owner_claim` stages the record and hard-links it (one winner, never half-written); `hvl_owner_reclaim` deletes
  the owner file only if it still holds the exact record judged abandoned. Judge one snapshot, never fields read one by
  one; a live pid with an empty start marker is inconclusive (`host-verification-lease-reclaim-aba.test.sh`).

## AI-long-horizon campaigns
- Each game is a `long` job of its own (#1934, caller `GAME_CALLER`), and that is the only thing that keeps campaigns
  apart: one game always plays, up to `MAX_GAMES` of the same run only while no `heavy`/`hooks` job runs or waits
  (`game-yields`). Any other `long` job, another worktree's game included, stays exclusive. Never add a job kind for
  this: older worktrees share the queue and fail on a kind they do not know.

## Proof reuse and time limits (#1166)
- **Proof reuse:** `verify-pr.sh` writes `capabilities=build,test:full` only for a passing clean-HEAD run; `read-verification-proof.sh` accepts it only for the same worktree, `HEAD` and clean tree. Only `--regular` consumes proofs (`VERIFY_REUSE_PROOF=0` opts out), recording `proof_reused` in `jobs.db`.
- **Time:** `VERIFY_PR_MAX_SECONDS` warns; `VERIFY_PR_HARD_MAX_SECONDS` fails. Phase ceilings guard runaways; hangs belong to the stall watchdog. Push fails closed at `VERIFY_DEADLINE_EPOCH`.

## PID-liveness checks must not trust `kill -0` alone across a privilege boundary (#1133 MR8)
- Use `hvl_pid_is_live` (falls back to `ps -p`, since `EPERM` means alive), never a raw `kill -0`, for a reclaim,
  duplicate-run or status decision (`host-verification-lease-pid-visibility.test.sh`).

## `yarn verify:local:status` (#1133 P2 / MR6)
- Status is read-only (`verify-local-status.test.sh`).

## Durable failure classification (#892)
- Vitest's `Failed Tests <N>` banner is `product-test`; else a pool-runner, worker-exit or Node `FATAL ERROR` line is
  `runner-infrastructure`; else `product-test`. Never classify a bare non-zero exit away
  (`run-test-suite-classification.test.sh`).
- `admission-timeout` (#2085): exit 75 plus the supervisor's marker, never one alone; still `failed`.

## Stall watchdog in `run-with-timeout.mjs`
- Exit **125** (`STALL:`) means no CPU progress for `STALL_GRACE_SECONDS` after the boot grace; **124** is the absolute
  ceiling. Never fix a stall by raising a ceiling; widen `STALL_GRACE_SECONDS` for that call site
  (`run-with-timeout.test.sh`).

## Launching and stopping runs on a shared host
- **Never kill by name or process group** (`pkill`, `killall`, `kill $(pgrep …)`, `kill -- -PGID`); stop only a numeric pid you started (`block-pattern-kill.sh`).
- **Launch:** `yarn verify:launch <scope>` (`full`, `ai-long`, `ai-playability`, `perf`) reuses clean-HEAD passes (`--force` re-runs) and refuses duplicates or dirty trees (`launch-local-verification.test.sh`).
- **Stop:** `yarn verify:stop <scope>… | --all` signals only this worktree's recorded job tree (`stop-local-verification.test.sh`).
