---
paths:
  - ".claude/**"
  - "tests/hooks/**"
---

# Hooks And Tooling

What to do, and what enforces it. The incidents, measurements and dead ends behind each section are in
`docs/rules-rationale/hooks-and-tooling.md`, under the same heading (#2005). Narrower rules split out of this file,
each loading for the files it governs: `verification-scheduler.md`, `dev-servers.md`, `task-dispatcher.md`,
`toolchain.md` and `test-selection.md`.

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
  - **PostToolUse**: non-blocking (the tool already ran). stderr feeds back to Claude in the same turn — the pattern `check-src-edit.sh` uses.
- Any other code — non-blocking error; Claude proceeds, stderr surfaces in the transcript.

## Every new hook script needs a smoke test
- A new hook under `.claude/hooks/` gets `tests/hooks/<name>.test.sh` that pipes a blocking JSON input and asserts exit
  2, pipes a passing input and asserts exit 0, and runs in `yarn test:hooks`. Without one, a broken hook (wrong env var,
  wrong jq path) silently does nothing forever.

## Hook authorship checklist (apply before merging any new hook)
- [ ] Reads stdin via `cat` exactly once
- [ ] Uses `jq -r '.tool_input.<field> // empty'` for every field it queries
- [ ] Returns exit 2 on the deny path with a clear stderr message
- [ ] Has matching `tests/hooks/<name>.test.sh` covering pass and block paths
- [ ] Registered in `.claude/settings.json` under the correct `matcher` for the tool it cares about
- [ ] Executable (`tests/hooks/hook-scripts-executable.test.sh`): a hook that lost its executable bit fails with
      "permission denied", which Claude Code treats as non-blocking, so its guard silently stops working

## Agent policy parity (#1231)
- `scripts/check-agent-policy-parity.mjs` (run by `tests/hooks/agent-policy-parity.test.sh`) is a literal
  contradiction detector across `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.claude/rules/*.md`, `.agents/rules/*.md`,
  `.agents/skills/**/*.md`, `.opencode/opencode.jsonc` and `.opencode/commands/*.md`. It fails only when their shared
  command or invariant semantics disagree; it is not a prose linter.
- Its rules include `no-mise-activate`, `wrapper-required` (fenced commands use the mise wrapper), `scripts-exist`,
  `no-pattern-kill`, `canonical-list` (every `.claude/rules/*.md` is in the `CLAUDE.md` Rules Index and routed by an
  `.agents/rules` pointer) and `required-gates-defer-to-impact` (#1362: prose never requires a command that
  `scripts/data/verification-impact.json` gates unless the paragraph points at `yarn verify:impact`). The script is
  authoritative; do not duplicate its rule table in prose.
- Add a rule as one `RULES` entry (`id` + `check`, `scope: 'repo'` if repo-wide) plus a failing fixture in the hook test.

## Pre-push gate: what it runs and how long it takes
- `require-green-before-push.sh` fires for `git push`, `gh pr create` and `gh pr merge` (never `git commit`) and runs
  `scripts/verify-before-push.sh --regular`: `yarn test:regular`, then `yarn build`, sequentially. A plain `git push`
  defers to `.githooks/pre-push` when this worktree's hooks are wired (#1133); `gh` commands always run the verifier.
- **Proof reuse (#1166):** when a passing `yarn verify:pr` proof exists for this exact clean `HEAD`, the gate skips the
  suite and build. Otherwise it runs in the foreground capacity lane.
- **CI** runs the complete default suite once across shards a-d; `merge-gate` requires all four, so the local selection
  never weakens merge coverage.
- **Bash tool timeouts:** `git commit` 30 000 ms; `git push` / `gh pr create` / `gh pr merge` 1 800 000 ms (the gate
  retries a STALL with backoff). If the tool call moves to the background, wait for it; never re-issue the push. The
  hook's own `.claude/settings.json` timeout must stay at or above the verifier's 1800 s budget, because a timed-out hook
  lets the push through unverified.
- The gate verifies the session's worktree (the payload `cwd`'s git toplevel), not `CLAUDE_PROJECT_DIR`; a leading
  `cd <dir> &&` still wins. The hook *script* is read from the main checkout, so a change to it takes effect once the
  main checkout is updated. Pinned by `tests/hooks/require-green-before-push.test.sh` and `tests/hooks/docs-lifecycle.test.sh`.

## Concurrent local verification

Keep three concerns separate (#1166):

1. **Collision locks** only where overlap is invalid: the publication lease (one push/PR verification at a time), the
   ai-long singleton, the worktree-local durable lock.
2. **Host capacity** (counting semaphores) bounds heavyweight Vitest runs: `yarn test`, `test:regular`,
   `test:intensive-simulations`, durable runs and ai-long attempts. `build`, `build:tauri`, focused `vitest run <file>`
   and watch mode are not gated.
3. **Priority:** publication verification has reserved foreground capacity; everything else is background.

- Durable full-suite evidence: `yarn test:durable`, read back with `yarn test:durable:status`. It writes only to this
  worktree's `.verification/`, refuses to replace a live run here, and is valid only for its recorded commit and tree.
  If the terminal stream ends early, the `:status` result is authoritative; never report a completed run as running.
- `yarn test:ai-long`, `yarn test:ai-playability` and `yarn perf:report:durable` are durable by default (#1132) and
  read back with their `:status` scripts. A targeted scenario passes through (`yarn test:ai-long -- -t <id>`).
- Every `:status` reader prints a leading `STATUS: <word>` line (`active` / `passed` / `failed` / `abandoned` /
  `mismatched` / `none`). Script against that line, not exit codes or prose. `abandoned` means the recorded job is dead.
- Lease, capacity-lane, proof-reuse, status, failure-classification and stall-watchdog rules:
  `.claude/rules/verification-scheduler.md` (loads for the verification scripts and their hook tests).

### `verify-before-push.sh` retries a STALL automatically (#1133 follow-up)
- `run_phase` retries only exit 125, up to `VERIFY_STALL_MAX_RETRIES` (2) after `VERIFY_STALL_RETRY_BACKOFF_SECONDS`
  (20), inside the same held lease, then propagates the original 125. Exit 124 and real failures never retry.
- `run-ai-long-horizon.sh` does the same with `AI_LONG_HORIZON_STALL_MAX_RETRIES` /
  `AI_LONG_HORIZON_STALL_RETRY_BACKOFF_SECONDS`. Retry decisions stay with each caller, never in
  `run-under-host-lease.sh` or `run-with-timeout.mjs`. Pinned by `verify-before-push-stall-retry.test.sh` and
  `run-ai-long-horizon-stall-retry.test.sh`.

## Launching and stopping runs on a shared host
- **Never select a process by name or process group** (`pkill`, `killall`, `kill $(pgrep …)`, `… | xargs kill`,
  `kill -- -PGID`): that kills other agents' runs. Stop only a numeric pid you started. Enforced by
  `.claude/hooks/block-pattern-kill.sh`.
- Start durable runs with `yarn verify:launch <scope>` and stop them with `yarn verify:stop <scope>`; both act only on
  this worktree's recorded runs. Details: `.claude/rules/verification-scheduler.md`.

## Dev servers (#1564)
- Start a dev server only with `./scripts/dev-server.sh start` (a raw `yarn dev` / `vite` is blocked), open it with the
  preview's `url` form, and `stop` it when done. Details: `.claude/rules/dev-servers.md`.

## PR bodies

Every PR body lives in `/tmp/pr-bodies/<name>.md` (override with `PR_BODY_DIR`), managed by `scripts/pr-body.sh`:

```bash
./scripts/pr-body.sh new issue-871 --issue 871   # seed a template, prints /tmp/pr-bodies/issue-871.md
# ...edit that file with your editor tool, OR: ./scripts/pr-body.sh write issue-871  (body on stdin)
./scripts/pr-body.sh check  issue-871            # non-empty, no TODO(pr-body), has "## Summary"
./scripts/pr-body.sh create issue-871 --title "feat(x): y (#871)" --base main
./scripts/pr-body.sh update 1190 issue-871       # gh pr edit --body-file
```

- Never improvise a body file elsewhere. Names are validated and the directory must be a real directory you own.
- `check` lists every "Closes/Fixes/Resolves #N" line (never write one for a follow-up MR's issue) and **fails** when the
  body closes an issue that `known-campaign-gaps.ts` still names as an owner: remove or reassign the entry and refresh
  the owner snapshot first (`PR_BODY_GAP_REGISTER` points the check at another register).
- `PR_BODY_FOOTER` appends an attribution line on `create`/`update`. `clean --days N` removes old bodies.
- The project settings already allow `Read/Write/Edit` on `//tmp/pr-bodies/**` (and `//private/tmp/pr-bodies/**`).
  Allowing it for every project is the user's own global config; the repo never edits user-level settings.

## Task dispatcher (`scripts/dev.sh`), `scripts/sync-main.sh` and `scripts/push-branch.sh` (#1256, #1260)
- `scripts/dev.sh` runs a closed task table (`./scripts/dev.sh log <task> [N]` shows a task's saved output); add a task
  as a `case` arm, a usage line and a `tests/hooks/dev-dispatcher.test.sh` row, never a generic runner. Rebase with
  `scripts/sync-main.sh` and publish with `scripts/push-branch.sh`. Details: `.claude/rules/task-dispatcher.md`.

## Yarn version parity (#1460)
- `package.json`, `mise.toml` and `.yarnrc.yml` name the same Yarn version; `./scripts/dev.sh yarn-parity` checks it.
  The worktree command runner, peer dependency and cache rules: `.claude/rules/toolchain.md`.

## Local selections and CI shards (#608, #1075)
- Adding, removing or renaming a default-discovered Vitest test means regenerating `scripts/ci-test-shards.json`;
  `tests/scripts/ci-test-shard-selection.test.ts` fails until you do. The selection table and the steps:
  `.claude/rules/test-selection.md`.

## Heavy simulation tests need an explicit, headroom-sized timeout (#608)
- A test that simulates multiple cities, eras or seeds, builds a timeline, or otherwise does real work never relies on
  Vitest's 5 s default: several agents' suites share this host, so it would fail intermittently under load.
- Size it with `simTimeout(soloWorstCaseMs)` from `tests/helpers/sim-timeout.ts` (6x the solo worst case, floor 15 s).
  Leave a one-line comment with the observed duration and #608 so nobody tightens it back.
- `tests/scripts/heavy-sim-timeouts.test.ts` fails for a test that loops 15+ turns/rounds of a simulation entry point
  on the default. A test whose work length depends on the economy bounds its rounds and fails with an explanation when
  the trajectory moves, rather than timing out.
- Never raise the global Vitest default instead.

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
