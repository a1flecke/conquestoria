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

`scripts/check-agent-policy-parity.mjs` (run by `tests/hooks/agent-policy-parity.test.sh` in `yarn test:hooks`) is a small, literal contradiction detector across the agent-facing surfaces: `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.claude/rules/*.md`, `.agents/rules/*.md`, `.agents/skills/**/*.md`, `.opencode/opencode.jsonc`, and `.opencode/commands/*.md`. It is **not** a prose linter and does not require the files to be identical — `CLAUDE.md` + `.claude/rules/*.md` are canonical policy, `AGENTS.md` is tool-neutral workflow guidance, `GEMINI.md` + `.agents/**` is Antigravity/Gemini onboarding, and `.opencode/*` is OpenCode config. It fails only when their shared command/invariant semantics disagree.

Declared rules, each with a failing fixture in `tests/hooks/agent-policy-parity.test.sh`:

- `no-mise-activate` — no surface may present `eval "$(mise activate …)"` as the way to run commands; state it as a prohibition, or use `scripts/run-with-mise.sh`.
- `wrapper-required` — commands shown in fenced code blocks use the mise wrapper.
- `scripts-exist` — referenced `scripts/<file>` paths and `yarn <script>` names exist.
- `no-pattern-kill` — no instruction to `pkill`/`killall`/`kill $(pgrep …)` (prohibitions and OpenCode `deny` rules are allowed).
- `canonical-list` — `AGENTS.md` names `CLAUDE.md` + `.claude/rules/` as canonical, and every `.claude/rules/*.md` file is listed in `CLAUDE.md` → `## Rules Index`.
- `required-gates-defer-to-impact` (#1362) — prose must not itself require a command that `scripts/data/verification-impact.json` gates (non-baseline evidence or an optional diagnostic) unless the paragraph points at `yarn verify:impact`. The map decides what is required; prose explains why. `verify:impact` also validates the map as a contract: every non-baseline evidence entry is required by some rule, every durable runner carries its `:status` readback (so a same-`HEAD` proof is read, not re-run), and every policy surface or section a rule/diagnostic cites still exists.

**Add a rule** by appending one entry to `RULES` in the script (`id` + `check`), adding a failing fixture to the hook test, and setting `scope: 'repo'` when the rule is repo-wide rather than per-file. Code is authoritative for the exact checks; do not duplicate the rule table in prose.

## Pre-push gate: what it runs and how long it takes

`require-green-before-push.sh` fires only for `git push`, `gh pr create`, and `gh pr merge` — not for `git commit`. It delegates to `scripts/verify-before-push.sh`, which runs `yarn test`, then `yarn build` — **sequentially**, not in parallel (each `run_phase` call blocks before the next line runs).

**Plain `git push` defers to the real `.githooks/pre-push` hook when it is wired (#1133).** Before invoking the verifier itself, the Claude hook checks whether this worktree's `core.hooksPath` resolves to `.githooks` and `.githooks/pre-push` is executable; if so it exits 0 immediately and lets the actual Git hook own verification, so a clean push doesn't pay for the regular test+build gate twice. This only applies to a literal `git push` — `gh pr create`/`gh pr merge` never trigger a git pre-push hook, so those always run the verifier here. If hooks aren't correctly wired (the `#608` worktree regression this repo already guards against), the Claude hook falls through to running `verify-before-push.sh --regular` itself, unchanged from before. Because that fallback path is still live, the hook's own `.claude/settings.json` `timeout` must stay at or above the `1800s` budget below — it must never be shorter than the verification it is meant to govern.

- **Local gate** (the real `.githooks/pre-push` hook, and this Claude Code hook): both call `verify-before-push.sh --regular`, which runs `yarn test:regular` — the local regular selection only, see "Local selections and CI shards" below. **Since #1166 it first checks for a `yarn verify:pr` proof** (build + full suite) for this exact clean `HEAD`; when one exists it skips the redundant regular suite and build entirely. It runs in the reserved foreground capacity lane otherwise. See "Capacity lanes, collision locks, and proof reuse (#1166)" below.
- **CI** (`yarn verify:push`, `test-suite-shard-a`, `test-suite-shard-b`, `test-suite-shard-c`, `test-suite-shard-d`, and `merge-gate` in `.github/workflows/deploy.yml`): runs the complete default Vitest suite exactly once across four explicit shards. `merge-gate` requires all four results, so neither the local selection nor a skipped expensive simulation can weaken merge coverage.

**Set Bash tool timeout to match the command, not the hook:**
- `git commit` — **30 000 ms**. No hook runs tests; the commit itself takes < 1s.
- `git push` / `gh pr create` / `gh pr merge` — allow **1 800 000 ms** for the local `--regular` gate (raised from 240 000ms — see "`verify-before-push.sh` retries a STALL automatically" above: a stalled attempt now backs off and retries up to `VERIFY_STALL_MAX_RETRIES` times before giving up, and a smaller external timeout would kill the *hook itself* mid-retry, which per Claude Code's own documented behavior lets the tool call through WITHOUT completing verification — worse than the stall it was retrying around). A 120-second tool window can interrupt its detached timeout child and leave Vitest workers behind. If you've changed an intensive-simulations file, first run `yarn test:intensive-simulations` or a targeted `yarn vitest run <file>` as its own step before pushing. If your own Bash tool call itself times out before the command finishes, it is moved to the background automatically rather than killed — this is expected on a stall-retry and not a failure; wait for it rather than re-issuing the same push.
- A 360 000 ms timeout on `git commit` papers over the wrong symptom. Match the timeout to what the command actually does.

**The gate verifies the session's worktree, not `CLAUDE_PROJECT_DIR`.** The harness runs the hook with `CLAUDE_PROJECT_DIR` set to the main checkout even when the session works in a linked worktree. The hook therefore resolves the payload's `cwd` to its git toplevel (if it holds `scripts/verify-before-push.sh`) and verifies that tree; a leading `cd <dir> &&` in the command still wins, and a `cwd` without a verifier falls back to `CLAUDE_PROJECT_DIR`. Verifying the main checkout gated the wrong commit and tripped on every sibling worktree nested under `.claude/worktrees/` (`docs-lifecycle` now skips that directory). Note the hook *script* itself is still read from `$CLAUDE_PROJECT_DIR/.claude/hooks/`, so keep the main checkout up to date for a change to it to take effect. Pinned by `tests/hooks/require-green-before-push.test.sh` and `tests/hooks/docs-lifecycle.test.sh`.

## Concurrent local verification

Local coordination separates three different concerns (#1166) -- keep them
separate when changing anything below:

1. **Collision locks** (mutexes) only where overlap is semantically invalid:
   the publication lease (one push/PR verification at a time), the ai-long
   singleton, and the worktree-local durable lock.
2. **Host capacity** (counting semaphores) bounds concurrent heavyweight
   Vitest runs. `yarn test`, `test:regular` and `test:intensive-simulations`
   *are* admitted through it (#1133) -- the old "never lock routine `yarn
   test`" guidance is superseded. `build`, `build:tauri`, focused `yarn
   vitest run <file>` and watch mode are not gated.
3. **Priority**: publication verification has its own reserved foreground
   capacity; everything else is background.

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
each wraps its runner in `run-durable-test-suite.sh <scope> --no-lease --
<command>`; read the result back with `yarn test:ai-long:status` /
`yarn test:ai-playability:status`. The raw runners stay callable directly as
`scripts/run-ai-long-horizon.sh` / `scripts/run-ai-playability-regressions.sh`.
A targeted scenario passes through: `yarn test:ai-long -- -t lh-explorer-small`
still runs a single scenario, and the durable `.status` records the exact
`command` so the result is identifiable. `yarn perf:report:durable` / `:status`
covers perf. `--no-lease` is required for all of these because each command
deliberately manages its own (or no) host-wide lease already (see their own
header comments); only the "full" scope (`yarn test:durable`) acquires the
shared push-verification lease, unchanged from before this MR.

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

### Host verification lease (#892)

`yarn test:durable`, `scripts/verify-before-push.sh`'s test+build phases, and
`scripts/verify-pr.sh`'s build step are the three *suite-scale* verification
entrypoints in this repo -- each spawns a full Vitest worker pool (or a full
`tsc`+Vite production build). Two of those overlapping on one machine across
different worktrees can starve each other's workers: the incident that
motivated this section was a "Timeout waiting for worker to respond" pool
crash on one worktree while another worktree's durable run was mid-flight,
which the durable runner then filed as a plain `product-test` failure because
nothing inspected the log (see "Durable failure classification" below).

`scripts/host-verification-lease.sh` (a sourceable library) and
`scripts/run-under-host-lease.sh` (its `<label> -- <command>` CLI wrapper)
provide ONE host-wide mutual-exclusion slot, implemented as an atomic `mkdir`
lease. By default (`HOST_VERIFICATION_LEASE_ROOT` unset) the root is
`${TMPDIR:-/tmp}/conquestoria-verification/<uid>/<hash of the canonical
git-common-dir>/push-verification-lease` (`hvl_resolve_host_scope_dir` in
`host-verification-lease.sh`) -- shared by every linked worktree of one
clone (they all share that same git-common-dir), never shared across an
unrelated clone or user (the uid + path-hash key), and, since #1133,
deliberately **not** under `.git`: Codex's default workspace-write sandbox
protects `.git` (and a linked worktree's resolved gitdir target) read-only,
so a coordination primitive rooted there was unusable by design for one of
the two agent runtimes this repo supports. `run-ai-long-horizon.sh` sources
the same helper for its own, separate `ai-long-horizon-lease` sub-path
rather than duplicating git-common-dir resolution. This is deliberately
narrower than "a repository-wide verification lock": it does not touch
`.verification/`, does not touch Vite/Vitest caches, and does not gate the
routine commands listed above -- only the three orchestrators do:

- `run-durable-test-suite.sh` acquires it around the test command it runs,
  after its own worktree-local `.lock` (see "Lock order" below) -- **only
  for foreground (publication) runs since #1166**, i.e. when `verify-pr.sh`
  invokes `yarn test:durable`. A plain background `yarn test:durable` is
  admitted by background capacity alone and never holds this lease, so it
  can never make a `git push` wait behind it.
- `verify-before-push.sh` acquires it around its test-phase-then-build-phase
  sequence (both under one acquisition -- there is nothing else in that
  script worth releasing the slot in between for).
- `verify-pr.sh` acquires it, separately, around its own `yarn build` call
  (its `yarn test:durable` call already acquires it again internally, so
  this is two short sequential acquisitions rather than one held across
  both, to avoid a process ever waiting on a lease it already holds).
- Focused Vitest runs, watch mode, and CI (`CI` is checked and treated as an
  immediate no-op) never acquire it.

A waiting process reports the holder's pid, command label, worktree, and
elapsed wait time every ~15s (not every second) until it can acquire, and is
cleanly cancellable via SIGINT/SIGTERM without disturbing whichever process
still legitimately holds the lease. Stale-lease recovery defends against a
creator that crashed between `mkdir` and writing its metadata (short grace),
PID reuse (a live pid whose recorded process-start marker no longer matches
what `ps -o lstart=` reports for that pid now), and a lease whose liveness
cannot be verified at all such as a hostname mismatch (long grace -- this
lease root is chosen to be same-host-only, so this should not trigger in
practice, but it exists so a corrupt lease cannot block development
forever). See `tests/hooks/host-verification-lease.test.sh` for the full
concurrency contract (acquire/wait/release, cancellation, all stale-recovery
cases, and multi-worktree coordination through one injected lease root), and
`tests/hooks/host-verification-lease-relocation.test.sh` for the *default*
(no injected root) resolution contract: never under `.git`, identical across
two linked worktrees of one clone, different across two unrelated clones,
keyed by the real uid, and fully usable (a real acquire+release cycle) even
with a read-only `.git`.

**Job-tree ownership, not just supervisor-pid ownership (#1133 items B/E).**
Recording only the *supervisor* pid (the shell that called `hvl_acquire`) is
not enough: if that supervisor dies (crash, OOM-kill, agent restart) while its
heavyweight job's process tree is still alive, a stale check based on the
supervisor pid alone would reclaim the lease immediately even though the real
job is still consuming CPU, letting a second acquisition overlap it. All
three real callers (`run-under-host-lease.sh` directly, and
`verify-before-push.sh`'s `run_phase`) run their wrapped command through
`hvl_run_registering_job` instead of invoking it directly: it backgrounds the
command and registers its pid into the held lease's metadata as `job_pid` as
soon as it's known. The caller installs `hvl_cancel_and_release` as its
INT/TERM trap once, at the top level (spanning every `hvl_run_registering_job`
call it makes, not one trap per call) -- on a signal, it walks the *live
process table* from the registered pid (`hvl_job_tree_pids`, a portable
`ps -eo pid=,ppid=` parent/child walk) to find every current descendant and
signals each one individually, then releases the lease and exits. Trap
ownership stays with the caller specifically so `hvl_run_registering_job`
never needs to save/query/restore a pre-existing trap around each call (an
earlier version tried that with `trap -p`, which dash -- the `/bin/sh` on at
least one real CI runner -- does not implement at all, silently breaking
every caller there; see below for the other, more serious correction this
same PR needed). `hvl_is_stale` checks `job_pid` liveness (a plain `kill -0`)
before ever reclaiming on a dead-supervisor or PID-reuse verdict: a live
registered job is never stolen, no matter how long its supervisor has been
gone, and the lease becomes reclaimable again only once that job has
actually ended.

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

See `tests/hooks/host-verification-lease-process-group.test.sh` for the real
child+grandchild+worker-like regression: `job_pid`'s tree includes the nested
grandchild; cancelling the supervisor reaps the entire tree, not just the
immediate child; and a lease whose supervisor was SIGKILLed outright
(bypassing its own release trap, exactly like a real crash) is never stolen
while its registered job is still alive, but becomes acquirable the moment
that job actually ends.

### A claimed lease is never unprotected (#1627)

Once `hvl_owner_claim` has published an owner record, a signal must release it, in every state between the claim and the
caller's own traps. Two gaps let a TERM exit 143 with the lease still published (it failed a real push as "lease was
left behind after the owner was cancelled", only on a loaded host): `hvl_wait_cancel` (the wait-loop trap) released
nothing, and `hvl_acquire` reset INT/TERM to the default before `run-under-host-lease.sh` installed its releasing trap.
`hvl_wait_cancel` now releases the lease and any budget slot this process already owns (owner-checked, so a wait that
never won releases nothing), and `hvl_acquire` hands over to `hvl_cancel_and_release` traps instead of the default
disposition. A caller's own traps replace them as before. Never `trap - INT TERM` between an ownership claim and the
caller's traps. `tests/hooks/host-verification-lease-cancel-window.test.sh` forces each window with a shadowed function
(no timing), and was verified to fail on the unfixed library.

### A signal at any lock step leaves nothing behind (#1627 follow-up)

The same message failed `host-verification-lease.test.sh` twice in a row inside `verify-pr` after #1627. The remaining
window was inside `hvl_owner_claim`: it published the owner with `ln stage owner` and then ran `rm stage`, and a shell
runs a pending trap between any two commands. A TERM in between released the owner record, but the stage file was
inside the lock directory, so the release's `rmdir ... || true` failed silently and the directory stayed. Load did not
cause it; load widened the gap between `ln` returning and `rm` starting. The same shape existed at four more points:
an empty lock directory after `mkdir -p` and before the claim, the reclaim's stage and token, the job-pid rewrite's
`owner.tmp.$$`, and the ticket counter's temporary file.

#1627's test forced its windows with shadowed functions and checked only that `active/owner` was gone, a weaker
postcondition than the test whose failure it was fixing (`active` gone). It could not see this window.

The fix is structural, not one more forced window: a lock directory holds only its owner record (every stage and token
lives in its parent), each in-flight file or directory is named in `HVL_PENDING_FILE` / `HVL_PENDING_TOKEN` /
`HVL_PENDING_DIR`, and every cancel and release path calls `hvl_discard_pending`. A parallel fix on main (55bf3e530) had
added `hvl_remove_own_staging` to the two cancel handlers for the claim stage and the job-pid rewrite; it is folded into
`hvl_discard_pending`, which already covered both, and its scenario 2g now targets the rewrite's new place beside the
lock directory.
`host-verification-lease-interrupt-every-step.test.sh` checks the class: PATH shims for `ln`, `mv`, `rm`, `mkdir` and
`rmdir` pause after their N-th call, the test signals the runner there, and N runs from 1 until the job starts. It
covers the mutex and a capacity slot, each taken free and reclaimed from a dead owner, and asserts that the whole host
scope directory holds nothing but the ticket ledgers and the empty queue directories. All four scenarios fail on the
unfixed library. A window between two shell builtins cannot be paused by a PATH shim; the structural rule covers those.

The next `verify-pr` on the fix failed the same test with a different message: "cancelled waiter did not exit via
SIGTERM convention: 1". A timing fuzz (TERM a waiter at a random moment behind a live holder) reproduced it in 4 of 120
runs, always after "wait cancelled" and with `syntax error: operand expected` at
`hvl_age=$(( $(hvl_now) - $(hvl_mtime_epoch ...) ))`. On macOS's `/bin/sh`, bash 3.2, a signal that arrives while the
shell waits for a command substitution stays pending; the next forked child runs the trap (and exits 143, so its
substitution is empty), and the shell itself runs it only at its next command boundary. Two substitutions inside one
`$(( ))` have no boundary between them, so the second one came back empty, the arithmetic failed, and the syntax error
ended the shell with 1 (127 in the capacity-slot wait) before its own trap could exit 143. `dash`, Linux CI's `/bin/sh`,
does not do this, which is why only local runs failed. Separate assignments behave: the shell runs its trap after the
assignment and before the next command.

Every production script had the shape somewhere (the lease library five times, `dev-server.sh`, `verify-before-push.sh`,
`verify-pr.sh` and the push-gate hook). Each now assigns the substitution first and defaults an empty value toward the
safe answer; the lease library's ages go through `hvl_file_age`, where an empty clock read is "too young to judge".
`no-substitution-in-arithmetic.test.sh` forbids the shape in every script under `scripts/`, `.claude/hooks/` and
`.githooks/` (it matches parentheses, so a separate substitution later on a line is not flagged, and checks itself
against fixtures). The every-step test shims `date` and `stat` as well and adds two waiting scenarios (behind a live
mutex holder, and behind a slot record with no pid), which fail on the unfixed library at the second step and pass
on the fix. The same fuzz then gave 0 bad exits in 120.

### The library's value helpers must be total (#1403)

`host-verification-lease.sh` is sourced by `sh` scripts **and** by `run-ai-long-horizon.sh`, which runs under
`set -euo pipefail`. A helper read in a `$(...)` assignment that can fail (a pipeline ending in a dead `ps`, `sed` on a
file that was just released) is harmless under `sh` and fatal under pipefail+errexit: the assignment aborts the whole
script with exit 1. That was the CI flake in scheduler benchmark scenario 12 (`ai=1`, "AI-long still completed after its
backoff"): the slot owner AI-long was waiting for exited between the liveness check and `hvl_start_marker`. Rule: a
value-returning helper prints nothing and returns 0 for a vanished pid/file (callers already read "empty" as inconclusive,
never as proof of death); only predicates (`hvl_pid_is_live`, `hvl_is_stale`) return non-zero by design, and callers use
them in conditions. `tests/hooks/host-verification-lease-pipefail.test.sh` pins totality, a real wait that survives its
owner vanishing mid-poll, and a guard that fails when an unguarded `$(hvl_x ...)` uses a helper not on its totality list.
The scheduler benchmark now reports each failed job's exit code, signal and log tail, so a recurrence names its cause.

### Lock order

Two independent locking layers exist for local verification, and there is
exactly one caller that acquires both:

1. **Worktree-local durable lock** (`.verification/<scope>-suite.lock`,
   `mkdir`-based) -- prevents two durable runs from racing in the *same*
   worktree. Owned entirely by `run-durable-test-suite.sh`.
2. **Host-wide verification lease** (above) -- prevents two suite-scale
   verification runs from racing across *different* worktrees on the same
   machine.

`run-durable-test-suite.sh` acquires (1) first, then (2) around the actual
test invocation, and releases in the reverse order (its `trap on_exit EXIT`
always fires after the host lease's own `trap hvl_release EXIT` has already
run, since the host lease is acquired and released entirely within the
`"$@"` invocation nested inside the worktree lock's critical section).
`verify-pr.sh` acquires only (2); `verify-before-push.sh` acquires neither
lock, only a foreground capacity slot (#1166, below).

**Mutex before capacity, always (#1166).** Every caller that takes both a
collision lock and a host-capacity slot takes the lock first and the slot
second, and holds the slot only around an actively running job:
`verify-pr.sh` holds the publication lease and its child `run-test-suite.sh`
takes the foreground slot (`verify-before-push.sh` takes no lease, only the
foreground slot around its test phase); `run-ai-long-horizon.sh`
takes the ai-long singleton, then a background slot per attempt. No process
may hold a capacity slot while waiting on a mutex -- that is exactly how
#1133 MR7's ai-long burned a slot doing nothing.

### Host resource budget (#1133 items H/J)

> #1166 split this single budget into a foreground lane (1) and a background
> lane (2); see "Capacity lanes, collision locks, and proof reuse" below. The
> slot mechanics described here (atomic `mkdir` slots, reclaim rules,
> domain-keyed reentrancy) are unchanged and apply to each lane.

The host-wide lease above is a single-slot **mutex**: at most one push-
verification-scale run at a time. It never gated the most common command,
plain `yarn test` (and `test:regular` / `test:intensive-simulations`), so
before this, nothing capped how many *simultaneous* heavyweight Vitest
invocations one host could be asked to run at once -- the exact "work is
blocked because several agents' `yarn test` runs are starving each other"
failure mode #1133 was opened to fix. `hvl_acquire_budget_slot` /
`hvl_release_budget_slot` add a host-wide **counting** semaphore on top of
the same coordination family (`hvl_resolve_host_scope_dir`'s scope dir,
`budget/` alongside the mutex's own lease directory): up to
`HOST_VERIFICATION_LEASE_BUDGET` (default 3, chosen from measured evidence
that 2-4-way concurrent full-suite runs on this class of host all complete,
just progressively slower) processes may hold a slot at once; a caller past
the budget waits and reports progress every
`HOST_VERIFICATION_LEASE_REPORT_SECONDS` (15s), identically to the mutex.
`run-test-suite.sh`'s three modes (`full`, `regular`, `intensive-simulations`)
each acquire one slot around their real work and release it on exit --
between them these cover plain `yarn test`, `test:regular`,
`test:intensive-simulations`, `test:durable` (which wraps `full`), and every
`git push`'s test phase (`verify-before-push.sh --regular` -> `regular`).

Implementation is `mkdir` on `HOST_VERIFICATION_LEASE_BUDGET` pre-numbered
slot directories (`budget/slot-0` .. `slot-(N-1)`) -- the same atomic-`mkdir`
primitive the mutex uses, extended to N names instead of one. **Do not
reintroduce a count-then-write scheme** (count live marker files, then write
your own if the count is under budget): an earlier version of this function
did exactly that and passed every isolated/sequenced test, but reliably let
a 3rd/4th holder in the moment real concurrent `yarn test` processes raced
for it on a genuinely busy host -- a classic time-of-check-to-time-of-use gap
between the count and the write. `mkdir` on a specific slot *name* is
atomic, so at most one process can ever believe it won a given slot.

**Reclaiming an already-taken slot needs the same two-sided staleness
handling `hvl_is_stale` already applies to the mutex, PLUS a subtlety unique
to a freshly-created-but-not-yet-populated slot:**

- If the slot's owner file names a pid that is genuinely dead (or was reused
  since -- checked via `hvl_pid_is_live` + the `hvl_start_marker` identity
  check), reclaim it immediately, exactly like the mutex.
- If the owner file is missing or unreadable, that is **not** itself proof
  of abandonment: the process that just won that slot's `mkdir` may simply
  not have finished writing its owner file yet. An earlier version of this
  function had no grace period for this case at all and reclaimed on sight;
  a stress test racing 10 holders for 3 slots as close to simultaneously as
  the shell can manage reliably let a 4th holder in through exactly this
  gap (one racer read the not-yet-written file as empty, concluded the slot
  was abandoned, deleted it, and re-won it for itself while the true owner
  was still mid-write). The fix gives a missing owner file the same short
  grace period (`HOST_VERIFICATION_LEASE_SHORT_GRACE`, default 10s, keyed
  off the slot directory's own mtime) the mutex already gives its metadata
  file for the identical reason, and moves on to the next slot index instead
  of reclaiming immediately while still within that window. **Superseded by
  #1612** (next section): the owner file is now created complete, so a
  missing one simply means "free".

### Claim and reclaim owner records, never names (#1612)

The grace period above narrowed the race but did not remove it, and the
10-holders-for-3-slots test failed again in CI (4 live holders). Root cause,
reproduced deterministically: an **ABA race in reclaim**. A waiter read
`slot-N/owner` (owner D), D released and exited, a new holder W won
`slot-N`, and the waiter, now finding D dead, ran `rm owner; rmdir slot-N`.
That deleted *W's* live record, and the waiter took the slot too. The
mutex (`active/owner`) and `run-durable-test-suite.sh`'s worktree lock had the
same read, judge, delete-by-name shape, and the budget and mutex also read
`pid` and `start_marker` with two separate reads that could come from two
different owners. Two primitives in `host-verification-lease.sh` now own every
lock in this family:

| Primitive | Rule |
|---|---|
| `hvl_owner_claim <owner-file> <record>` | Writes the record to a private staging file, then hard-links it to the owner name. `link(2)` fails if the name exists, so there is one winner and no half-written record is ever visible. |
| `hvl_owner_reclaim <owner-file> <record>` | Deletes the owner file only if it still holds exactly `<record>`, a snapshot the caller judged abandoned. The right to delete is a token *named after that record* (created with `link(2)`, so it is exclusive per record), and the record is re-read once the token is held. While the token is held the record cannot change: its owner is dead, claims fail, and other waiters are judging other records. A waiter that died holding a token is taken over through a token named after it. |

Judge one snapshot (`hvl_owner_read` + `hvl_record_field`), never fields read
one by one from the file. A live pid with an empty *recorded* start marker
(its owner's own `ps` failed) is inconclusive, never PID reuse; both locks used
to steal a live holder in that case. The on-disk layout (`slot-N/owner`,
`active/owner`, `<scope>-suite.lock/pid`) is unchanged, so readers did not
change. A checkout that predates this still uses `mkdir` claims in the same
directories until it is rebased. `tests/hooks/host-verification-lease-reclaim-aba.test.sh`
forces each interleaving by shadowing `hvl_pid_is_live`, so it fails on the
old code every time, whatever the load.

**Reentrancy is tracked with a depth counter (`HVL_BUDGET_DEPTH`), not a
plain "already held" flag.** A flag records only the most recent acquire
call's nested-ness; a real acquire followed by one nested acquire followed
by two releases (an ordinary, correctly-paired reentrant sequence) had both
releases reading the flag as it stood after the *last* acquire (nested) and
skipping the real release -- the actual slot was never removed. The leaked
slot then sat in the budget directory, occupying one of a scarce few slots,
until a later acquirer eventually reclaimed it as stale. The depth counter
instead reflects how many acquire calls are currently open on this process's
stack; only the release that brings it back to zero ever touches the
filesystem. `tests/hooks/host-verification-lease-budget.test.sh` scenario 2
asserts the budget directory is empty after a matched nested pair, not just
that `HVL_BUDGET_NESTED` reports the right value per call -- the earlier bug
passed the latter check while still leaking a slot.

**Reentrancy state must be keyed by domain, not global -- an exported "am I
nested" variable is inherited by every descendant process, not just genuine
nested function calls within the same process.** This was the actual root
cause behind a failure ("a third holder acquired a slot while
HOST_VERIFICATION_LEASE_BUDGET=2 already had two live holders") that
reproduced three times in a row inside a real `bash scripts/run-with-mise.sh
yarn test` invocation but never once across 15+ standalone runs, real
`/bin/dash` execution, or synthetic CPU-stress runs -- a strong initial
signal that the mechanism was specific to running *nested inside* a real
`yarn test`, not a race in the mkdir logic itself. Two dead ends were chased
first (both real, both worth the fix, neither the actual cause here): a
missing-grace-period reclaim race (see above) and a hypothesis that a fixed
`sleep 3` / `sleep 0.6` timing pair in scenario 1 could observe a slot the
first holder had already, legitimately, released under heavy scheduling
delay -- rewriting the test to hold until an explicit release-signal file
instead of a fixed sleep (removing all wall-clock dependence) still failed
identically, disproving that theory outright rather than confirming it.

The real mechanism: `run-test-suite.sh full` (what plain `yarn test` runs)
acquires the REAL, default-rooted budget once around vitest *and* the entire
hook-test suite that follows it, via `trap ... EXIT` held for the whole
duration. Every hook test -- including this file's own scenarios --
therefore runs as a **descendant process** of that held slot. The reentrancy
counter was a single exported `HVL_BUDGET_DEPTH`, inherited by every
descendant regardless of what it does with it. This file's own scenario 1
deliberately overrides `HOST_VERIFICATION_LEASE_ROOT` to an isolated,
per-test directory -- a COMPLETELY DIFFERENT budget domain from the real one
the ancestor `full` invocation holds -- but the single global counter cannot
tell the two apart: it saw a depth inherited from the ancestor's unrelated
real acquisition and treated every one of the test's own acquire calls as
nested no-ops, so all three of its holders (m1/m2/m3) "succeeded" instantly
with **zero real mkdir contention ever happening**. This was confirmed
directly, not inferred: a `HVL_DEBUG_TRACE=1` opt-in stderr trace
(`ENTER`/`WON`/`RECLAIM-*` lines, zero cost when unset -- see the env var
table above) showed these lines appearing normally in every standalone run
but being **completely absent** from the failing nested run, because the
nested-check `return 0` fires before the trace line is ever reached.

The fix keys the depth counter (and its matching decrement in
`hvl_release_budget_slot`) by a hash of the *resolved budget directory*
(`hvl_path_hash`, the same helper already used for the lease root's own key)
rather than one global name, via one `eval`-based indirect variable per
domain (`HVL_BUDGET_DEPTH_<hash>`) -- verified to work correctly under real
`/bin/dash`, not just macOS's bash-as-`/bin/sh`. A genuinely different
domain now always goes through real acquisition; true call-stack reentrancy
against the *same* domain (the scenario the doc comment above actually
describes: "a caller that already holds a slot invoking another function
that also acquires one") still nests correctly. The now-unused
`HVL_BUDGET_HELD` flag (superseded by the domain-keyed depth counter earlier
in this same MR, but left in place until this fix made the redundancy
obvious) was removed as dead state.

See `tests/hooks/host-verification-lease-budget.test.sh` for the full
contract: budget enforcement across sequenced holders, reentrancy (including
scenario 5's explicit ancestor-process-holds-domain-A /
descendant-process-acquires-domain-B regression for the bug above), the
`CI=true` no-op, and the many-simultaneous-racers stress scenario that
catches the mkdir-then-write-metadata race directly.

#### One slot per process tree and scope; guards instead of conventions (lease audit, 2026-12)

Keying the depth counter by *budget directory* was right across scopes and
wrong across lanes. #1166 put the two lanes in two directories, so a process
tree that held a slot in one lane did a real acquisition when a descendant
asked for the other. The push gate hit it: its `test:regular` held a
foreground slot (or, after overflow, a background one), and descendants on
the default background lane queued behind it -- one push counted twice, a
hold-and-wait that deadlocks once the background lane is full of such
ancestors, and with a 1-slot background lane a push that waited forever on
its own slot. The counter is now keyed by the host scope, the directory that
holds both lanes: a descendant of any holder nests, and a sandboxed test
scope still acquires for real (`host-verification-lease-overflow-nesting.test.sh`).
The key goes through `hvl_env_key`: `hvl_path_hash`'s last-resort cksum form
contains `-`, which an environment variable name cannot.

The audit turned the remaining conventions into checks the library performs,
each pinned by `host-verification-lease-invariants.test.sh` against a
scenario that hangs or misbehaves without it:

- **Lock order.** "Never hold a slot while waiting on a mutex" was prose.
  `hvl_acquire` now refuses while the exported depth counter says its process
  tree holds a slot of the same scope.
- **One slot per process.** A second real acquisition in a process that holds
  a slot (another scope) would wait while holding, and overwrote the held
  slot's marker so the release freed the wrong one. It now exits 2.
- **Capacity must admit someone.** A capacity of `0` queued every waiter
  forever; a non-number broke the slot scan so nothing was ever claimed.
  Both now fail at acquisition.
- **Overflow reclaims abandoned slots.** The foreground overflow path claimed
  only background slots with no owner file. A slot left by a killed holder
  was reclaimed only by a background waiter, so with none queued, overflow
  stayed off.

**The push gate's waits are bounded and fail closed.** Queue time no longer
counts against the phase ceiling (the slot is taken before the timer, see
"A runaway ceiling times the run" in the rule); the gate takes it per test
attempt, so a STALL backoff never holds capacity. Separately, the Claude hook runs the gate under an 1800 s `timeout`, and a
timed-out PreToolUse hook lets the command through: for `gh pr create`/`merge`
the gate's worst case (queue wait, three STALL attempts, the build) exceeded
that limit, so heavy contention published unverified work. The hook now
passes `VERIFY_DEADLINE_EPOCH` 120 s inside its limit; the gate clamps each
phase to the time left, gives up the capacity wait at the deadline
(`HVL_WAIT_DEADLINE_EPOCH`), and exits 124. `require-green-before-push.test.sh`
pins the script's `HOOK_TIMEOUT_SECONDS` to the registered `timeout`.

**A cancelled owner removes its whole lease.** `hvl_register_job_pid` writes
the job pid into a staged `owner.tmp.<pid>` and renames it over the owner. A
TERM between the two ran the release, which removed `owner`, but the staged
file kept `rmdir` from removing `active/`. Under load it failed
`host-verification-lease.test.sh` scenario 5 on main about one run in ten.
The release then also removed this process's own staged file; the #1627
follow-up ("A signal at any lock step leaves nothing behind") moved every stage
out of the lock directory instead, and invariant 6 recreates the interrupted
rewrite deterministically against that layout.

### AI-long-horizon participates in the shared budget too (#1133 MR7)

> **Lock order and holding window superseded by #1166** (next section):
> ai-long still counts against host capacity, but now takes its singleton
> mutex *first* and holds one *background* slot only while a Vitest attempt
> is running -- never while waiting for the mutex or during retry backoff.
> The paragraphs below are the historical MR7 record.

`scripts/run-ai-long-horizon.sh` acquires ONE shared host-budget slot
(`hvl_acquire_budget_slot ai-long`) for its entire run — including stall-retry
attempts and their backoff sleeps — in ADDITION to its own separate
`ai-long-horizon-lease` mutex (unchanged, still prevents two ai-long runs from
double-booking each other). Before this, ai-long held only its own mutex, so
up to `HOST_VERIFICATION_LEASE_BUDGET` (3) `full`/`regular`/
`intensive-simulations` jobs PLUS one ai-long run could proceed fully
simultaneously — one more heavyweight Vitest invocation than the documented
host-wide ceiling. This was empirically reproduced, not theoretical: a real
`yarn verify:local:status` snapshot during an MR7 benchmark run showed an
ai-long stall-retry attempt with an `ACTIVE ai-long-horizon` mutex row at the
exact same instant as another agent's real `ACTIVE regular` budget-slot row.

The budget-slot acquire happens BEFORE the script's own
`HOST_VERIFICATION_LEASE_ROOT` override to `$hvl_host_scope_dir/
ai-long-horizon-lease` — it must resolve against the real SHARED root (the
same one `full`/`regular`/`intensive-simulations` use), not ai-long's own
separate lease domain. One slot (not a weighted multi-slot cost) is
deliberately the simplest policy that gives a single known host-wide ceiling
across every heavyweight class, per #1133's own preference for the simplest
sufficient policy over a more complex weighted one absent measured evidence
that one slot is insufficient.

Verified live: with `HOST_VERIFICATION_LEASE_BUDGET=1` and a concurrent
`yarn test` holding the only slot, a started `yarn test:ai-long` now shows as
a `QUEUED ai-long` row in `yarn verify:local:status` (impossible before this
fix — ai-long never appeared in that view's coordination rows at all except
via its own separate mutex) and proceeds only once the slot frees.

**A related stall investigation, for the record:** during the same MR7 pass,
`yarn test:ai-long` stalled to genuine zero-CPU-progress 6/6 times across two
independent invocations — each correctly auto-retried by the #1131 watchdog,
eventually exhausting retries with a clean `STATUS: STALL` rather than a
silent hang or false pass. Memory pressure, swap, and process-group
CPU-accounting correctness were all directly ruled out (66% system-wide free
memory, swap disabled, and a dedicated instrumented repro confirmed every
descendant process, including the real Vitest worker fork, correctly shares
the wrapper's detached-process-group pgid and was genuinely CPU-busy).
Bisecting the wrapper chain layer by layer on a subsequently-quiet host found
no defect in any single layer (`run-with-timeout.mjs` alone, `run-under-
host-lease.sh` with an isolated root, the same with the real root, and the
full unmodified production script) — each completed in ~50s, matching the
documented ~19.4s baseline plus known contention slowdown. Conclusion: the
six stalls were genuine, self-inflicted host exhaustion from that session's
own unusually aggressive back-to-back benchmark campaign (several
4-way-concurrent full-suite runs within about an hour on one 10-core host),
not a wrapper-chain defect. The budget-slot fix above is the real, durable
mitigation for this class of condition under *normal* two-agent usage; see the #1133 MR7 PR
for the full bisection evidence.

### Capacity lanes, collision locks, and proof reuse (#1166)

#1133 ended with one fungible 3-slot budget that *everything* heavyweight
shared, including a 40-90+ minute `test:ai-long` that held its slot for its
whole lifetime (retry backoff included). With three agents active, a normal
state was ai-long + two regular/full runs = 3/3, and a `git push` queued
behind all of them -- even right after `verify:pr` had already proved the
same commit. #1166 separates the concerns:

| Work | Collision lock | Capacity | Notes |
|---|---|---|---|
| `git push` pre-push / Claude push hook (`verify-before-push.sh --regular`) | publication lease | **foreground** lane | Skipped entirely when a matching `verify:pr` proof exists |
| `yarn verify:pr` (build + `test:durable`) | publication lease | **foreground** lane | Records the proof |
| `yarn test` / `test:regular` / `test:intensive-simulations` / background `test:durable` | worktree durable lock (durable only) | background lane | No publication lease |
| `yarn test:ai-long` | ai-long singleton | background lane, **per attempt only** | Released during retry backoff |
| `yarn build`, focused `vitest run <file>`, watch | -- | not gated | unchanged |
| CI | -- | -- | Everything is a no-op under `CI` |

**Lanes.** `HOST_VERIFICATION_FOREGROUND_BUDGET` (default 1, dir
`<scope>/budget-foreground`) and `HOST_VERIFICATION_BACKGROUND_BUDGET`
(default 2, dir `<scope>/budget`, the pre-#1166 path;
`HOST_VERIFICATION_LEASE_BUDGET` is a deprecated alias). Same 3-job host
ceiling as before, but the lanes are **non-borrowable in both directions**:
background work never takes the foreground slot, and a second concurrent
push waits for the first rather than eating background capacity. Borrowing
was deliberately not added -- it is the first thing that would need
fairness/starvation policy, and there is no measured evidence it is needed.
Pathological frequent pushes cannot starve background work because the
foreground lane is only ever one slot.

**Selecting a lane.** A caller exports `HVL_CAPACITY_LANE=foreground`
before starting the process that calls `hvl_acquire_budget_slot`. The
request is **consumed** by that acquisition (unset in the acquiring
process), so its descendants -- the Vitest pool and the hook tests with their
own isolated lease roots -- default to background instead of inheriting a
claim they never made. An invalid value fails loudly. Only
`verify-before-push.sh` and `verify-pr.sh` set foreground.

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

**Invariants and their tests:**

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

**Validated on the real host (2026-10-02).** `docs/verification-scheduler-benchmark.md` (raw data in
`docs/benchmarks/`) records the 11-scenario real-host matrix produced by `yarn bench:verification-scheduler`
(`scripts/benchmark-verification-scheduler.mjs`; `--mode synthetic` drives the same real scripts against
CPU-burning shims and is a hook test, including a fault-injection run that must fail). Findings: the 1+2 lane split
held in every scenario; a foreground publication was admitted in <= 1.2 s whatever background work held capacity;
the background lane never exceeded 2 and the foreground lane never 1; a second AI-long queued on the singleton
holding no capacity; focused tests were unaffected; `verify:local:status` matched the real holders; AI-long
`fileParallelism:false` was ~15% slower (keep the current configuration). The shell-vs-Node decision stands (see
`docs/superpowers/specs/2026-09-27-issue-1166-verification-scheduler-design.md`).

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
(mutex staleness, budget-slot staleness) and every status display (`yarn verify:local:status`'s
ACTIVE/QUEUED rows, `read-durable-test-result.sh`'s RUNNING/ABANDONED classification,
`run-durable-test-suite.sh`'s duplicate-run guard) ultimately reads — used to just be
`kill -0 "$1" 2>/dev/null`. POSIX `kill(2)` returns `EPERM` (not `ESRCH`) when a target process
genuinely exists but the caller lacks permission to signal it, a real condition across a
sandbox/privilege boundary that can still allow a read-only process listing. `kill -0
2>/dev/null` collapses both outcomes into the same "not live" result, discarding exactly the
distinction that matters.

Reported and reproduced (issue comment on #1133, 2026-09-21): from a restricted Codex command
context, `yarn verify:local:status` reported a lease as fully idle (`resource budget: 0/3 slots
in use`, no holders) at the exact moment the same command run from the privileged execution
context found two genuinely live holders on disk. Fixed by falling back to a listing-based check
(`ps -p`, which only requires read access, not signal-send permission) before concluding "not
live" — the same "do not trade safety for faster recovery" philosophy `hvl_is_stale`'s
unreadable-start-marker branch already applied to process *metadata* reads (see the "Host
resource budget" section above), now applied to the liveness signal itself. Since every caller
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

One durable, agent/human-facing view of every tracked heavyweight
verification class on this host, built entirely on top of the mutex/budget
metadata and durable `.verification/` files already described above --
**never `ps` heuristics**. Rows:

- `ACTIVE <command> worktree=... elapsed=...` for the mutex's current
  holder (if any) and each live budget slot holder.
- `QUEUED <command> worktree=... waited=...` for any process currently
  blocked in `hvl_acquire`'s or `hvl_acquire_budget_slot`'s own wait loop.
- Since #1166: capacity rows carry `lane=foreground|background`, each lane
  prints `<lane> capacity: N/M slots in use`, and the ai-long singleton
  shows as `ACTIVE`/`QUEUED ai-long-mutex` (a second ai-long now waits there
  holding no capacity, so it would otherwise be invisible).
- `RUNNING` / `DONE` / `ABANDONED` / `STALE` / `NONE` for each of the four
  durable scopes (`full`, `ai-long`, `ai-playability`, `perf`), delegating
  entirely to the existing `read-durable-test-result.sh <scope>` for the
  actual judgment (parsing its `STATUS: <word>` contract) rather than
  reimplementing any of its mismatch/liveness logic a second time.

**QUEUED visibility required a new kind of self-registration.** Neither
`hvl_acquire` nor `hvl_acquire_budget_slot` previously left any durable
trace of a process that was *waiting*, only of a process that had
*acquired* -- there was nothing on disk for a third-party status command to
read. Both functions now write a small file (`<scope-dir>/waiting/$$`: pid,
command label, worktree, wait-started-at) the first time they actually have
to wait (not on every poll iteration -- once, lazily), and withdraw it in
the win branch BEFORE publishing ownership (`slot-N/owner` /
`active/owner`), or on `hvl_wait_cancel` (the shared INT/TERM handler,
which cleans up whichever of the two waiting-file variables is set, each a
no-op in the other function's context). The publication order matters
(#1377): publishing ownership first left a real window where durable state
showed one pid as both QUEUED and holding, which the scheduler benchmark
harness's "a job waiting for admission never holds capacity" invariant
caught as an intermittent CI failure; withdrawing first makes that state
impossible rather than rarer. A waiting record from a process that was
since `SIGKILL`ed (bypassing that cleanup) is a read-side concern: the
status view filters out any record whose pid is not alive, the same way
`hvl_is_stale` already treats a dead owner -- this script never writes to
lease state, only reads it.

**`hvl_acquire_budget_slot` gained an optional `[label]` parameter** so a
won slot's owner file (and any waiting record) can name the actual command
(`full`, `regular`, `intensive-simulations`) instead of the generic
`"budget"` default every pre-existing caller still gets unchanged.
`run-test-suite.sh`'s three call sites now pass their own mode name.

**A real, previously-undiscovered bug in `hvl_run_registering_job` was found
and fixed while building this** (not something this MR introduced --
latent since MR3): it unconditionally `set -e` at its own end, regardless
of what errexit state the caller had before calling it. Two real callers
deliberately `set +e` around this exact call so they can capture `"$?"` or
write it to a file immediately afterward: `run-under-host-lease.sh`'s own
trailer, and `run-durable-test-suite.sh`'s `--no-lease` path (used by
`test:ai-long`, `test:ai-playability`, and `perf:report:durable`). Under
`set -e`, a function call returning non-zero
is itself a triggering command -- with errexit forced back on before
control returned to the caller, the caller's very next statement (its own
exit-code capture) never ran. Confirmed directly under both bash and dash
with a minimal repro (a backgrounded `false` wrapped exactly this way: the
calling script aborted before ever reaching its own capture line). The
`--no-lease` path runs this inside a `{ ...; echo "$?" > exit_file; } | tee`
pipeline specifically, so the abort happened silently inside that pipeline
stage with nothing to visibly report it -- the only symptom was
`exit_file` staying empty, corrupting `exit_code=` in the durable `.status`
file with an empty string instead of a real number (surfaced as
`run-durable-test-suite.sh` itself throwing "integer expression expected" /
"numeric argument required" the first time a real `--no-lease` durable run
actually failed, discovered manually while verifying this MR's own status
rows). `test:durable` (the `full` scope, which always uses a lease) was
never affected: it wraps `run-under-host-lease.sh` as a **separate `sh`
process**, and shell option state never crosses a process boundary --
`hvl_run_registering_job`'s own `set -e` there only ever affected that
child process's copy, not the caller's.

Fixed by having `hvl_run_registering_job` save the caller's errexit state
(`case "$-" in *e*) ...) via the portable `$-` flag-string check) before its
own internal `set +e`, and only restoring it at the end if the caller
actually had it on -- never unconditionally. See
`tests/hooks/run-durable-test-suite-no-lease.test.sh`'s third scenario for
the regression test (a wrapped `sh -c 'exit 7'`, asserting the real exit
code and a `command-failed` failure kind both land in the `.status` file
intact) -- neither pre-existing scenario in that file had ever exercised a
*failing* wrapped command.

See `tests/hooks/verify-local-status.test.sh` for the full contract: an
idle/empty host reports all-NONE and 0-in-use; a passed and a failed
durable run both render as `DONE`; an active durable run renders `RUNNING`;
a run whose supervisor *and* real registered job are both confirmed dead
renders `ABANDONED`; a live mutex holder and a live budget holder both
render `ACTIVE` with the right command/worktree/elapsed; and a blocked
second acquirer of either renders `QUEUED` with the right waited time.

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
even live). Each retry attempt re-runs inside the SAME held host-wide
verification lease acquisition (`hvl_acquire "pre-push verification"` at the
top of the script) -- deliberately not released and re-acquired between
attempts, to avoid the added complexity and signal-trap-reinstallation risk
of tearing down and rebuilding that acquisition mid-script for uncertain
benefit (the lease is a single-slot mutex among push-verification-class
callers specifically; the contention a STALL reports is typically host-wide
CPU oversubscription from processes outside that lease's scope entirely, so
releasing it wouldn't reliably fix the thing that caused the stall). A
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
`run-under-host-lease.sh` primitive it calls into — that primitive also backs
`run-durable-test-suite.sh` and `verify-pr.sh`'s build step, callers with
their own retry needs (or none), so the decision to retry stays with each
specific caller, the same reasoning `verify-before-push.sh`'s own retry logic
above already used to reject putting this in `run-with-timeout.mjs` itself.
See `tests/hooks/run-ai-long-horizon-stall-retry.test.sh` for the same four
scenarios (stall-then-success, retries-exhausted, 124-never-retries,
real-failure-never-retries), built with the identical fake-`node`/`yarn`
fixture technique.

## Hook test cost: budgets, shards and the record audit

On 2026-12-14 the `hooks` CI job went from about 7 minutes to past its 10-minute limit within a day, and was cancelled
on main and on unrelated branches with `The operation was canceled.` and no failing test. Comparing per-test PASS
timestamps of a 7-minute run (main, 13:30 UTC) with a 9m41s one (main, 22:22 UTC) put 145 of the 150 extra seconds in
one new test, `host-verification-lease-interrupt-every-step.test.sh`, and 124 of those in its `mutex-reclaim`
scenario, at about 6.5 s a step while the process sat at 25% CPU.

The scenario seeds a dead mutex owner by hand: `pid=999999`, `start_marker=gone`, and `host=<name>`. The library writes
and reads `hostname=`. `hvl_is_stale` judges a record without a hostname by `HOST_VERIFICATION_LEASE_SHORT_GRACE`
(10 s) instead of its pid, so from the step where the runner first judges the owner, every step waited out the grace
and then passed. The test proved what it set out to prove, slowly, by a different branch than the one it names.
Fixed, the scenario takes a second a step locally and the file about 25 s in CI.

Looking for the same shape elsewhere found a second instance: section 3 of `host-verification-lease-cancel-window.test.sh`
spent 30 of its 33 seconds in cleanup. Its holder ran `hvl_acquire holder; sleep 30` in a shell whose TERM trap
`hvl_acquire` had installed, and a shell runs a trap only after its foreground child exits, so `kill holder; wait holder`
sat out the whole sleep. The holder now waits on a registered job (`hvl_run_registering_job sleep 30; wait
"$HVL_JOB_PID"`), whose cancellation stops the job. The other long hook tests wait on purpose (the stall watchdog's CPU
windows, the scheduler benchmark's synthetic jobs, short negative checks); no misspelt environment knob was found
(every `HOST_VERIFICATION_*`/`HVL_*` a test sets is read by a script).

Two mechanisms close the class rather than these two cases:

- **The record audit.** `HVL_RECORD_FIELDS` lists every field the lease family's writers produce;
  `lease-record-schema.test.sh` keeps it equal to the writers' printf formats and checks every field a judge reads is
  in it. Every judge (`hvl_is_stale`, `hvl_record_is_live`, the slot judges' unparseable-pid branches) calls
  `hvl_audit_record`, which, when `HVL_RECORD_AUDIT_FILE` is set, reports a field no writer produces or a mutex record
  with a numeric pid and no hostname. `tests/hooks/lib/hermetic-env.sh` sets it for every hook test and `run.sh` fails
  a test that leaves a line in it. Re-running the old scenario with the audit on reports `host` and the pid it could
  not judge at its first slow judgement. The audit reports only positive evidence: on bash 3.2 a signal during a
  command substitution can empty it (see "A signal at any lock step leaves nothing behind"), and an emptied check must
  not invent a finding inside `interrupt-every-step`.
- **Budgets and shards.** No one noticed the growth because nothing measured a hook test's cost until the whole job
  timed out, for everyone. `tests/hooks/time-budgets.txt` gives every test its expected CI seconds;
  `hook-test-budgets.test.sh` fails when a test has none, and when a shard's budgets plus the job overhead exceed 80%
  of `timeout-minutes`, which is deterministic and fails in the PR that adds the cost. On CI, `run.sh` fails a test
  that runs past twice its budget plus 10 s, so the numbers stay true (wall-clock, hence the wide margin and CI-only).
  Even with both fixes the honest budgets came to about 81% of the limit in one job: the job had been running at
  70-75% of its timeout for a while, with no room for normal runner variance. It is therefore a two-shard matrix split
  longest-budget-first by `tests/hooks/lib/hook-test-shards.sh` (a pure function of the budgets file); source lint,
  size ceilings and `yarn test:lint-src` run in shard 1 only.

**The two slowest hook tests, measured (#2110).** On a loaded laptop (load 10-49) they cost the push gate 144 s and
86 s; in CI, 83 s and 39 s. Neither waited on a misspelt knob. Each did work whose cost grows with everything else on
the host:

- `benchmark-verification-scheduler.test.sh` ran three harness calls one after another, whose synthetic jobs burn a
  fixed number of CPU iterations. That is right for a benchmark report and wrong for a test: no invariant reads CPU,
  and burnt work stretches with every other process, the harness's own workers included (six on a CI runner's few
  cores). `--work sleep` keeps every job's processes and uncontended duration but has its workers wait; the test uses
  it and runs its three calls side by side (each has its own lease root). 32 s locally at load 10, and it no longer
  depends on the load.
- `host-verification-lease-interrupt-every-step.test.sh` reruns a runner from the start for every boundary it
  signals, about 80 runs, and each run's time is process start-up: the library's own forks, plus about seven forks a
  shimmed call made (`grep`, `cat`, command substitutions) before it could decide whether to count. The shims now use
  only builtins, and the six scenarios, which share nothing, run side by side: 73 s to 13 s at the same load, with the
  same step counts. Its two wait scenarios also sat out the library's one-second poll for their last steps; the
  library's waits now read `HOST_VERIFICATION_LEASE_POLL_SECONDS` (a positive number, else 1;
  `host-verification-lease-poll.test.sh`), and the test sets it to 0.05.

### Leftover processes (#2085)

On 2026-12-15 the shared 10-core host sat at 0% idle with 42-45% of its CPU in the kernel, and a load average of 35-97,
while sampled processes accounted for under 4 busy cores. The difference was 153 orphaned helpers from
`host-verification-lease-invariants.test.sh`, aged 2 to 42 hours, each polling `while [ ! -e "$TMPD/release" ]; do sleep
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
  `verify:local:status` showed nothing, because it lists only lease records.
- So the two places every verification job starts from register a run and hand the job inherited markers:
  `hvl_run_registering_job` (push gate, durable runs, ai-long, `run-under-host-lease.sh`) and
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
without waiting for a capacity slot competes with every leased suite on the host and makes their timeouts and timings
lie. When the route inventory landed, four routes did that: every `test:web-smoke*` script (Playwright's default is
half the cores in browsers), `perf:report` (wall-clock timings measured beside other suites), `test:profile:default`
(the whole suite on every worker) and `test:arena`. All four now wait for a slot.

A rule saying "take a slot" was not enough: a new script would not know it exists. So the routes are an inventory,
like the shard map: `scripts/check-verification-routes.mjs` discovers every entry point that starts Vitest or a browser
from the code itself and fails one that is not listed with an admission. The admission is a closed set, and the
machine-checkable ones need their evidence in code, not comments: the benchmark's first classification as `lease`
matched only a file name in a copy list, which is why comments and incidental mentions do not count. There is no
"unadmitted" admission and no baseline: every route found was admitted in the same change, so there is nothing to
ratchet. The ones a reviewer judges (`focused`, `bounded`, `diagnostic`) say their size in `reason`.

`scripts/run-with-capacity-slot.sh` exists for a heavyweight command that is not a suite of its own. It takes only a
capacity slot, never the publication mutex that `run-under-host-lease.sh` takes, so a profile or arena run can sit
beside a push; it runs the command as a registered run so its leftovers are stopped too.

## Launching and stopping runs on a shared host

Claude, Codex and OpenCode agents run on this one machine **at the same time**, in different
worktrees, executing the same scripts. Two rules follow, both enforced mechanically:

**1. Never select a process by name or by process group.** `pkill -f run-ai-long-horizon.sh`
(or `killall`, `kill $(pgrep …)`, `… | xargs kill`, `kill -- -PGID`) terminates *every* agent's
matching run. It killed another agent's multi-hour `ai-long` run in a different worktree. Stop only
a specific numeric pid you started. `.claude/hooks/block-pattern-kill.sh` (PreToolUse, `Bash`)
blocks these forms with exit 2 and points at the safe command; `.opencode/opencode.jsonc` denies
`pkill *` / `killall *`. `tests/hooks/block-pattern-kill.test.sh` covers block, allow, and the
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
reminder that merging will close those issues (never write one for a follow-up MR's issue). It **fails** when the
body closes an issue that this branch's long-horizon known-gap register (`known-campaign-gaps.ts`) still names as an
owner: merging would leave an entry with a closed owner and stop `yarn test:ai-long` from starting for everyone (this
happened to #1784's entry). Remove or reassign the entry and refresh the owner snapshot first;
`PR_BODY_GAP_REGISTER` points the check at another register (tests use a fixture). Set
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

For OpenCode, allow `/tmp/pr-bodies` as an external directory in your global OpenCode
permissions; `.opencode/opencode.jsonc` already allows `./scripts/pr-body.sh *` for the shell route
(`pr-body.sh write <name>` needs no external-directory write permission at all).

## Task dispatcher (`scripts/dev.sh`), `scripts/sync-main.sh` and `scripts/push-branch.sh` (#1256, #1260)

`./scripts/dev.sh <task> [test paths]` is a **narrow** dispatcher: a closed task table (`build`,
`typecheck`, `test <paths>`, `test-all`, `test-regular`, `hooks`, `install`, `setup-hooks`, `verify-pr`,
`verify-pr-status`, `verify-status`, `durable`, `durable-status`, `ai-playability`, `ai-long`, `web-smoke`,
`docs-lifecycle`, `verify-impact`, `yarn-parity`, `known-gap-owners`, `known-gap-owners-refresh`, `maintainability-check|report|baseline`, plus the read-only `log <task> [N]`), each a hard-coded argv through
`scripts/run-with-mise.sh`. It exists so an approval layer can trust *one* script by name.

**Why `run-with-mise.sh` is intentionally not the trusted script.** It ends in `mise exec -- "$@"`, so
trusting it would also trust `run-with-mise.sh gh pr merge 5`, `… git push origin main` and `… node <any
file an agent wrote>`. `dev.sh` can only run its table; it contains no `eval`, no `sh -c`, no `"$@"` in
command position, no `git`/`gh`/`rm`/`kill*`. Do not add a task for dependency changes, `node -e`, `npx`,
git, gh, deletion, process signalling (`verify:stop`) or release; those stay human-approved on purpose.

**Constraints that shape the design** (the OpenCode auto-approval plugin, `a1flecke/opencode-auto-approval`,
runs a trusted script unprompted only when all hold): the command is exactly `./scripts/dev.sh` + arguments
with no shell composition (`;`, `&&`, `>`, `$VAR`, backticks, `cd … &&`, `VAR=x`; the only pipes accepted, from plugin
v0.3.2, are a closed set of read-only output filters — `tail`, `head`, `grep`, `wc -l`, optional `2>&1` — which are
judged as if absent); every argument matches
`^[A-Za-z0-9_@+][A-Za-z0-9._/@+-]*$` and is an in-worktree path-like token (no `..`, absolute path, `~`, glob,
secret-like name); and nothing under `scripts/` differs from `HEAD`. Hence: hyphenated task names (no
colons), no flags, and output captured by the script itself — `.verification/logs/<task>.log`, a
`== dev.sh <task> exit=<N> log=… ==` header and the last 60 lines — so the caller's `| tail` is unnecessary (the
plugin would accept it, but a redirect such as `> log` would not).

`validate_test_path` is the single legality source for `test`: the argument regex, no `..`, no hidden
component (`.env`), under `tests/`, exists, not a symlink and resolves inside `tests/`, a file ends
`.test.ts`/`.test.tsx`. A refusal exits 2 naming the rule; nothing reaches the wrapper. Adding a task means
a `case` arm in `is_task` and `execute`, a usage line, and a row in `tests/hooks/dev-dispatcher.test.sh`'s
table (the test fails if usage and table disagree).

**`scripts/sync-main.sh`** is the same idea for routine rebasing: no arguments, only `git fetch origin main`
and `git rebase origin/main`, refuses `main`/detached/dirty/already-rebasing, leaves a conflict for the agent
to resolve (`git add -- <paths>`, `GIT_EDITOR=true git rebase --continue`, never `--skip`). Claude's project
settings, `.opencode/opencode.jsonc` and Codex's user-level rules (outside this repo; they already allow `git rebase`) allow it without a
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

**Enabling the plugin side (one-time, user config, not this repo's job):** add `"scripts/dev.sh"`,
`"scripts/sync-main.sh"` and `"scripts/push-branch.sh"` to the plugin's `trustedScripts` and restart OpenCode.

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
already installed** (`playwright-core: "1.61.0"` alongside `@playwright/test`, whose `playwright`
depends on `playwright-core` at an exact version). A range such as `^1.59.1` resolves to the newest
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

### OpenCode permission parity

The policy checker also protects the direct PR-body helper spelling, active-location plugin readiness guidance,
and ordered permission gates for `gh pr review --approve` and `-a`. A broad `gh pr *` allow must not authorize
approval. Script-directory changes intentionally prompt; use `dev.sh log` instead of composing shell filters.
When diagnosing a prompt, correlate recent hook decisions with their route and reason code. Load messages alone
cannot prove the approval hook handled that action.
