---
paths:
  - ".claude/**"
  - "tests/hooks/**"
---

# Hooks And Tooling

What to do, and what enforces it. The incidents and dead ends behind each section:
`docs/rules-rationale/hooks-and-tooling.md`, same heading (#2005). Narrower rules split out of this file,
each loading for the files it governs: `verification-scheduler.md`, `dev-servers.md`, `task-dispatcher.md`,
`toolchain.md` and `test-selection.md`.

## PreToolUse / PostToolUse hooks read JSON from stdin
- Hooks get **no** env var holding the tool input (`CLAUDE_TOOL_INPUT` does not exist). Read stdin once
  (`INPUT=$(cat)`) and query it with `jq -r '.tool_name'`, `jq -r '.tool_input.file_path // empty'` or
  `jq -r '.tool_input.command // empty'`. Source: https://code.claude.com/docs/en/hooks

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
- [ ] Reads stdin once; every field via `jq -r '.tool_input.<field> // empty'`
- [ ] Exit 2 with a clear stderr message on the deny path; a `tests/hooks/<name>.test.sh` covers pass and block
- [ ] Registered in `.claude/settings.json` under the right `matcher`
- [ ] Executable (`hook-scripts-executable.test.sh`): "permission denied" is non-blocking, so the guard silently stops

## Agent policy parity (#1231)
- `scripts/check-agent-policy-parity.mjs` (`tests/hooks/agent-policy-parity.test.sh`) detects literal contradictions
  in shared command and invariant semantics across the agent instruction files; it is not a prose linter, and the
  script, not prose, is the rule table. Among its rules: `canonical-list` (every `.claude/rules/*.md` is in the
  `CLAUDE.md` Rules Index and routed by an `.agents/rules` pointer) and `required-gates-defer-to-impact` (#1362: prose
  never requires a command that `scripts/data/verification-impact.json` gates unless it points at `yarn verify:impact`).
- Add a rule as one `RULES` entry plus a failing fixture in the hook test.

## Pre-push gate: what it runs and how long it takes
- `require-green-before-push.sh` fires for `git push`, `gh pr create` and `gh pr merge` (never `git commit`) and runs
  `scripts/verify-before-push.sh --regular` (regular selection, then the build). A plain `git push` defers to
  `.githooks/pre-push` when this worktree's hooks are wired (#1133). A passing `yarn verify:pr` proof for this exact
  clean `HEAD` is reused (#1166). CI runs the complete suite across shards a-d, all required by `merge-gate`.
- **Bash tool timeouts:** `git commit` 30 000 ms; push / `gh pr create` / `gh pr merge` 1 800 000 ms. If the call moves
  to the background, wait; never re-issue the push. The hook's `.claude/settings.json` timeout stays at or above the
  verifier's 1800 s budget, because a timed-out hook lets the push through unverified.
- The gate verifies the payload `cwd`'s worktree; the hook *script* is read from the main checkout, so a change to it
  takes effect once main is updated (`require-green-before-push.test.sh`).

## Concurrent local verification

Collision locks only where overlap is invalid, host capacity for heavyweight Vitest runs, and reserved foreground
capacity for publication (#1166); the rules are in `.claude/rules/verification-scheduler.md`.

- Durable full-suite evidence: `yarn test:durable`, read back with `yarn test:durable:status`; it is valid only for its
  recorded commit and tree. When the terminal stream ends early, `:status` is authoritative; never report a completed
  run as running. `yarn test:ai-long`, `yarn test:ai-playability` and `yarn perf:report:durable` are durable too (#1132).
- Script against each `:status` reader's leading `STATUS: <word>` line, never exit codes or prose.

### `verify-before-push.sh` retries a STALL automatically (#1133 follow-up)
- Only exit 125 is retried, a bounded number of times inside the same lease, by `verify-before-push.sh` and
  `run-ai-long-horizon.sh` themselves; never in `run-under-host-lease.sh` or `run-with-timeout.mjs`. Exit 124 and real
  failures never retry (`verify-before-push-stall-retry.test.sh`, `run-ai-long-horizon-stall-retry.test.sh`).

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
- Every PR body lives in `/tmp/pr-bodies/<name>.md` (`PR_BODY_DIR` overrides), managed by `scripts/pr-body.sh`
  `new | write | check | create | update | clean`. Never improvise a body file elsewhere.
- `check` lists every "Closes/Fixes/Resolves #N" line (never one for a follow-up MR's issue) and **fails** when the body
  closes an issue that `known-campaign-gaps.ts` still names as an owner. `PR_BODY_FOOTER` appends attribution.
- The project allows `Read/Write/Edit` on `//tmp/pr-bodies/**`; the repo never edits user-level settings.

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
- A test that simulates cities, eras, seeds or a timeline never relies on Vitest's 5 s default (shared hosts make it
  flaky). Use `simTimeout(soloWorstCaseMs)` (`tests/helpers/sim-timeout.ts`) with a comment giving the observed duration
  and #608. `tests/scripts/heavy-sim-timeouts.test.ts` flags 15+ simulated turns on the default. Never raise the global
  default.

## Worktree setup: trust mise before the first push
- Run `mise trust <worktree>/mise.toml` right after creating a worktree (`EnterWorktree` does not);
  `run-with-mise-worktree.test.sh` fails until you do.

### OpenCode permission parity
- The policy checker also guards the direct PR-body helper spelling and the ordered permission gates for
  `gh pr review --approve` / `-a`: a broad `gh pr *` allow must never authorise approval. When diagnosing a prompt,
  correlate the recent hook decision's route and reason code; load messages alone prove nothing.
