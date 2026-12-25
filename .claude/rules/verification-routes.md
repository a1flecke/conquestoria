---
paths:
  - "scripts/verification*.py"
  - "scripts/data/verification-routes.json"
  - "scripts/check-verification-routes.mjs"
  - "scripts/run-with-capacity-slot.sh"
  - "scripts/run-playwright.sh"
  - "scripts/run-perf-report.sh"
  - "scripts/run-*.sh"
  - "scripts/*.mjs"
  - ".claude/hooks/*.sh"
  - ".githooks/*"
  - "tests/hooks/verification-routes.test.sh"
  - "package.json"
---

# Verification Routes: Every Way to Start Tests Is Admitted (#2085)

Why: `docs/rules-rationale/hooks-and-tooling.md` → "Verification routes: no unadmitted way to load the host (#2085)".

## Every entry point that starts Vitest or a browser is listed
- A route is a `package.json` script that runs `vitest` or `playwright test`, or a file under `scripts/`,
  `.claude/hooks/` or `.githooks/` whose code does (`vitest run|list`, `playwright test`, `chromium|firefox|webkit.launch(`).
  Each one has an entry in `scripts/data/verification-routes.json`: its `admission`, a `reason`, and for `nested` the
  `via` route that runs it. A new, renamed or removed route updates the manifest in the same change.
- `tests/hooks/verification-routes.test.sh` runs `scripts/check-verification-routes.mjs` (read-only) and fails an
  unlisted route, a stale entry, an admission outside the closed set and a claim whose evidence is missing.

## The admissions, and what proves each
- `scheduler` — starts as a scheduler job: `verification-supervisor.py`, `scripts/run-with-capacity-slot.sh` or
  `run-with-timeout.mjs <n> ai-long-horizon|perf-report` (admitted by `run-with-mise.sh`) in its code; a comment does
  not count. The default for anything suite-sized, a browser or a timing measurement.
- `budget` — a measured time budget and a worker cap (`VITEST_MAX_WORKERS`): the edit-time check.
- `nested` — runs only as a step of `via`, which is itself admitted and runs it.
- `ci-only` — a `.github/workflows` file runs it or the package script that runs it.
- `listing` (`vitest list`), `focused` (paths a person names, watch mode), `bounded` (a fixed small set of files, one
  worker) and `diagnostic` (a capture or benchmark script run by hand) carry their size in `reason`; a reviewer judges it.
- There is no "unadmitted". A heavyweight entry point that is not a suite of its own runs through
  `scripts/run-with-capacity-slot.sh <label> -- <command>`: one `heavy` job (none on CI) and a registered run.

## Shared local admission (#2085)

`scripts/verification-supervisor.py` (Python 3, standard library) is the only admission authority (#2003): no shell lock
or slot decides when a job starts. The per-user SQLite
queue serializes admission across clones, worktrees and agents. `scripts/verification_budget.py` owns the
reservations. Six CPU units and 12 GiB are estimates, with two CPU units reserved for interactive work.
Under normal pressure a build may borrow the two idle interactive units alongside an already running
heavy suite if no interactive request is waiting. An edit arriving after admission may wait for that
build to finish. The reverse order is excluded so a long suite cannot borrow the reserve.
Only one build, one browser job and one heavy suite can run in their respective classes. A busy host admits
only interactive work at reduced capacity. Critical pressure pauses new work. Exit 75 means no admission
in time: three minutes for interactive kinds, never for a heavy, hooks, build or browser job unless its caller
set a deadline or `VERIFICATION_ADMISSION_TIMEOUT_SECONDS`. Check `./scripts/dev.sh verify-status` before retrying.

A waiter always says why it waits (#2196). `verification_policy.refusal` names the rule that refuses a kind
(`REFUSALS`), and `admission_refusal` names it or the earlier waiter ahead; `fits_with_budget` and `admits` are
those functions, so a reason cannot drift from the decision. After 10 s the waiting client prints one stderr line,
again when the reason changes (at most every 30 s: under load it flips between polls) and every 5 minutes. Status prints each waiter's `why:` and the 5-minute load that
pressure is judged on, with its thresholds; the 1-minute load is shown separately. A new refusal rule adds a
`REFUSALS` code and its `explain_refusal` text; the policy tests fail until every code is reached.

Waiters rank by (effective priority, ticket). Aging lifts a P2/P3 waiter one tier per 600 s, to P1 at most.
A waiter that has waited `DEFAULT_STARVATION_SECONDS` (1800 s) ranks as P0 and is exempt from the rule that
keeps the last heavy slot for a waiting push: from then on no job queued after it starts ahead of it (#2181).
Without the bound, a steady stream of pushes held a long run back for hours. Long runs still run one at
a time, except the games of one campaign run (#1934). `tests/hooks/lib/verification-supervisor.py` simulates the normal load (10 agents, 4 on long runs) against
`verification_policy.admits` and fails if any job overtakes a starving waiter.

The client and independent owner share a private snapshot of observed descendants. Recheck PID start identity
immediately before each signal. The owner drains children on exit or client loss. If the owner dies the client
uses its private snapshot and fails closed. A lost pair, an unobservable child or one that reparents before
sampling can require manual investigation. Status reports possible orphans read-only, never as a kill list.
Nested work inherits the reservation. A suite's phases share one heavy slot (#2163):
`run-test-suite.sh` exports its pid as `VERIFICATION_SUITE_OWNER`, a finished heavy phase leaves its row held for
that shell, and the next phase takes it ahead of the queue; the row goes when the shell exits. Never release the
slot between phases: other suites' phases take turns in the gap until every second admission expires.
CI uses its own runner limits. Use the repository wrapper for all local work.

Within a local full or regular suite, the heavy hook phase runs two shards under one reservation.
It rechecks the hardware, load, pressure and queue conditions below at hook launch and uses three
shards when they hold. It waits for every result and runs source lint once. Standalone hooks stay serial.

Only unfiltered full Vitest runs may use three workers inside the four-unit reservation. At launch
the Mac must have at least eight physical cores, 24 GiB RAM, normal memory pressure, one-minute load
below 75% of the physical core count and no other active or waiting tickets. A worker override,
unknown capacity or a different platform keeps the existing cap. Workers do not resize mid-run.

The JSON status includes up to 512 completed phase records and 256 clean suite passes per user.
Phase times in milliseconds cover the supervisor queue, execution including cleanup, and CPU reported
for reaped children. Earlier lease waits and CPU of detached children may be absent. Peak process
count and survivors cover observed identities only. Passes require matching clean commits at both
ends. A narrowed push uses `publication-subset`. History is diagnostic and cannot authorize proof reuse.

Playwright discovery with just `--list` and optionally a CI shard uses focused capacity. Chromium
execution remains serial locally. CI runs two shards with separate timing and failure artifacts.
