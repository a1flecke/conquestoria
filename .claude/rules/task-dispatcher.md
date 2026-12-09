---
paths:
  - "scripts/dev.sh"
  - "scripts/sync-main.sh"
  - "scripts/push-branch.sh"
  - "tests/hooks/dev-dispatcher.test.sh"
  - "tests/hooks/sync-main.test.sh"
  - "tests/hooks/push-branch.test.sh"
---

# Task Dispatcher Rules

Split out of `hooks-and-tooling.md` (#2005): `scripts/dev.sh`, `scripts/sync-main.sh` and `scripts/push-branch.sh`. Why: `docs/rules-rationale/hooks-and-tooling.md`.

## What the three scripts may do
- `./scripts/dev.sh <task> [test paths]` runs a closed task table, each a hard-coded argv through
  `scripts/run-with-mise.sh`, so an approval layer can trust one script by name. Output goes to
  `.verification/logs/<task>.log` with a header and the last 60 lines; `./scripts/dev.sh log <task> [N]` shows more.
- `run-with-mise.sh` is deliberately **not** the trusted script: it ends in `mise exec -- "$@"`, so trusting it would
  trust any command. `dev.sh` contains no `eval`, no `sh -c`, no `"$@"` in command position and no git, gh, rm or kill.
  Never add a task for dependency changes, `node -e`, `npx`, git, gh, deletion, process signalling or release.
- The OpenCode approver runs a trusted script unprompted only for `./scripts/dev.sh` plus plain path-like arguments
  with no shell composition and no change under `scripts/` from `HEAD`. Hence hyphenated task names, no flags, and
  output captured by the script itself.
- `validate_test_path` is the one legality source for `test` paths (under `tests/`, exists, no `..`, no hidden
  component, no symlink, ends `.test.ts`/`.test.tsx`); a refusal exits 2.
- Adding a task: a `case` arm in `is_task` and `execute`, a usage line, and a row in
  `tests/hooks/dev-dispatcher.test.sh`'s table (the test fails if usage and table disagree).
- **`scripts/sync-main.sh`**: no arguments; only `git fetch origin main` and `git rebase origin/main`; refuses `main`,
  detached, dirty or mid-rebase. On a conflict: `git add -- <paths>`, `GIT_EDITOR=true git rebase --continue`, never
  `--skip`. Pinned by `tests/hooks/sync-main.test.sh`.
- **`scripts/push-branch.sh`**: no arguments; pushes only `HEAD:refs/heads/<current branch>` to `origin`; refuses
  `main`/`master`, detached HEAD, a rebase in progress, or a branch without the latest `origin/main`. A rebased branch
  uses `--force-with-lease` pinned to the remote tip this clone last saw, only after `git ls-remote` confirms it. Never
  widen it to an unpinned lease, never `--no-verify`. Raw `git push --force*` stays denied/asking. Pinned by
  `tests/hooks/push-branch.test.sh`.
- The OpenCode side (adding the three scripts to `trustedScripts`) is the user's config, not this repo's.
