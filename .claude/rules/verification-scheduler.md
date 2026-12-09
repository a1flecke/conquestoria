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

Split out of `hooks-and-tooling.md` (#2005): the host lease, capacity lanes, proof reuse, status, failure classification, the stall watchdog, and launching or stopping runs on the shared host. Why: `docs/rules-rationale/hooks-and-tooling.md`, same headings.

## Host verification lease (#892)
- `scripts/host-verification-lease.sh` (library) and `scripts/run-under-host-lease.sh` (CLI) give one host-wide mutex
  for the three suite-scale orchestrators: `run-durable-test-suite.sh` (foreground runs only), `verify-before-push.sh`
  (test then build under one acquisition) and `verify-pr.sh` (its build; its durable run acquires separately). Focused
  runs, watch mode and CI (`CI` set) never acquire it.
- The default root is `${TMPDIR:-/tmp}/conquestoria-verification/<uid>/<hash of git-common-dir>/`: shared by every
  worktree of one clone, never under `.git` (Codex's sandbox makes `.git` read-only). Keep it there.
- Callers run their job through `hvl_run_registering_job` so the lease records the job pid, and install
  `hvl_cancel_and_release` as their INT/TERM trap. A live registered job is never reclaimed, whatever happened to its
  supervisor.
- **Signal only pids reached by parent/child descent from a pid the library spawned (`hvl_job_tree_pids`).** Never
  reintroduce process-group signalling (`set -m`, `setsid`, `kill -SIGNAL -$pgid`): it took down a CI runner once.
- Pinned by `host-verification-lease.test.sh`, `-relocation.test.sh` and `-process-group.test.sh` under `tests/hooks/`.

## A claimed lease is never unprotected (#1627)
- Once `hvl_owner_claim` publishes an owner record, every state until the caller's own traps must release it on a
  signal. Never `trap - INT TERM` between an ownership claim and the caller's traps. Pinned by
  `tests/hooks/host-verification-lease-cancel-window.test.sh`.

## The library's value helpers must be total (#1403)
- The library is sourced by `sh` scripts and by `run-ai-long-horizon.sh` under `set -euo pipefail`. A value-returning
  helper prints nothing and returns 0 for a vanished pid or file; only predicates (`hvl_pid_is_live`, `hvl_is_stale`)
  return non-zero, and callers use them in conditions. Pinned by `tests/hooks/host-verification-lease-pipefail.test.sh`,
  which also fails on an unguarded `$(hvl_x ...)` of a helper missing from its totality list.

## Lock order
- `run-durable-test-suite.sh` is the only script that takes both the worktree-local durable lock and the host lease:
  the worktree lock first, the lease around the test command, released in reverse.
- **Mutex before capacity, always (#1166):** take the collision lock first and the capacity slot second, and hold the
  slot only while a job is actually running. Never hold a capacity slot while waiting on a mutex.

## Host resource budget (#1133 items H/J)
- `hvl_acquire_budget_slot` / `hvl_release_budget_slot` are a host-wide counting semaphore made of pre-numbered slot
  directories. Never reintroduce count-then-write admission: it let extra holders in under real concurrency.
- Reentrancy is a depth counter keyed by the resolved budget directory (`HVL_BUDGET_DEPTH_<hash>`), never one global
  flag: an exported flag is inherited by descendant processes in a different budget domain.
- `run-test-suite.sh`'s modes each hold one slot, labelled with the mode. Pinned by
  `tests/hooks/host-verification-lease-budget.test.sh`.

## Claim and reclaim owner records, never names (#1612)

| Primitive | Rule |
|---|---|
| `hvl_owner_claim <owner-file> <record>` | Stage the record privately, then hard-link it to the owner name: one winner, never a half-written record. |
| `hvl_owner_reclaim <owner-file> <record>` | Delete the owner file only if it still holds exactly the record the caller judged abandoned. |

- Judge one snapshot (`hvl_owner_read` + `hvl_record_field`), never fields read one by one. A live pid with an empty
  recorded start marker is inconclusive, never PID reuse. Pinned by `tests/hooks/host-verification-lease-reclaim-aba.test.sh`.

## AI-long-horizon participates in the shared budget too (#1133 MR7)
- `run-ai-long-horizon.sh` takes its singleton mutex first, then one background capacity slot per attempt, released
  during retry backoff (#1166). It resolves the slot against the shared root, not its own lease domain.

## Capacity lanes, collision locks, and proof reuse (#1166)

| Work | Collision lock | Capacity | Notes |
|---|---|---|---|
| `git push` pre-push / Claude push hook (`verify-before-push.sh --regular`) | publication lease | **foreground** lane | Skipped entirely when a matching `verify:pr` proof exists |
| `yarn verify:pr` (build + `test:durable`) | publication lease | **foreground** lane | Records the proof |
| `yarn test` / `test:regular` / `test:intensive-simulations` / background `test:durable` | worktree durable lock (durable only) | background lane | No publication lease |
| `yarn test:ai-long` | ai-long singleton | background lane, **per attempt only** | Released during retry backoff |
| `yarn build`, focused `vitest run <file>`, watch | -- | not gated | unchanged |
| CI | -- | -- | Everything is a no-op under `CI` |

- Lanes: `HOST_VERIFICATION_FOREGROUND_BUDGET` (default 1) and `HOST_VERIFICATION_BACKGROUND_BUDGET` (default 2;
  `HOST_VERIFICATION_LEASE_BUDGET` is a deprecated alias). Neither lane borrows from the other.
- A caller selects the foreground lane by exporting `HVL_CAPACITY_LANE=foreground` for the acquiring process; the
  acquisition consumes it, so descendants default to background. An invalid value fails. Only `verify-before-push.sh`
  and `verify-pr.sh` set it.
- **Proof reuse:** `verify-pr.sh` writes `proof_format=1` and `capabilities=build,test:full` only when the run passed,
  the tree was clean before and after, and `HEAD` did not move. `scripts/read-verification-proof.sh` accepts it only for
  the same worktree, same `HEAD`, a clean tree and `exit_code=0`; `test:full` satisfies `test:regular`. Only the local
  `--regular` gate consumes proofs; `VERIFY_REUSE_PROOF=0` opts out.
- `verify:pr` time: `VERIFY_PR_MAX_SECONDS` (480 s) is a latency target that warns; `VERIFY_PR_HARD_MAX_SECONDS`
  (1800 s) is the runaway ceiling that fails. On a small machine, raise the ceiling or `VITEST_MAX_WORKERS` for that run.
- Push-gate phase ceilings are runaway guards (`VERIFY_TEST_TIMEOUT_SECONDS` 1200 s, `VERIFY_BUILD_TIMEOUT_SECONDS`
  600 s); hangs are the stall watchdog's job.
- Design record: `docs/superpowers/specs/2026-09-27-issue-1166-verification-scheduler-design.md`; real-host validation:
  `docs/verification-scheduler-benchmark.md` (`yarn bench:verification-scheduler`).

| Invariant | Test |
|---|---|
| Foreground admission never waits on background capacity | `host-verification-lease-budget.test.sh` scenario 6 |
| A background durable run never holds the publication lease | `run-durable-test-suite-no-lease.test.sh` scenario 2 |
| ai-long holds no capacity during backoff or while waiting for its mutex; at most one ai-long runs | `run-ai-long-horizon-stall-retry.test.sh` scenarios 5-6 |
| Lane requests are not inherited; invalid lanes rejected | `host-verification-lease-budget.test.sh` scenario 6 |
| A waiting record is withdrawn before ownership is published, so a process is never visible as both QUEUED and holding | `host-verification-lease-wait-hold-race.test.sh` |
| A waiter never deletes a lock record other than the one it judged abandoned, so a slot never has two holders (#1612) | `host-verification-lease-reclaim-aba.test.sh` |
| Stronger proof satisfies weaker; stale/dirty/failed/unknown proof never skips | `verification-proof.test.sh` |
| Publication verifiers really run in the foreground lane | `verification-proof.test.sh` scenarios 1, 3 |
| SLO overrun passes; runaway fails | `verify-pr.test.sh` |
| Status shows lane per row and per-lane counts, plus ai-long mutex | `verify-local-status.test.sh` |

## PID-liveness checks must not trust `kill -0` alone across a privilege boundary (#1133 MR8)
- Liveness goes through `hvl_pid_is_live`, which falls back to `ps -p` when `kill -0` fails (`EPERM` across a sandbox
  boundary means alive). Never call a raw `kill -0` for a reclaim, duplicate-run or status decision. A full PID-namespace
  sandbox remains undetectable; that limitation is documented, not solved. Pinned by
  `tests/hooks/host-verification-lease-pid-visibility.test.sh`.

## `yarn verify:local:status` (#1133 P2 / MR6)
- Read-only view of every heavyweight run on the host: `ACTIVE` / `QUEUED` rows (with lane and per-lane counts, plus
  the ai-long mutex) and `RUNNING` / `DONE` / `ABANDONED` / `STALE` / `NONE` for the four durable scopes. It reads only
  lease metadata and `.verification/` files (delegating judgement to `read-durable-test-result.sh`), never `ps`
  heuristics, and never writes lease state.
- A waiter writes `<scope-dir>/waiting/$$` once it actually waits and withdraws it **before** publishing ownership.
- `hvl_run_registering_job` restores the caller's errexit state, never forcing `set -e` on. Pinned by
  `tests/hooks/verify-local-status.test.sh` and `run-durable-test-suite-no-lease.test.sh`.

## Durable failure classification (#892)
- `run-test-suite.sh` classifies a failed full run: Vitest's `Failed Tests <N>` banner ⇒ `product-test` (wins over any
  pool error in the same log); otherwise `[vitest-pool-runner]:`, `Worker exited unexpectedly` or Node's `FATAL ERROR`
  ⇒ `runner-infrastructure`; anything unrecognised ⇒ `product-test`. Never classify "non-zero exit" as infrastructure.
  Pinned by `tests/hooks/run-test-suite-classification.test.sh`.
- The Vitest worker limit is 25% of CPUs locally and 100% in CI; override one run with `VITEST_MAX_WORKERS`. Run the
  mirrored targeted test first; keep the full suite for final verification.

## Stall watchdog in `run-with-timeout.mjs`
- `run-with-timeout.mjs` exits **125** (`STALL:`) when the child's process group shows zero CPU progress for
  `STALL_GRACE_SECONDS` (90 s) after `STALL_BOOT_GRACE_SECONDS` (20 s), and **124** at the absolute ceiling. Progress is
  cumulative per pid, and a new pid counts as progress. `STALL_WATCHDOG_DISABLE=1` bypasses it for one call.
- Never fix a stall by raising a script's ceiling. If a legitimate phase needs longer to show its first CPU tick, widen
  `STALL_GRACE_SECONDS` for that call site. Pinned by `tests/hooks/run-with-timeout.test.sh`.


## Launching and stopping runs on a shared host

Claude, Codex and OpenCode agents run on this machine at the same time, in different worktrees.

- **Never select a process by name or process group** (`pkill`, `killall`, `kill $(pgrep …)`, `… | xargs kill`,
  `kill -- -PGID`): that kills other agents' runs. Stop only a numeric pid you started. Enforced by
  `.claude/hooks/block-pattern-kill.sh` (`tests/hooks/block-pattern-kill.test.sh`) and `.opencode/opencode.jsonc`.
- **Launch and stop through the repo scripts**, which act only on this worktree's recorded state:

| Command | What it does |
|---|---|
| `yarn verify:launch <scope> [--wait] [--allow-dirty] [--force] [--max-mine N]` (`scripts/launch-local-verification.sh`) | Reuses a passing durable result for this exact clean `HEAD` (`--force` re-runs). Otherwise shows the host snapshot, refuses a duplicate scope here, more than `--max-mine` (2) runs, or a dirty tree without `--allow-dirty`, and starts the run detached in its own session (log `.verification/launch-<scope>.log`). `--wait` exits 0 only on `passed`. Never edit files while a run is in progress. |
| `yarn verify:stop <scope>… \| --all [--dry-run] [--grace N]` (`scripts/stop-local-verification.sh`) | Stops only runs recorded in this worktree whose record names this worktree, whose pid is live, and whose command is that scope's supervisor; escalates only against the recorded job tree. |

- Scopes: `full`, `ai-long`, `ai-playability`, `perf`. `yarn verify:local:status` shows other agents' rows; they are
  never yours to stop. Never add name-based or process-group signalling to either script. Pinned by
  `tests/hooks/launch-local-verification.test.sh` and `tests/hooks/stop-local-verification.test.sh`.
