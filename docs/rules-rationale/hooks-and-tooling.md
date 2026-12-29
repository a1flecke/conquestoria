# Why the hooks-and-tooling rules exist

The background for `.claude/rules/hooks-and-tooling.md`: the full text of that rule as it stood before #2005 cut it
down to instructions, kept here so the incidents, measurements and dead ends behind each rule stay readable. The rule
file is authoritative; when this document and the rule or the code disagree, the rule and the code win. Headings match
the rule's sections. This is a snapshot: update the rule, not this file, when behaviour changes.

## PreToolUse / PostToolUse hooks read JSON from stdin
- Claude Code hooks do NOT receive `CLAUDE_TOOL_INPUT` or any other env var holding the tool input.
- Tool input arrives as JSON on stdin. Parse it with `jq`:
  - `jq -r '.tool_name'` for the tool name
  - `jq -r '.tool_input.file_path // empty'` for Write/Edit/Read paths
  - `jq -r '.tool_input.command // empty'` for Bash commands
- Read stdin exactly once into a variable, then query that variable with `jq`:
  ```bash
  INPUT=$(cat)
  FILE_PATH=$(echo "$INPUT" | jq -r '.tool_input.file_path // empty')
  ```
- Source: https://code.claude.com/docs/en/hooks

## Hook exit codes
- `0` — success; Claude proceeds. stdout JSON may adjust behavior (e.g. `permissionDecision`).
- `2` — behavior depends on hook event:
  - **PreToolUse**: blocks the tool call. stderr is returned to Claude as the reason.
  - **PostToolUse**: non-blocking (the tool already ran). stderr feeds back to Claude as feedback in the same turn — this is the intended pattern for `check-src-edit.sh`.
- Any other code — non-blocking error; Claude proceeds, stderr surfaces in the transcript.

## Every new hook script needs a smoke test
- When you add a hook script under `.claude/hooks/`, add a matching smoke test under `tests/hooks/<name>.test.sh` that:
  1. pipes a representative blocking input as JSON via stdin and asserts exit code 2,
  2. pipes a representative passing input and asserts exit code 0,
  3. is wired into `yarn test` (or a top-level `bash tests/hooks/run.sh` invoked by CI/lint).
- Without a smoke test, a non-functional hook (e.g. wrong env var, wrong jq path) will silently no-op forever and erode trust in the safety system.

## Hook authorship checklist (apply before merging any new hook)
- [ ] Reads stdin via `cat` exactly once
- [ ] Uses `jq -r '.tool_input.<field> // empty'` for every field it queries
- [ ] Returns exit 2 on the deny path with a clear stderr message
- [ ] Has matching `tests/hooks/<name>.test.sh` covering pass and block paths
- [ ] Registered in `.claude/settings.json` under the correct `matcher` for the tool it cares about

## Agent policy parity (#1231)

`scripts/check-agent-policy-parity.mjs` (run by `tests/hooks/agent-policy-parity.test.sh` in `yarn test:hooks`) is a small, literal contradiction detector across the agent-facing surfaces: `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.claude/rules/*.md`, `.agents/rules/*.md`, and `.agents/skills/**/*.md`. It is **not** a prose linter and does not require the files to be identical — `CLAUDE.md` + `.claude/rules/*.md` are canonical policy, `AGENTS.md` is tool-neutral workflow guidance, and `GEMINI.md` + `.agents/**` is Antigravity/Gemini onboarding. It fails only when their shared command/invariant semantics disagree.

Declared rules, each with a failing fixture in `tests/hooks/agent-policy-parity.test.sh`:

- `no-mise-activate` — no surface may present `eval "$(mise activate …)"` as the way to run commands; state it as a prohibition, or use `scripts/run-with-mise.sh`.
- `wrapper-required` — commands shown in fenced code blocks use the mise wrapper.
- `scripts-exist` — referenced `scripts/<file>` paths and `yarn <script>` names exist.
- `no-pattern-kill` — no instruction to `pkill`/`killall`/`kill $(pgrep …)` (prohibitions are allowed).
- `canonical-list` — `AGENTS.md` names `CLAUDE.md` + `.claude/rules/` as canonical, and every `.claude/rules/*.md` file is listed in `CLAUDE.md` → `## Rules Index`.
- `required-gates-defer-to-impact` (#1362) — prose must not itself require a command that `scripts/data/verification-impact.json` gates (non-baseline evidence or an optional diagnostic) unless the paragraph points at `yarn verify:impact`. The map decides what is required; prose explains why. `verify:impact` also validates the map as a contract: every non-baseline evidence entry is required by some rule, every durable runner carries its `:status` readback (so a same-`HEAD` proof is read, not re-run), and every policy surface or section a rule/diagnostic cites still exists.

**Add a rule** by appending one entry to `RULES` in the script (`id` + `check`), adding a failing fixture to the hook test, and setting `scope: 'repo'` when the rule is repo-wide rather than per-file. Code is authoritative for the exact checks; do not duplicate the rule table in prose.

## Pre-push gate: what it runs and how long it takes

`require-green-before-push.sh` fires only for `git push`, `gh pr create`, and `gh pr merge` — not for `git commit`. It delegates to `scripts/verify-before-push.sh`, which runs `yarn test`, then `yarn build` — **sequentially**, not in parallel (each `run_phase` call blocks before the next line runs).

**Plain `git push` defers to the real `.githooks/pre-push` hook when it is wired (#1133).** Before invoking the verifier itself, the Claude hook checks whether this worktree's `core.hooksPath` resolves to `.githooks` and `.githooks/pre-push` is executable; if so it exits 0 immediately and lets the actual Git hook own verification, so a clean push doesn't pay for the regular test+build gate twice. This only applies to a literal `git push` — `gh pr create`/`gh pr merge` never trigger a git pre-push hook, so those always run the verifier here. If hooks aren't correctly wired (the `#608` worktree regression this repo already guards against), the Claude hook falls through to running `verify-before-push.sh --regular` itself, unchanged from before. Because that fallback path is still live, the hook's own `.claude/settings.json` `timeout` must stay at or above the `1800s` budget below — it must never be shorter than the verification it is meant to govern.

- **Local gate** (the real `.githooks/pre-push` hook, and this Claude Code hook): both call `verify-before-push.sh --regular`, which runs `yarn test:regular` — the local regular selection only, see "Local selections and CI shards" below. **Since #1166 it first checks for a `yarn verify:pr` proof** (build + full suite) for this exact clean `HEAD`; when one exists it skips the redundant regular suite and build entirely. Otherwise its phases are jobs of the local scheduler at publication priority. See "Proof reuse and time limits (#1166)" below.
- **CI** (`yarn verify:push`, `test-suite-shard-a`, `test-suite-shard-b`, `test-suite-shard-c`, `test-suite-shard-d`, and `merge-gate` in `.github/workflows/deploy.yml`): runs the complete default Vitest suite exactly once across four explicit shards. `merge-gate` requires all four results, so neither the local selection nor a skipped expensive simulation can weaken merge coverage.

**Set Bash tool timeout to match the command, not the hook:**
- `git commit` — **30 000 ms**. No hook runs tests; the commit itself takes < 1s.
- `git push` / `gh pr create` / `gh pr merge` — allow **1 800 000 ms** for the local `--regular` gate (raised from 240 000ms — see "`verify-before-push.sh` retries a STALL automatically" above: a stalled attempt now backs off and retries up to `VERIFY_STALL_MAX_RETRIES` times before giving up, and a smaller external timeout would kill the *hook itself* mid-retry, which per Claude Code's own documented behavior lets the tool call through WITHOUT completing verification — worse than the stall it was retrying around). A 120-second tool window can interrupt its detached timeout child and leave Vitest workers behind. If you've changed an intensive-simulations file, first run `yarn test:intensive-simulations` or a targeted `yarn vitest run <file>` as its own step before pushing. If your own Bash tool call itself times out before the command finishes, it is moved to the background automatically rather than killed — this is expected on a stall-retry and not a failure; wait for it rather than re-issuing the same push.
- A 360 000 ms timeout on `git commit` papers over the wrong symptom. Match the timeout to what the command actually does.

**The gate verifies the session's worktree, not `CLAUDE_PROJECT_DIR`.** The harness runs the hook with `CLAUDE_PROJECT_DIR` set to the main checkout even when the session works in a linked worktree. The hook therefore resolves the payload's `cwd` to its git toplevel (if it holds `scripts/verify-before-push.sh`) and verifies that tree; a leading `cd <dir> &&` in the command still wins, and a `cwd` without a verifier falls back to `CLAUDE_PROJECT_DIR`. Verifying the main checkout gated the wrong commit and tripped on every sibling worktree nested under `.claude/worktrees/` (`docs-lifecycle` now skips that directory). Note the hook *script* itself is still read from `$CLAUDE_PROJECT_DIR/.claude/hooks/`, so keep the main checkout up to date for a change to it to take effect. Pinned by `tests/hooks/require-green-before-push.test.sh` and `tests/hooks/docs-lifecycle.test.sh`.

## Concurrent local verification

Two mechanisms, for two different concerns; keep them separate:

1. **A collision lock** only where overlap is invalid: the worktree-local durable lock stops two durable runs of one
   scope from writing the same evidence files.
2. **Admission** decides when a heavyweight job may start on this host. The Python scheduler is the only authority
   (`verification-supervisor.py`, `verification_policy.py`, `verification_budget.py`; #2166). `yarn build`, the test
   suites, browser runs, focused Vitest runs and the edit check all go through it.

When an agent needs a durable complete-suite result, use `yarn test:durable`.
It writes only under the active worktree's ignored `.verification/` directory,
cleans stale completed artifacts before starting, and refuses to overwrite a
live run in that same worktree. Read it with `yarn test:durable:status`; a
passing result is valid only when its recorded commit and working-tree state
match the current worktree. Different worktrees keep independent durable
evidence and must never share an artifact directory.

If the durable command's terminal stream is incomplete, first run
`yarn test:durable:status`. Its completed result is authoritative even if the
streamed output ended early. Inspect the process tree only when that command
reports an active run; never report a completed durable run as still running
solely because the terminal stream was truncated.

**The AI verification commands are durable by default (#1132).** `yarn
test:ai-long` and `yarn test:ai-playability` are the canonical agent paths and
each wraps its runner in `run-durable-test-suite.sh <scope> -- <command>`; read the result back with `yarn test:ai-long:status` /
`yarn test:ai-playability:status`. The raw runners stay callable directly as
`scripts/run-ai-long-horizon.sh` / `scripts/run-ai-playability-regressions.sh`.
A targeted scenario passes through: `yarn test:ai-long -- -t lh-explorer-small`
still runs a single scenario, and the durable `.status` records the exact
`command` so the result is identifiable. `yarn perf:report:durable` / `:status`
covers perf. The durable wrapper queues for nothing itself: the command it runs
asks the scheduler for admission.

Every `:status` reader now prints an unambiguous leading `STATUS: <word>` line
to stdout, one of `active` / `passed` / `failed` / `abandoned` / `mismatched`
/ `none` -- read that line, not exit codes or prose, when scripting against
it. `abandoned` is new: previously, a stale `.running` marker whose recorded
process had actually died was indistinguishable from a genuinely active run
(both reported "still running" forever) -- the exact bug #1133 cites
("even that reader trusts a `.running` marker without checking whether its
PID/job is still alive"). The reader now checks the real job's pid (recorded
by `hvl_run_registering_job` via the `DURABLE_JOB_PID_FILE` side channel, the
same mechanism `DURABLE_FAILURE_KIND_FILE` already used) for liveness before
ever reporting `active`. The durable log is also now a genuine live tee (via
`| tee`, not a silent capture redirected to a file and dumped only at the
end), so `:status` while a run is `active` can show real progress (the last
20 lines) instead of nothing.

### One admission authority: why the shell queue is gone (#2003)

Admission was once shell code in `scripts/host-verification-lease.sh`: a host-wide publication mutex (#892), a counting
semaphore of slot directories (#1133), then a foreground and a background lane (#1166). The #1166 design said to replace
it once the policy needed real scheduling state: priorities, fairness, borrowing. #2166 did that with the Python
scheduler, but left the shell queue in place under it. Two authorities then answered the same question, and the shell
one no longer decided anything except for the long campaign's singleton lock. Its tests were still among the slowest
hook tests, and its races (#1612, #1627, #2102) still cost pushes.

#2003 removed the mutex, the lanes, the waiting records and `run-under-host-lease.sh`. A campaign no longer takes a lock
of its own: each game is a `long` job, and the scheduler admits one long run at a time. That exclusion is per game, not
per campaign, so two worktrees' campaigns can alternate between games; only games of one run play side by side.

What stayed in the library is what still has a caller: process identity, owner records for the worktree's durable lock,
the job runner that forwards a signal to the whole job tree, and run markers. The file keeps its name because every
worktree's scripts source it. Do not add a queue, a slot or a lock across worktrees to it; add a rule to
`verification_policy.py`.

### Where host-wide records live (#1133)

Run markers, build markers and dev-server records live in
`${TMPDIR:-/tmp}/conquestoria-verification/<uid>/<hash of the canonical git-common-dir>/`
(`hvl_resolve_host_scope_dir`): shared by every linked worktree of one clone, separate for another clone or user, and
never under `.git`. Codex's default sandbox makes `.git` (and a linked worktree's gitdir) read-only, so a record kept
there could not be written by one of the agent runtimes this repo supports
(`host-verification-lease-relocation.test.sh`).

### Job trees, never process groups (#1133)

Signalling only a job's immediate child orphans its grandchildren, which keep running. `hvl_run_registering_job` records
the job's pid as soon as it is known, and the caller installs `hvl_cancel_and_release` as its INT/TERM trap once, at the
top level. On a signal it walks the live process table from that pid (`hvl_job_tree_pids`) and signals each descendant.
The caller owns the traps because restoring one needs `trap -p`, which dash, Linux CI's `/bin/sh`, does not implement.

An earlier version of this fix put the wrapped command in its own OS process
group (`set -m`, giving a newly backgrounded job a fresh pgid) and signaled
it as a unit with a single `kill -SIGNAL -$pgid`. **That version took down an
entire CI runner the first time it ran in CI**, almost certainly because
`set -m`'s new-process-group semantics resolved more broadly than intended in
that environment (a real risk any negative-pid/process-group signal carries:
if the group boundary you computed is wrong, you can hit far more than you
meant to, with no way to bound the blast radius after the fact). The
tree-walk approach replaced it specifically because it cannot repeat that
failure: it only ever signals PIDs reached by explicit parent/child descent
from a PID this library itself spawned, so it is structurally incapable of
resolving to anything outside that explicit set, regardless of how a given
host or CI environment handles process groups or sessions. Do not reintroduce
process-group-based signaling (`set -m`, `setsid`, `kill -SIGNAL -$pgid`) into
this library without new evidence that it is safe across every environment
this code runs in, local and CI alike.

`tests/hooks/host-verification-lease-process-group.test.sh` cancels a real child and grandchild tree.

### A signal at any lock step leaves nothing behind (#1627)

A cancelled owner twice left its lock directory behind on a busy host. `hvl_owner_claim` published the owner with
`ln stage owner` and then ran `rm stage`, and a shell runs a pending trap between any two commands. A TERM in between
released the owner record, but the stage file was inside the lock directory, so the release's `rmdir ... || true` failed
silently. Load did not cause it; load widened the gap between the two commands.

The fix is structural: a lock directory holds only its owner record (every stage and token lives in its parent), each
in-flight file or directory is named in `HVL_PENDING_FILE` / `HVL_PENDING_TOKEN` / `HVL_PENDING_DIR`, and every cancel
and release path calls `hvl_discard_pending`. Never `trap - INT TERM` between a claim and the caller's own traps.

`host-verification-lease-interrupt-every-step.test.sh` checks the class rather than one window: PATH shims for `ln`,
`mv`, `rm`, `mkdir` and `rmdir` pause after their N-th call, the test signals the runner there, and N runs from 1 until
the job starts, for a free lock and for one reclaimed from a dead owner. A window between two shell builtins cannot be
paused by a PATH shim; the structural rule covers those.

A second class turned up on the way: a cancelled run exited 1 instead of 143, with `syntax error: operand expected` at
an arithmetic expansion containing two command substitutions. On macOS's `/bin/sh`, bash 3.2, a signal that arrives while the
shell waits for a command substitution stays pending; the next forked child runs the trap (and exits 143, so its
substitution is empty), and the shell itself runs it only at its next command boundary. Two substitutions inside one
`$(( ))` have no boundary between them, so the second one came back empty, the arithmetic failed, and the syntax error
ended the shell with 1 before its own trap could exit 143. `dash`, Linux CI's `/bin/sh`,
does not do this, which is why only local runs failed. Separate assignments behave: the shell runs its trap after the
assignment and before the next command.

Each production script with that shape now assigns the substitution first and defaults an empty value toward the safe
answer. `no-substitution-in-arithmetic.test.sh` forbids the shape in every script under `scripts/`, `.claude/hooks/` and
`.githooks/`.

### The library's value helpers must be total (#1403)

`host-verification-lease.sh` is sourced by `sh` scripts **and** by `run-ai-long-horizon.sh`, which runs under
`set -euo pipefail`. A helper read in a `$(...)` assignment that can fail (a pipeline ending in a dead `ps`) is harmless
under `sh` and fatal under pipefail+errexit: the assignment aborts the whole script with exit 1. That was a CI flake: a
recorded owner exited between the liveness check and `hvl_start_marker`. Rule: a value-returning helper prints nothing
and returns 0 for a vanished pid or file (callers read "empty" as inconclusive, never as proof of death); only
predicates (`hvl_pid_is_live`, `hvl_record_is_live`) return non-zero, and callers use them in conditions.
`tests/hooks/host-verification-lease-pipefail.test.sh` pins totality and fails when an unguarded `$(hvl_x ...)` uses a
helper not on its list.

### Claim and reclaim owner records, never names (#1612)

A waiter read a lock's owner record (owner D), D released and exited, a new holder W claimed the same lock, and the
waiter, now finding D dead, ran `rm owner; rmdir lock`. That deleted *W's* live record, and the waiter took the lock too:
an ABA race. Two primitives own the worktree's durable lock:

| Primitive | Rule |
|---|---|
| `hvl_owner_claim <owner-file> <record>` | Writes the record to a private staging file, then hard-links it to the owner name. `link(2)` fails if the name exists, so there is one winner and no half-written record is ever visible. |
| `hvl_owner_reclaim <owner-file> <record>` | Deletes the owner file only if it still holds exactly `<record>`, a snapshot the caller judged abandoned. The right to delete is a token *named after that record* (created with `link(2)`, so it is exclusive per record), and the record is re-read once the token is held. While the token is held the record cannot change: its owner is dead, claims fail, and other waiters are judging other records. A waiter that died holding a token is taken over through a token named after it. |

Judge one snapshot (`hvl_owner_read` + `hvl_record_field`), never fields read one by one from the file. A live pid with
an empty *recorded* start marker (its owner's own `ps` failed) is inconclusive, never PID reuse.
`tests/hooks/host-verification-lease-reclaim-aba.test.sh` checks the judgement and both primitives directly.

### Proof reuse and time limits (#1166)

**Proof reuse.** `verify-pr.sh` writes `proof_format=1` and
`capabilities=build,test:full` into `.verification/pr-verification.status`
only when the run passed, the worktree was clean before *and* after, and
`HEAD` did not move. `scripts/read-verification-proof.sh <capability>...`
accepts it only for the same worktree path, same `HEAD`, a currently clean
tree, and `exit_code=0`; `test:full` satisfies `test:regular` (same default
Vitest config and hook suite; regular only excludes `SLOW_TEST_FILES`). A
clean tree is required because a porcelain checksum cannot see further edits
to an already-modified file -- with a clean tree, `HEAD` pins every input,
including the verification scripts, lockfile and `mise.toml`, so no separate
tooling fingerprint is needed. Unknown `proof_format` is rejected. Only the
local `--regular` gate consumes proofs; CI never does; `VERIFY_REUSE_PROOF=0`
opts out.

**`verify:pr` time semantics.** 480s (`VERIFY_PR_MAX_SECONDS`) is now a
latency SLO: exceeding it records `slo_exceeded=1` and warns, but a passing
run stays passing. `VERIFY_PR_HARD_MAX_SECONDS` (1800s, ~3x the slowest
three-way-contended full suite #1133 measured) is the runaway ceiling that
still fails, as `failure_kind=runaway`. Correctness failures (build/test)
and STALL retries are unchanged. The ceiling is sized for the 10-core dev
host: on a small machine where the 25% worker cap means one Vitest worker
(a 4-core cloud container measured 1626s for the full suite alone), raise
`VERIFY_PR_HARD_MAX_SECONDS` or `VITEST_MAX_WORKERS` for that run rather
than treating the overrun as a code failure.

**The push gate's waits are bounded and fail closed.** Queue time does not count against a phase's ceiling: the
scheduler admits the phase first, and `run-with-timeout.mjs` starts inside the admitted job (the supervisor refuses to
queue inside a timer). A STALL backoff holds no capacity. The Claude hook runs the gate under an 1800 s `timeout`, and a
timed-out PreToolUse hook lets the command through unverified. So the hook passes `VERIFY_DEADLINE_EPOCH` 120 s inside
its limit; the gate clamps each phase to the time left, the scheduler gives up the wait at the deadline (exit 75), and no
attempt starts after it (exit 124). `require-green-before-push.test.sh` pins the script's `HOOK_TIMEOUT_SECONDS` to the
registered `timeout`.

**Push-gate phase ceilings are runaway guards (#1166).** `verify-before-push.sh` bounds the test phase at 1200 s and
the build at 600 s (`VERIFY_TEST_TIMEOUT_SECONDS` / `VERIFY_BUILD_TIMEOUT_SECONDS`). Hangs are the stall
watchdog's job; the ceiling only has to bound a process that keeps burning CPU. The former fixed 600 s limit killed
a healthy, CPU-progressing foreground run at 599 s (exit 124) when an unscheduled extra heavyweight job pushed the
host to load ~9; the measured worst *permitted* case is 409 s. The Claude push-gate hook timeout must stay above
the verifier's total budget (now 1800 s), because a timed-out hook lets the push through unverified. The test
ceiling was raised to 2400 s as a stopgap after the regular selection took 1232 s at load 40-88 (#2107), and went
back to 1200 s once #2110 cut the selection's cost (below); inside the Claude hook the gate still clamps every
phase to the hook's deadline, so it fails closed.

**The regular selection's cost, measured (#2110).** On the same host at load 10-49, the regular selection took 1555 s: Vitest
911 s (it took 1232 s before) and the hook suite 628 s. Three changes brought it there. First, the six regular files
over 30 s in the CI profile (sprite tooling, the three graduation campaigns, `ai-playability`) were 38% of the regular
profile; they moved to `SLOW_TEST_FILES`, and `local-test-tier-selection.test.ts` now keeps any regular file over 30 s,
and a regular total over 1,100 s, out of the selection by reading `scripts/ci-test-shards.json`, so it times nothing.
Second, `unused-warning-guard.test.sh` ran a whole-repository `tsc` that the build runs again with the same config; it
now pins that the build does. Third, the hook suite runs in the regular selection only when `verify:impact` requires it,
because CI's hooks job always runs it: `scripts/hook-tests-required.sh` asks the impact contract and runs the suite
whenever it cannot tell. The impact rule that requires it now names `scripts/**` and `.githooks/**` too, since the hook
suite is their test suite. A change that needs no hook tests now spends about 925 s in the test phase. One that does
still exceeded 1200 s under load, so the stopgap stayed until the two slowest hook tests were fixed (see "The two
slowest hook tests, measured"). After that, a change that needs the hook tests ran the regular selection in 606 s at
load about 10 (Vitest 269 s, hook suite 320 s), and the test ceiling went back to 1200 s.

### PID-liveness checks must not trust `kill -0` alone across a privilege boundary (#1133 MR8)

`hvl_pid_is_live` (`scripts/host-verification-lease.sh`) — the primitive every reclaim decision
(the worktree's durable lock) and every status display (`yarn verify:local:status`'s
build rows, `read-durable-test-result.sh`'s RUNNING/ABANDONED classification,
`run-durable-test-suite.sh`'s duplicate-run guard) ultimately reads — used to just be
`kill -0 "$1" 2>/dev/null`. POSIX `kill(2)` returns `EPERM` (not `ESRCH`) when a target process
genuinely exists but the caller lacks permission to signal it, a real condition across a
sandbox/privilege boundary that can still allow a read-only process listing. `kill -0
2>/dev/null` collapses both outcomes into the same "not live" result, discarding exactly the
distinction that matters.

Reported and reproduced (issue comment on #1133, 2026-09-21): from a restricted Codex command
context, `yarn verify:local:status` reported the host as idle at the exact moment the same command run from the privileged execution
context found two genuinely live holders on disk. Fixed by falling back to a listing-based check
(`ps -p`, which only requires read access, not signal-send permission) before concluding "not
live" — the same "do not trade safety for faster recovery" philosophy that
treats an unreadable start marker as inconclusive, now applied to the liveness signal itself. Since every caller
above funnels through this one primitive, the fix is a single point of change, not a
per-call-site patch.

Two direct `kill -0` calls in `run-durable-test-suite.sh` (`acquire_lock`'s stale-lock check and
its own `.running`-marker duplicate-run guard) already sourced this same library but bypassed it
— switched to `hvl_pid_is_live` for the same reason: a false "dead" reading there would let a
restricted execution context steal a lock or start a duplicate run against a genuinely active
job in a privileged context, exactly the failure #1133 exists to prevent.

**Residual, documented limitation, not claimed as solved:** a true PID-namespace container where
even `ps` cannot see foreign-namespace PIDs at all has no local probe that can prove liveness —
this fix resolves the permission-boundary case (`EPERM`), not full namespace isolation. No
attempt was made to detect "am I in such a sandbox" generically; doing so without concrete
evidence of that specific condition would be exactly the kind of speculative complexity this
codebase avoids elsewhere.

See `tests/hooks/host-verification-lease-pid-visibility.test.sh` for the regression coverage:
a genuinely live and a genuinely dead PID (baseline, unchanged behavior) plus both cases again
with `kill -0` itself faked to fail (via shadowing the `kill` builtin with a shell function —
verified working under both bash and dash), proving the `ps`-based fallback is what makes the
difference.

### `yarn verify:local:status` (#1133 P2 / MR6)

One read-only view for an agent that lost its terminal, built from recorded state:

- the scheduler's own status: pressure, every running and waiting job, and `why:` a waiter waits (#2196);
- active builds on this host (`ACTIVE`), from the markers `run-verified-build.sh` writes;
- `RUNNING` / `DONE` / `ABANDONED` / `STALE` / `NONE` for each durable scope of this worktree, delegating the judgment to
  `read-durable-test-result.sh <scope>` (its `STATUS: <word>` line) rather than repeating it;
- `ORPHAN` rows for processes a killed run left behind (#2117).

**`hvl_run_registering_job` restores the caller's errexit state.** It used to `set -e` at its end whatever the caller had.
A caller that ran `set +e` to capture `$?` then aborted before its next line, because a function returning non-zero is
itself a triggering command. Inside the durable runner's `{ ...; echo "$?" > exit_file; } | tee` pipeline the abort was
silent, and `exit_code=` was recorded empty. It now saves the state from `$-` and restores only that
(`run-durable-test-suite.test.sh`: a failing command records its real exit code).

### Durable failure classification (#892)

`run-test-suite.sh`'s `full` mode captures Vitest's combined stdout/stderr
(still streamed live via `tee`, so interactive `yarn test` is unchanged) and
classifies a non-zero exit before writing `DURABLE_FAILURE_KIND_FILE`,
instead of assuming every non-zero exit is a product-test failure:

- `Failed Tests <N>` in the log (Vitest's own reporter banner, only printed
  when it actually collected failing assertions) -> `product-test`. This
  check runs first and wins even if a pool error also appears in the same
  log -- a real product failure must never be hidden by an unrelated runner
  hiccup that happened alongside it.
- Otherwise, `[vitest-pool-runner]:` (the tagged prefix Vitest 4's own
  worker-pool runner uses for its internal errors, including "Timeout
  waiting for worker to respond" -- verified against the installed
  `vitest` package's `chunks/cli-api.*.js`), `Worker exited unexpectedly`,
  or Node's own `FATAL ERROR` out-of-memory banner -> `runner-infrastructure`.
- Anything else (an unrecognized crash shape) -> `product-test`, the same
  safe default the classifier had before this existed. `if exit != 0 =>
  infrastructure` is exactly the naive heuristic this replaces, not a
  fallback to reach for: an unrecognized failure must never be classified
  away as infrastructure.

A phase that never started is a fourth case (#2085). Local phases run through
`scripts/verification-supervisor.py`, which exits 75 ("Host busy. Admission
expired before starting verification.") when it cannot admit them within three
minutes. Before this, that refusal was classified like any other non-zero exit:
`product-test` when the Vitest phase was refused, `hook-test` when Vitest passed
and the hook phase was refused. On 2026-12-19 a durable run that passed 18,900
Vitest tests was recorded as `failure_kind=hook-test` because another worktree's
`ai-long` held the heavy class, and the reader had no way to say no test ran.

- The runner hands the supervisor a fresh file in
  `VERIFICATION_ADMISSION_REFUSED_FILE`; only an expired admission writes a
  marker into it, and the supervisor removes the variable from the admitted
  job's environment so a nested run can never write it.
- Exit 75 **and** the marker -> `admission-timeout`; the runner prints that no
  test failed and exits 75. Exit 75 alone stays a test failure: a hook suite or
  test can exit 75 itself, and its output can contain the supervisor's message
  (a nested refusal, a test of the supervisor). The same reasoning as above: a
  bare exit status never classifies a failure away.
- The kind stays a failure. `read-durable-test-result.sh` still prints
  `STATUS: failed` (scripts read that word and must never treat "not run" as a
  pass); its message says no test failed and to retry when
  `./scripts/dev.sh verify-status` shows the host free.

A suite's phases keep one heavy slot between them (#2163). Each phase used to
be admitted on its own, so the slot went free between the regular selection
and the hook suite. With three agents pushing, another suite's phase (queued
first, so ahead in ticket order) always took it in that gap and ran about 300 s,
longer than the 180 s admission window, so each suite's hook admission expired
and its push failed: from about 19:30 on 2026-12-19 to 04:30 the next day every
regular phase passed and no push completed, and a durable full run was never
admitted in 60 tries. Now `run-test-suite.sh` exports its own pid as
`VERIFICATION_SUITE_OWNER`. When a heavy phase of that suite finishes, its job
row is held for that shell instead of deleted; the suite's next phase takes it
ahead of the queue, and the row is abandoned, and removed, once the shell exits.
Each phase keeps its own history row, worker limit and hook-shard decision. A
supervisor that predates the change sees a held row as a running heavy job,
which is what it is. Critical pressure still pauses the next phase.

`read-durable-test-result.sh` includes the recorded `failure_kind` in its
failure message when one was recorded. See
`tests/hooks/run-test-suite-classification.test.sh` for the fixture-driven
positive/negative cases (including the "mixed output" precedence case) plus
one real Vitest invocation that keeps the fixture text honest against the
actually-installed Vitest version.

Vitest's worker limit applies to one process, not the whole machine. The config
uses 25% of the available CPU locally, leaving capacity for four simultaneous
worktree runs; CI uses 100% on isolated hardware. Override a one-off run with
Vitest's supported `VITEST_MAX_WORKERS` environment variable. Run the mirrored
targeted test first; reserve the complete suite for final verification.

### Stall watchdog in `run-with-timeout.mjs`

`run-with-timeout.mjs` wraps `run-ai-long-horizon.sh` (8400s ceiling),
`run-perf-report.sh` (900s), `run-ai-playability-regressions.sh` (300s), and
`verify-before-push.sh`'s test+build phases. Its original design only had one
failure mode for "too long": the absolute wall-clock ceiling. That leaves a
gap distinct from ordinary CPU-starvation slowdown (the ~2x contention
`.claude/rules/ai-simulation.md` already documents): a Vitest invocation can
sit at genuinely **zero** CPU, having never spawned a worker process at all,
for the entire ceiling with no signal anything is wrong -- observed directly
when an `ai-long-horizon` run launched moments after two back-to-back heavy
`yarn test` runs sat at 0.0% CPU for over an hour before a live `ps` check
caught it, un-noticed the whole time because the process was technically
still "within its timeout."

Every caller of this script is CPU-bound once it actually starts (a Vitest
run or a production build), so unlike stdout activity (Vitest's default
reporter is silent for the whole duration of a single long-running test --
a stdout-based heartbeat would false-positive on real work), **zero CPU
progress across the whole process group genuinely cannot be legitimate slow
work**. The watchdog samples `ps -eo pgid=,time=` every
`STALL_CHECK_INTERVAL_SECONDS` (default 15s), summed across every process
sharing the spawned child's process group (the `detached: true` group leader
plus any workers it forks, which inherit the same pgid), and treats
`STALL_GRACE_SECONDS` (default 90s) of literally zero increase -- after an
initial `STALL_BOOT_GRACE_SECONDS` (default 20s) startup allowance -- as a
stall rather than a legitimately slow run. A stall exits **125** with a
message prefixed `STALL:`, distinct from the plain ceiling's **124**, so a
caller (or a human) can tell "this needs a bigger timeout" apart from "this
never started and is safe to retry immediately." `STALL_WATCHDOG_DISABLE=1`
bypasses it entirely for a one-off case that needs to. See
`tests/hooks/run-with-timeout.test.sh` for the positive (stalled sleeper,
killed well inside a much larger ceiling), negative (a genuinely CPU-busy
process is never killed), and disable-switch cases.

**Progress is cumulative, and new processes count (#1166).** The sample
keeps each pid's last-seen CPU time after that process exits, and any pid
not seen before counts as progress. The original live-only sum reported
false STALLs on a healthy run: Vitest forks a fresh worker per test file, so
once a heavy file's worker exited, the light workers after it never pushed
the live sum above the earlier peak. That failed `verify-before-push.sh
--regular` 3/3 in a 4-core container while the active worker sat at 97% CPU,
and it may account for some of #1133's "genuine" stalls. A truly hung group
neither accrues CPU nor spawns processes, so the real stall case still fires
(`tests/hooks/run-with-timeout.test.sh` covers both, including a recycling
pool fixture that fails on the old sampler).

Do not "fix" a future stall by only raising the affected script's absolute
ceiling -- that repeats exactly the silent-wait failure mode this watchdog
exists to shorten. If a *legitimate* slow-but-real-CPU-work phase ever needs
more than 90s to show its first tick (unlikely for any current caller, all of
which are pure test/build execution with no slow network/install phase
wrapped inside the timeout), widen `STALL_GRACE_SECONDS` for that call site
rather than disabling the watchdog outright.

### `verify-before-push.sh` retries a STALL automatically (#1133 follow-up)

A STALL's own message already asserts "safe to retry immediately" -- it is a
machine-checked claim (zero CPU progress across the whole process group),
not a guess. Before this, that only meant a human or an agent had to notice
the `STALL:` line in a log tail and re-run `git push` by hand -- observed
directly across concurrent Claude, Codex, and OpenCode agents all hitting
the same host contention and each independently re-running their own push
several times. `run_phase()` in `verify-before-push.sh` now does that retry
itself: on exit **125** specifically, it backs off
`VERIFY_STALL_RETRY_BACKOFF_SECONDS` (default 20) and retries the same
phase, up to `VERIFY_STALL_MAX_RETRIES` times (default 2, so 3 attempts
total) before giving up and propagating the **original** 125 so a caller can
still tell "gave up after repeated stall" from a real failure.

**Only 125 retries.** Exit **124** (a plain timeout -- the work is
genuinely slow, not stalled) and any other non-zero (a real test/build
failure) fail on the first attempt, unretried -- retrying either wastes
time, and retrying a real failure risks silently hiding a flake as "fixed"
instead of reporting it. This is a narrower, more precise version of "safe
to retry" than "any non-zero exit," deliberately: the stall watchdog already
did the hard work of proving *this specific* failure has no legitimate
explanation other than contention.

**Why this is the one place to fix it, not three.** `verify-before-push.sh`
is the single script `.githooks/pre-push` (every agent, via the real git
hook), the Claude Code push-gate hook, and CI's `yarn verify:push --no-mise`
all call -- unlike the Claude-specific PreToolUse wrapper
(`require-green-before-push.sh`), which only Claude Code sessions ever
invoke and which Codex/OpenCode never see at all. Putting the retry inside
`run_phase()` itself means it is agent-framework-agnostic by construction,
the same way the lease/budget mechanism it sits on already is (#1133's own
motivation: Codex's sandbox constraints shaped where that mechanism could
even live). Each attempt is a scheduler job of its own, so the backoff between attempts holds no capacity. A
stalled attempt itself exits fast (the watchdog's own boot + grace window,
not the full phase timeout), so the realistic worst case across 3 attempts
is on the order of a few minutes, not the phase's full timeout multiplied
by the attempt count.

See `tests/hooks/verify-before-push-stall-retry.test.sh` for the full
contract: a stall-then-success retry (overall pass, build still runs); every
attempt stalling exhausts retries and propagates 125 unretried further, never
reaching the build phase; a plain timeout (124) and a real failure both fail
on the first attempt with zero retries; `VERIFY_STALL_MAX_RETRIES=0` disables
retrying entirely; and the build phase's own stall retries independently of
the test phase's (separate attempt counters, proven by an already-passed
test phase remaining at exactly one invocation).

**`run-ai-long-horizon.sh` got the identical treatment**, discovered while
verifying #1122's capture-force AI change hit this exact same host-contention
stall twice in a row on this exact script. Same shape:
`AI_LONG_HORIZON_STALL_MAX_RETRIES` (default 2) /
`AI_LONG_HORIZON_STALL_RETRY_BACKOFF_SECONDS` (default 20), only exit 125
retries, the original exit code propagates once retries are exhausted. This
lives directly in `run-ai-long-horizon.sh` rather than in the shared
`hvl_run_registering_job` it calls into — that also backs
`run-durable-test-suite.sh` and `verify-pr.sh`'s build step, callers with
their own retry needs (or none), so the decision to retry stays with each
specific caller, the same reasoning `verify-before-push.sh`'s own retry logic
above already used to reject putting this in `run-with-timeout.mjs` itself.
See `tests/hooks/run-ai-long-horizon-stall-retry.test.sh` for the same four
scenarios (stall-then-success, retries-exhausted, 124-never-retries,
real-failure-never-retries), built with the identical fake-`node`/`yarn`
fixture technique.

## Hook test cost: budgets and shards

On 2026-12-14 the `hooks` CI job went from about 7 minutes to past its 10-minute limit within a day, and was cancelled
on main and on unrelated branches with `The operation was canceled.` and no failing test. Comparing per-test PASS
timestamps of a 7-minute run (main, 13:30 UTC) with a 9m41s one (main, 22:22 UTC) put 145 of the 150 extra seconds in
one new test. It seeded a lock record by hand with a misspelt field, so the judge fell back to a 10-second grace period
at every step and the test passed, slowly, by a different branch than the one it names. A second test spent 30 of its 33
seconds in cleanup: its holder ran a foreground `sleep 30`, and a shell runs a trap only after its foreground child
exits, so `kill holder; wait holder` sat out the whole sleep. A process a test signals now waits on a registered job
instead (`hvl_run_registering_job sleep 30; wait "$HVL_JOB_PID"`).

- **Grace periods.** For a while every judge audited the records it read and `run.sh` failed a test that seeded one no
  writer produces. #2003 removed the grace periods along with the shell queue, and with them the audit: a record is now
  judged by its pid and start marker alone, at once.
- **Budgets and shards.** No one noticed the growth because nothing measured a hook test's cost until the whole job
  timed out, for everyone. `tests/hooks/time-budgets.txt` gives every test its expected CI seconds;
  `hook-test-budgets.test.sh` fails when a test has none, and when a shard's budgets plus the job overhead exceed 80%
  of `timeout-minutes`, which is deterministic and fails in the PR that adds the cost. On CI, `run.sh` fails a test
  that runs past twice its budget plus 10 s, so the numbers stay true (wall-clock, hence the wide margin and CI-only).
  The job is a matrix split longest-budget-first by `tests/hooks/lib/hook-test-shards.sh` (a pure function of the
  budgets file); source lint, size ceilings and `yarn test:lint-src` run in shard 1 only.
- **Slow machines.** On 2026-12-28 `dev-server.test.sh` passed every scenario but took 42 s against its 40 s limit
  (budget 15, usually 14-16 s), and main's run failed with nothing deployed. The tests beside it took 2 to 5 times as
  long too: the runner was slow, not the test. `run.sh` now times a small fixed job around every test and compares it
  with the fastest sample of the same job (`tests/hooks/lib/machine-speed.sh`). The budgets, and what a test may take on
  a steady runner, are unchanged. A runner that is slow from start to end looks steady and earns nothing.

**Work that grows with the host's load (#2110).** `host-verification-lease-interrupt-every-step.test.sh` reruns a runner
from the start for every boundary it signals, and each run's time is process start-up. Its shims therefore use only
shell builtins, and its scenarios, which share nothing, run side by side.

### Leftover processes (#2085)

On 2026-12-15 the shared 10-core host sat at 0% idle with 42-45% of its CPU in the kernel, and a load average of 35-97,
while sampled processes accounted for under 4 busy cores. The difference was 153 orphaned helpers from
one hook test, aged 2 to 42 hours, each polling `while [ ! -e "$TMPD/release" ]; do sleep
0.1; done`. Scenarios 2 and 5 start one inside `run_bounded`'s `sh -c`, so it is a grandchild of the test: the EXIT
trap's `touch release; wait; rm -rf` returned from `wait` at once and removed the file before the helper's next look.
Every local run left two; CI never saw it because its runners are discarded. Together they started about 1,465
processes a second (one measured at 0.023 cores, so about 3.5 cores in all). Stopping them, with an orphaned headless
Firefox, dropped the one-minute load from 97 to about 10 within four minutes, with the same suites still running.

The fix is the helpers', and the guard is the runner's: every test's processes inherit a marker descriptor
(`HOOK_TEST_MARKER_FD` on `$hook_tmp/.hook-test-marker`), and after the test `lsof -t` (or `/proc/*/fd` without lsof)
lists whoever still holds it. An environment marker was tried first and does not work on macOS: `ps -E` cannot read the
environment of platform binaries such as `/bin/sh` and `/bin/sleep`, which is exactly what the helpers are. Process
groups were not used, because this repository forbids process-group signalling (`verification-scheduler.md`); the guard
stops exactly the pids it lists.

### Run markers: the same guard for every verification run (#2117)

- The hook-test guard covers one runner. The leak it was written for had a twin outside it: an orphaned headless
  Playwright Firefox (parent gone, started by a `test:web-smoke*` run) that ran for 10 days at about one core, and
  `verify:local:status` showed nothing, because it listed only lease records.
- So the two places every verification job starts from register a run and hand the job inherited markers:
  `hvl_run_registering_job` (push gate, durable runs, ai-long, `run-with-capacity-slot.sh`) and
  `scripts/run-playwright.sh`. A process holding a run's marker is that run's wherever it was reparented, which is
  what makes stopping it at the end safe on a shared host and naming it as an orphan deterministic.
- Two markers, because each fails somewhere: Node (libuv) passes no extra descriptor to the processes it spawns, so
  Vitest workers and browsers lose the descriptor; macOS `ps -E` shows no environment for system binaries such as
  `/bin/sleep`, which keep the descriptor. dash accepts only single-digit descriptors, hence 7.
- The owner is the supervisor's real pid (`$(exec sh -c 'echo "$PPID"')`), not `$$`: in a `( ... )` subshell `$$` is
  the script's pid, which outlives a killed subshell supervisor and hid its orphans in the first prototype.
- Status reports orphans and never stops them: a supervisor killed outright may belong to another agent, and the
  decision to stop it stays with a person or the agent that owns it (`verification-scheduler.md`).

### Verification routes: no unadmitted way to load the host (#2085)

The host overload behind #2085 had two halves. Leaked processes were fixed at their choke points (the hook-test guard,
then run markers). The other half is load nobody admitted: an entry point that starts Vitest workers or browsers
without asking the scheduler competes with every admitted suite on the host and makes their timeouts and timings
lie. When the route inventory landed, four routes did that: every `test:web-smoke*` script (Playwright's default is
half the cores in browsers), `perf:report` (wall-clock timings measured beside other suites), `test:profile:default`
(the whole suite on every worker) and `test:arena`. All four are now scheduler jobs.

A rule saying "ask first" was not enough: a new script would not know it exists. So the routes are an inventory,
like the shard map: `scripts/check-verification-routes.mjs` discovers every entry point that starts Vitest or a browser
from the code itself and fails one that is not listed with an admission. The admission is a closed set, and the
machine-checkable ones need their evidence in code, not comments: one early classification matched only a file name in
a copy list, which is why comments and incidental mentions do not count. There is no
"unadmitted" admission and no baseline: every route found was admitted in the same change, so there is nothing to
ratchet. The ones a reviewer judges (`focused`, `bounded`, `diagnostic`) say their size in `reason`.

`scripts/run-with-capacity-slot.sh` exists for a heavyweight command that is not a suite of its own. It runs
the command as one `heavy` scheduler job and as a registered run, so its leftovers are stopped too.

## Launching and stopping runs on a shared host

Claude, Codex and Antigravity agents run on this one machine **at the same time**, in different
worktrees, executing the same scripts. Two rules follow, both enforced mechanically:

**1. Never select a process by name or by process group.** `pkill -f run-ai-long-horizon.sh`
(or `killall`, `kill $(pgrep …)`, `… | xargs kill`, `kill -- -PGID`) terminates *every* agent's
matching run. It killed another agent's multi-hour `ai-long` run in a different worktree. Stop only
a specific numeric pid you started. `.claude/hooks/block-pattern-kill.sh` (PreToolUse, `Bash`)
blocks these forms with exit 2 and points at the safe command. `tests/hooks/block-pattern-kill.test.sh` covers block, allow, and the
"merely mentions pkill in a commit/PR message" case.

**2. Launch and stop through the repo scripts**, which act only on this worktree's own recorded state:

| Command | What it does |
|---|---|
| `yarn verify:launch <scope> [--wait] [--allow-dirty] [--force] [--max-mine N]` (`scripts/launch-local-verification.sh`) | **Reuses a passing durable result for this exact clean HEAD** instead of launching an identical run — it prints `Reusing durable <scope> evidence for <head> (passed at <completed_at>); pass --force to re-run.` and exits 0 (`--wait` included); `--force` re-runs anyway; only `passed` reuses (`failed`, `mismatched`, `abandoned`, `none` and any dirty tree launch as before). Then prints the host snapshot (who else is running/queued) first; refuses a duplicate of the same scope in this worktree and a pile-on beyond `--max-mine` (default 2); refuses a dirty tree unless `--allow-dirty` (durable evidence is only valid for the exact tree it ran on — never edit files while a run is in progress); starts the run **detached in its own session** (`setsid`, or `perl POSIX::setsid` on macOS) so it survives the launching tool call — a plain `&` dies with the caller's process group and silently loses the run; logs to `.verification/launch-<scope>.log`, pid in `.verification/launch-<scope>.pid`. `--wait` blocks and exits 0 only if the durable result is `passed`. It queues like every other run (host capacity, ai-long singleton). |
| `yarn verify:stop <scope>… \| --all [--dry-run] [--grace N]` (`scripts/stop-local-verification.sh`) | Stops **only** runs recorded in this worktree's `.verification/<scope>-suite.running` / `.job-pid`. A recorded pid is trusted only if the record's `worktree=` is this worktree (physical-path compare), the pid is live, and its command line is that scope's durable-run supervisor (guards pid reuse). It sends SIGTERM to the supervisor — whose own trap tears the job tree down, releases the lease/slot and records `cancelled` — and only escalates (TERM, then KILL) against the explicit recorded tree, walked by parent/child descent (`hvl_job_tree_pids`), never by name, never by process group. |

Scopes: `full`, `ai-long`, `ai-playability`, `perf` (the four durable scopes). To find out what else
is on the box use `yarn verify:local:status`; those rows belong to other agents and are never yours
to stop. `tests/hooks/launch-local-verification.test.sh` and
`tests/hooks/stop-local-verification.test.sh` are the contract — the stop test keeps a same-named
"sibling agent" run alive in a second worktree in every scenario, and asserts the scripts contain no
`pkill`/`killall`/`pgrep` and no negative-pid kill. Do not add a name-based or process-group
signal to either script (see "Job-tree ownership" above for the CI-runner incident that
process-group signalling already caused once).

Agents whose tool runner has a background mode (Claude's `run_in_background`) may use it for the
durable commands directly; `verify:launch` exists for agents that do not, and for the guard
rails above.

## Dev servers (#1564)

Two problems, one owner. The browser-pane preview (`preview_start {name}`) runs `yarn dev` in the folder the session was
**launched** in, so an agent that then entered a worktree previewed the wrong code ("Unknown scenario", stale art). And a
hand-started background `yarn dev` records nothing, so it was stopped only by whoever remembered its pid, which agents
routinely did not (a forgotten server also keeps game audio playing on a shared host).

`scripts/dev-server.sh start|stop|status|reap` is the single owner:

| Command | What it does |
|---|---|
| `start` | Serves **this** worktree (the repository top level of the current directory) with `yarn dev --strictPort` on a deterministic per-worktree port (5200 + path hash, skipping a port something else or another record holds). Prints the URL, worktree and branch, and the `preview_start {url}` to use. A second `start` reuses the live server. |
| `stop` | Stops this worktree's server by its recorded pid, then its job tree (`hvl_job_tree_pids`); refuses a record that names another worktree. Safe to repeat. |
| `status` | Every dev server on the host: `LIVE` / `EXPIRED` / `ORPHAN` (worktree gone) / `DEAD`, port, age, time left, branch, worktree. |
| `reap` | Stops servers whose worktree is gone or whose lifetime elapsed, and drops dead records (stopping their orphaned server). Never touches a live in-date server. |

**A forgotten server stops itself.** Each server runs under a detached supervisor that records itself in the host registry
(`<host scope dir>/dev-servers/<worktree hash>/record`) and ends the server when any of these happens: `stop`; the lifetime
(`DEV_SERVER_TTL_SECONDS`, default 7200) elapses; the worktree directory disappears; the server process exits. Two hooks add
to that, neither of which can block a session: `dev-server-lifecycle.sh end` (`SessionEnd`) stops the session worktree's
server, and `dev-server-lifecycle.sh start` (`SessionStart`) reaps servers left by earlier or crashed sessions.
`block-raw-dev-server.sh` (`PreToolUse`, `Bash`) refuses `yarn dev` / `yarn vite` / `npx vite` / `vite` and points at the
script. Open the page with the preview's **`url`** form: `preview_start {url: http://localhost:<port>/conquestoria/}`; stop it
with `stop` as soon as you are done (audio keeps playing otherwise).

**A stop that could not see the tree (December 2026).** A Vite server ran for eight days although `start` had printed "did
not answer within 60s; stopped it". It was started inside an agent sandbox. macOS sandboxes refuse to execute `ps` (it is
setuid), `hvl_job_tree_pids` read that as "no descendants", so only the top `sh` was signalled, Vite was orphaned, and the
record was deleted; the lifetime limit failed the same way. The walk now falls back to `pgrep -P`, and when processes cannot
be listed at all `start`, `stop` and `reap` refuse instead of guessing. `dev-server-whole-tree.test.sh` pins it.

Rules that keep it safe on a shared host: the script never selects a process by name or process group, only recorded
pids walked by parent/child descent (the same primitive as `stop-local-verification.sh`); `status` shows other agents'
servers but `reap` removes them only when their worktree is gone or the lifetime elapsed. `tests/hooks/dev-server.test.sh`
(start/reuse/stop, lifetime, exit, worktree removal, ports, reap, foreign record, structural guard),
`dev-server-lifecycle.test.sh` and `block-raw-dev-server.test.sh` are the contract. Vite's browser module cache can serve
a stale module after you edit a scenario or catalog: reload the page with a new `?v=N`.

**Every registered hook script must be executable** (`tests/hooks/hook-scripts-executable.test.sh`): a hook whose
script lost its executable bit fails with "permission denied", which Claude Code treats as a non-blocking error, so its
guard silently stops working. `block-pattern-kill.sh` was committed `100644` and did exactly that until #1564.

## PR bodies

`gh pr create` needs a body file; agents used to improvise one in random locations outside the
repo, each a fresh permission prompt (or a refused write). **Every PR body lives in one directory:
`/tmp/pr-bodies/<name>.md`** (override with `PR_BODY_DIR`), managed by `scripts/pr-body.sh`
(`yarn pr-body …`):

```bash
./scripts/pr-body.sh new issue-871 --issue 871   # seed a template, prints /tmp/pr-bodies/issue-871.md
# ...edit that file with your editor tool, OR: ./scripts/pr-body.sh write issue-871  (body on stdin)
./scripts/pr-body.sh check  issue-871            # non-empty, no TODO(pr-body), has "## Summary"
./scripts/pr-body.sh create issue-871 --title "feat(x): y (#871)" --base main
./scripts/pr-body.sh update 1190 issue-871       # gh pr edit --body-file
```

Names are validated (no separators, `..`, leading dots), the directory must be a real directory you
own (a symlink is refused), and nothing touches a path outside it — so allowing the directory does
not widen what an agent can write. `check` prints every "Closes/Fixes/Resolves #N" line as a
reminder that merging will close those issues (never write one for a follow-up MR's issue).
Set
`PR_BODY_FOOTER` to have `create`/`update` append an attribution line (to a temporary copy, once).
`clean --days N` removes old bodies from that directory only.

**Permissions.** The project `.claude/settings.json` already allows `Read/Write/Edit` on
`//tmp/pr-bodies/**` (and the macOS `//private/tmp/pr-bodies/**` spelling) and the three scripts. To
allow it everywhere (all projects, all agents), add the same to your **global** config — the repo
deliberately does not edit user-level settings:

```jsonc
// ~/.claude/settings.json
{ "permissions": { "allow": [
  "Read(//tmp/pr-bodies/**)", "Write(//tmp/pr-bodies/**)", "Edit(//tmp/pr-bodies/**)",
  "Read(//private/tmp/pr-bodies/**)", "Write(//private/tmp/pr-bodies/**)", "Edit(//private/tmp/pr-bodies/**)"
] } }
```

## Task dispatcher (`scripts/dev.sh`), `scripts/sync-main.sh` and `scripts/push-branch.sh` (#1256, #1260)

`./scripts/dev.sh <task> [test paths]` is a **narrow** dispatcher: a closed task table (`build`,
`typecheck`, `test <paths>`, `test-all`, `test-regular`, `hooks`, `install`, `setup-hooks`, `verify-pr`,
`verify-pr-status`, `verify-status`, `durable`, `durable-status`, `ai-playability`, `ai-long`, `web-smoke`,
`docs-lifecycle`, `verify-impact`, `yarn-parity`, `maintainability-check|report|baseline`, plus the read-only `log <task> [N]`), each a hard-coded argv through
`scripts/run-with-mise.sh`. It exists so an approval layer can trust *one* script by name.

**Why `run-with-mise.sh` is intentionally not the trusted script.** It ends in `mise exec -- "$@"`, so
trusting it would also trust `run-with-mise.sh gh pr merge 5`, `… git push origin main` and `… node <any
file an agent wrote>`. `dev.sh` can only run its table; it contains no `eval`, no `sh -c`, no `"$@"` in
command position, no `git`/`gh`/`rm`/`kill*`. Do not add a task for dependency changes, `node -e`, `npx`,
git, gh, deletion, process signalling (`verify:stop`) or release; those stay human-approved on purpose.

**Constraints that shaped the design** (an approval layer, the since-retired OpenCode auto-approval plugin, ran a
trusted script unprompted only when all held): the command is exactly `./scripts/dev.sh` + arguments
with no shell composition (`;`, `&&`, `>`, `$VAR`, backticks, `cd … &&`, `VAR=x`; the only pipes accepted, from plugin
v0.3.2, are a closed set of read-only output filters — `tail`, `head`, `grep`, `wc -l`, optional `2>&1` — which are
judged as if absent); every argument matches
`^[A-Za-z0-9_@+][A-Za-z0-9._/@+-]*$` and is an in-worktree path-like token (no `..`, absolute path, `~`, glob,
secret-like name); and nothing under `scripts/` differs from `HEAD`. Hence: hyphenated task names (no
colons), no flags, and output captured by the script itself — `.verification/logs/<task>.log`, a
`== dev.sh <task> exit=<N> log=… ==` header and the last 60 lines — so the caller's `| tail` is unnecessary.

`validate_test_path` is the single legality source for `test`: the argument regex, no `..`, no hidden
component (`.env`), under `tests/`, exists, not a symlink and resolves inside `tests/`, a file ends
`.test.ts`/`.test.tsx`. A refusal exits 2 naming the rule; nothing reaches the wrapper. Adding a task means
a `case` arm in `is_task` and `execute`, a usage line, and a row in `tests/hooks/dev-dispatcher.test.sh`'s
table (the test fails if usage and table disagree).

**`scripts/sync-main.sh`** is the same idea for routine rebasing: no arguments, only `git fetch origin main`
and `git rebase origin/main`, refuses `main`/detached/dirty/already-rebasing, leaves a conflict for the agent
to resolve (`git add -- <paths>`, `GIT_EDITOR=true git rebase --continue`, never `--skip`). Claude's project
settings and Codex's user-level rules (outside this repo; they already allow `git rebase`) allow it without a
prompt. `tests/hooks/sync-main.test.sh` runs it against a real bare-repo fixture and has the same structural guard.

**`scripts/push-branch.sh` (#1260)** publishes the rebased branch, so the rebase workflow does not stop at an
approval prompt. No arguments; it pushes only `HEAD:refs/heads/<current branch>` to `origin`, refuses
`main`/`master`, detached HEAD, a rebase in progress, and a branch that does not contain the latest
`origin/main` (run `sync-main.sh` first). New branch and fast-forward are plain pushes. A diverged (rebased)
branch uses `--force-with-lease=refs/heads/<branch>:<sha>` **pinned to the remote tip this clone last saw**
(`refs/remotes/origin/<branch>`), and only after `git ls-remote` confirms the remote still has exactly that
tip; if another agent pushed since, or this clone has no record of the remote branch, it refuses and tells you
to fetch and inspect. It never deletes, tags, mirrors, uses a bare force, passes `--no-verify` (the pre-push
verification still runs) or pushes another ref. The *lease is the safety*, so a lease must never be widened to
an unpinned `--force-with-lease`. Raw `git push --force*` stays denied/asking in every agent.
`tests/hooks/push-branch.test.sh` covers first/fast-forward/no-op/rebased pushes, every refusal (stale base,
main, detached, rebase in progress, remote moved, no last-seen tip) against a real bare-repo fixture, plus the
structural guard.

## Worktree command-runner contract

`scripts/run-with-mise.sh` executes all project behavior from the active
worktree: its `package.json`, generated PnP map, scripts, Vite/Vitest
configuration, sources, hooks, and output paths. A PnP map is generated from a
specific lockfile, so never borrow another checkout's `.pnp.cjs` or re-execute
another checkout's wrapper. Yarn's own download cache may be shared safely.

Do not manually duplicate a package script in the wrapper; put multi-step
package behavior in one active project script instead. `yarn install` also runs
from the active worktree so it produces that worktree's PnP map. Keep focused
test filters root-relative (`tests/foo.test.ts`) and cover this contract in
`tests/hooks/run-with-mise-worktree.test.sh` whenever the adapter changes.

The local macOS run task (`mise run macos:run` → `scripts/build-run-macos-app.sh`)
is a human entry point rather than an agent wrapper call, so it provisions
itself: it runs `yarn install --immutable` and then `tauri:build:mac-app`, both
through `scripts/run-with-mise.sh`, so the active-worktree rules above apply to
it too. Without that step a checkout whose `.pnp.cjs` predates `package.json`
fails inside `tsc` with a "cannot find module" that says nothing about the app —
which is exactly how a checkout installed before #1459 reported a missing
`@axe-core/playwright` from `mise run macos:run`. `--immutable` is deliberate: a
genuine manifest/lockfile disagreement stays a loud, reviewable failure instead
of silently rewriting `yarn.lock`, while a merely out-of-date map relinks in
well under a second. `tests/hooks/build-run-macos-app.test.sh` pins the order,
the wrapper routing, that a failed install aborts before the build, and that
`--no-open` never launches the bundle.

## Yarn version parity (#1460)

`package.json` (`packageManager`), `mise.toml` (`[tools] yarn`) and `.yarnrc.yml` (`yarnPath` →
the checked-in `.yarn/releases/yarn-<version>.cjs`) are three independent statements of the Yarn
version the project runs. When they disagreed (`packageManager`/mise at 4.17.0 while `yarnPath`
executed the checked-in 4.13.0), local runs, Corepack and CI could diverge silently. The canonical
version is the one all three name — currently 4.17.0 — and the checked-in artifact is the official
Yarn release for that version, so an offline checkout still runs the pinned CLI.

`scripts/check-yarn-version-parity.mjs` reads those files only (no network, no lockfile writes) and
fails when they disagree, when a configured `yarnPath` release is missing on disk, or when a version
cannot be parsed. `tests/hooks/yarn-version-parity.test.sh` proves the real tree passes and that each
mismatch fails; the hooks CI job runs the script directly before installing dependencies, and
`./scripts/dev.sh yarn-parity` runs it locally. Bump all three together, refresh the checked-in
artifact, and reinstall once so the lockfile's `__metadata.version` matches the CLI that wrote it
(4.17.0 writes format 10).

## Peer dependency requirements

Yarn PnP provides a peer dependency from the package that *requests* it. For a root dependency that
requester is the workspace root, so the root `package.json` must declare the peer itself; a peer that
is only installed transitively does not count. `@axe-core/playwright` declared `playwright-core`
(`>= 1.0.0`) while the project only got it through `@playwright/test` → `playwright` (#1459), so every
`yarn install` reported `YN0002`/`YN0086` and the macOS run task echoed it on every build.

Declare such a peer in `devDependencies` **pinned to the exact version the requesting toolchain
already installed** (`playwright-core: "1.63.0"` alongside `@playwright/test`, whose `playwright`
depends on `playwright-core` at an exact version). A range such as `^1.63.0` resolves to the newest
matching release and adds a second 13 MiB copy of `playwright-core` next to the one Playwright
actually uses. When `@playwright/test` is bumped, move the pin with it in the same change.

`tests/hooks/yarn-install-clean.test.sh` runs `yarn install --immutable` on the real tree and fails
on any `YN0002`/`YN0086`, so an unprovided peer is a hook failure rather than a warning every build
prints. It deliberately asserts the install output instead of reimplementing Yarn's resolver: what
must stay true is that installing this project reports no unmet peer, for any dependency.

## Local selections and CI shards (#608, #1075)

Local selection keeps push feedback practical; CI sharding keeps complete merge coverage balanced. They are independent: a test in `intensive-simulations` still belongs to exactly one CI shard, and a regular test may land in either shard. `scripts/run-tests-by-local-tier.sh` owns local selection; `scripts/ci-test-shards.json` is the checked-in CI contract. Vitest discovers beneath `test.dir = tests`, so local focused filters stay root-relative. `tests/scripts/local-test-tier-selection.test.ts` proves the local selections are disjoint and exhaustive; `tests/scripts/ci-test-shard-selection.test.ts` proves the CI assignment is disjoint, exhaustive, and current against real discovery.

| Test kind | Location | Local selection | CI selection |
| --- | --- | --- | --- |
| Production unit, system, renderer, or UI test | Mirrored `tests/<domain>/` path | `regular` unless expensive | Exactly one balanced shard |
| Multi-city, multi-era, multi-seed, or long-running simulation | Mirrored domain path; use `tests/simulation/long-horizon/` only when intentionally explicit-run | `intensive-simulations` | Exactly one balanced shard when default-discovered |
| Browser test | `tests/e2e/` | Browser command | Existing browser job; never a Vitest shard |
| Tooling script | `tests/scripts/` | `regular` unless expensive | Exactly one balanced shard |
| Shell hook or workflow contract | `tests/hooks/` | `yarn test:hooks` plus a targeted check | Hooks job; a Vitest contract test also belongs in one shard |

- `yarn test:regular` (`run-tests-by-local-tier.sh regular`) excludes the `SLOW_TEST_FILES` implementation list. This is the local pre-push selection.
- `yarn test:intensive-simulations` runs only that list, or one supplied root-relative focused file without unioning it with the whole list.
- `yarn test:manifest`, `test:manifest:regular`, and `test:manifest:intensive-simulations` print real local manifests without executing bodies.
- `yarn test:ci:shard-a`, `test:ci:shard-b`, `test:ci:shard-c`, and `test:ci:shard-d` run the checked-in complete-suite assignments. `test:manifest:ci:shard-a`, `test:manifest:ci:shard-b`, `test:manifest:ci:shard-c`, and `test:manifest:ci:shard-d` print their exact lists. CI must use these package scripts rather than duplicate paths in workflow YAML.
- `yarn test` remains complete and unchanged. CI's four explicit shard jobs, not the local selection, are the required full-suite merge gate.

**When adding, removing, or renaming a default-discovered Vitest test:** first place it by the table above and add an explicit headroom-sized timeout if it is expensive. Then run `yarn test:profile:default`, `yarn test:ci-shards:allocate` (which must pass all four explicit shard names), and `yarn vitest run tests/scripts/ci-test-shard-selection.test.ts`. Commit the regenerated `scripts/ci-test-shards.json`; the runner rejects an unassigned, duplicate, stale, or non-default entry. The profile data is a starting allocation only: use uploaded CI JSON reporter artifacts and the three-run measurement protocol before treating a rebalance as successful. When one measured shard alone is critical, retain every noncritical assignment byte-for-byte and use its successful retained reporter JSON plus `--fixed-shard-manifest` / `--fixed-shards` to divide only that shard with a new companion; do not split file counts, raise timeouts, or weaken tests. For the #1075 B/D topology, A/C are fixed and only B/D are allocatable.

## CI-only jobs and the push gate's scope (#2126)

#2085 left three questions open: which local jobs should run only on GitHub CI, and whether the push gate should
run only what a change touches. They were answered from measurements on 2026-12-19, after the #2085 fixes had been
in place for several days.

**CI record.** Every job of every `deploy.yml` pull-request run from 2026-12-10 to 2026-12-19: 190 runs covering the
last 100 merged PRs, 2,781 job results, each failure's log read.

| Job | Failures | Cause |
| --- | --- | --- |
| test-suite shards a-d | 2 (shard c) | `start-viability`'s oracle test on Vitest's 5 s default; the test budget ledger (#2109) covers that class now |
| hooks | 9 | Linux-only cost (#2122's `/proc` scan), CI-only steps (full source lint, the strict-index ratchet, lint-rule tests), and new tests that met CI's environment first |
| web-smoke | 5 | 3 real regressions (an empty HUD, `import.meta` outside a module, an undefined `unitSvg`), 1 failed browser install |
| web-build, tauri-frontend-build | 1 each | the same type error, which the local build catches |
| security-analysis, pirate-audio-reproducibility, tauri-macos-build | 0 | |

No Vitest shard failed for a real reason while the local regular selection passed.

**Local cost** (the supervisor's history, 2026-12-17 to 19): the production build 15 s wall and 24 CPU-s
(28 runs); the regular selection 278 s and 741 CPU-s (6 runs); the full suite 346 s and 824 CPU-s (32 runs). The
26 intensive simulation files are 446 s of the suite's 726 s per-file time in the CI profile. A passing local
`web-smoke` took 2.7-3.8 min of the exclusive browser slot.

**Decisions.**
- *CI-only:* the intensive simulations, `web-smoke`, `security-analysis`, `pirate-audio-reproducibility` and
  `tauri-macos-build`. This was already true in practice; it is now recorded, with each job's cost, local cover and
  record, and tested. `web-smoke` is the one with real escapes: three round trips of about 8 min in 190 runs, against
  3-4 min of the browser slot on every push that touches the UI.
- *No hosted macOS build (2026-12-22, the owner's decision).* `tauri-macos-build` was dropped. In the last 150 CI runs it
  succeeded 18 times, never failed a build, and got no machine from GitHub 10 times; each of those waited 15 minutes and
  turned the run red. `verify:impact` asks for `./scripts/dev.sh macos-app` instead. A build takes six
  minutes and 2 GB, so it runs once per set of packaging inputs per machine and always deletes its output.
- *The push gate does not shrink further.* The regular selection costs about 2% of the host's daily CPU at the
  current push rate (about 21 PR pushes a day, 741 CPU-s each, on 10 cores), the overload #2085 measured came from leaked processes and runs that never waited for a slot (both
  closed), and with it in place no real regression reached CI's shards. A narrower gate's escape rate is not
  measured, so shrinking would trade a known zero for an unknown. #2148 already narrows a clean TypeScript-only
  change to its mirrors and importers when every candidate is assigned to a required shard. Revisit when push latency,
  not host load, is the complaint, and measure first how often the narrowed selection misses a failure the regular
  selection catches.
- *The production build stays in the gate:* 15 s, and it type-checks the class of error behind the one
  web-build failure.

## Vitest cache config

Vite and Vitest caches are writable state, so they stay in the active
worktree's ignored `.vite/` directory. The wrapper exports a test cache path
for each worktree; the Vite config uses separate test and non-test cache
subdirectories. Do not redirect a linked worktree to another worktree's cache.

Cache reuse does not remove esbuild's TypeScript transform cost. That cost is
proportional to suite size and worker count and is inherent to each run.

## Heavy tests need a measured, headroom-sized timeout (#608, #2085)

The rule lives in `.claude/rules/test-selection.md`. The #608 history follows the #2085 finding below.

**Why heavy is now decided by measurement (#2085, December 2026).** In one week, five commits sized a timeout by hand
for one or two tests each, every time after the test had failed someone else's push on a loaded host
(`turn-round-replay`, `start-viability`, `basic-ai-worker-roads`, `start-placement-system`, the sprite pipeline). None
of them was the shape `heavy-sim-scan.ts` looks for (a `for` loop of 15+ turns over a named entry point): one played 8
rounds twice, one built 12 medium maps, one ran AI turns through a helper, one built 8 Earth maps. Cost is turns times
the cost of a turn, and that varies a hundredfold, so a syntactic scan cannot find the class. A full-suite profile
(18,732 tests at load 14-67 on 10 cores) found 105 tests on the 5 s default above `simTimeout`'s 6x-of-solo line and 34
tests whose declared budget was under 3x their profiled time, including tests that used up to 85% of the default.
Several were slow for a reason that had nothing to do with their subject: `type-leaf-ownership` re-read `src/` and
rebuilt the import graph once per guarded leaf (seven times), and the city-districts icon test built a fresh JSDOM per
catalog building.

The guard therefore splits measurement from enforcement. Measuring is a profile run, done in the step that already
re-profiles for CI shard allocation, so its data is refreshed whenever a test file is added. Enforcing is a comparison
of the ledger with the timeout Vitest itself resolved for each test (`task.timeout`: a literal, `simTimeout(…)`, a
describe option, all the same), made after every file. That comparison involves no clock, so the guard is
deterministic: it cannot become the next flaky test, which a CPU-time or wall-clock threshold would. The ledger names
tests by key and fails when a listed test disappears, so renaming a heavy test cannot quietly take it out of the guard.
The headroom is 3x the profiled time because a full-suite profile already runs about twice as slow as a solo run;
`simTimeout`'s 6x-of-solo and this 3x-of-profile describe the same budget, and the guard suggests the `simTimeout`
argument that satisfies it. Work moved into a `beforeAll` escapes the per-test profile, so shared expensive inputs are
built lazily inside the first test that needs them instead.

This dev machine routinely runs several Claude Code worktree agents in parallel (verified: 200+
worktree directories exist; a live agent was directly observed running the same test files
concurrently during the #608 investigation), each invoking `yarn test` independently and each
defaulting to vitest's own multi-worker sizing. That oversubscribes the machine's CPU whenever
2-3 agents' test runs overlap, and it is not something a single repo-side config change can fully
eliminate (`vite.config.ts`'s local 25% worker budget caps one process but
cannot stop several manually overridden processes from adding up).

Most of this suite is fine regardless, because most tests are cheap unit tests that finish in
milliseconds even under contention. The failure mode is specific to a growing minority of tests
that simulate real work — multi-city, multi-era, or multi-seed economic/AI projections
(`pacing-reference-economy.test.ts`, `pacing-production-budget.test.ts`,
`world-pressure-fairness.test.ts` are the current examples) — left on vitest's implicit 5s
default. Only ~20 of the ~410 test files in this repo set an explicit timeout; everything else
inherits that default, which assumes a quiet, uncontended machine and a cheap unit test. A new
simulation-style test that forgets to override it will pass in isolation and then intermittently
fail the moment a second agent's test run overlaps it — indistinguishable from a real regression
until someone re-runs it alone.

**Mechanism (since the #420 follow-up arc).** Hand-picked "about 2x what I saw locally" timeouts failed
the first time a host was busy (the same flake was fixed by hand in #608, #1133 and again after
`domination-ai-campaign` went from 54 s to 118-152 s on CI). Size a heavy test with
`simTimeout(soloWorstCaseMs)` from `tests/helpers/sim-timeout.ts`: one documented factor (6x the solo worst
case, floor 15 s; the worst observed CI/loaded-host slowdown is ~3.3x). `tests/scripts/heavy-sim-timeouts.test.ts`
fails for any test that loops over 15+ turns/rounds of a simulation entry point on the 5 s default, so the shape
cannot come back silently. A test whose work length depends on the game's economy (`domination-ai-campaign`: 21
rounds, or 55 with one food row changed) bounds the work by rounds and fails with an explanation when the
trajectory moves, rather than surfacing as a timeout.

**When adding a test that simulates multiple cities/eras/seeds, builds a full timeline, or
otherwise does real computational work rather than asserting against a small fixture:**

- [ ] Set an explicit `it(name, fn, timeoutMs)` (or `{ timeout }` options object) — never rely on
      the 5s default for this class of test.
- [ ] Measure the test's actual duration under realistic local contention (run it while at least
      one other `yarn test`/`vitest` process is active elsewhere), not just a solo run — a solo
      timing will understate the real worst case.
- [ ] Size the timeout at roughly 2x the worst observed duration, not the solo duration. This
      repo's existing widened timeouts follow that ratio (e.g. `world-pressure-fairness.test.ts`
      observed 462.7s under heavy contention → set to 600s; `pacing-reference-economy.test.ts`'s
      four tests observed 11-42s → set to 45s/60s/75s/150s respectively).
- [ ] Leave a one-line comment at the timeout citing the observed duration and referencing #608,
      so a future reader doesn't "fix" the number back down to something that looks tighter but
      reintroduces the flake.
- [ ] Do not just raise the global vitest default instead of setting per-test timeouts — that
      would mask a real hang in an actual cheap unit test for the other ~390 files.

## Worktree setup: trust mise before the first push

Every new worktree has its own `mise.toml`. The `run-with-mise-worktree.test.sh` smoke test will fail with `mise ERROR Config files ... are not trusted` until you run:

```bash
mise trust /path/to/worktree/mise.toml
```

Run this immediately after creating a worktree, before the first push attempt. The `EnterWorktree` tool does not do this automatically.
