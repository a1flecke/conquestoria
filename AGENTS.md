# Repository Guidelines

## Purpose
`AGENTS.md` is the mandatory repository instruction file for every coding
agent working here, including Codex, Claude Code, OpenCode, and future
automated contributors.

Canonical project policy lives in:
- `CLAUDE.md`
- `.claude/rules/*.md`

Claude-specific hook scripts in `.claude/hooks/` are enforcement helpers, not the policy source. Every coding agent must follow the policy files above and run the repo checks listed below.

## Codex Operating Loop
Start new implementation work from a fresh branch or worktree based on the latest `origin/main`. In a new worktree, run `./scripts/setup-git-hooks.sh` before the first commit or push and verify `git config --worktree --get core.hooksPath` returns `.githooks`; run `mise trust` if mise blocks project commands, then `./scripts/run-with-mise.sh yarn install` if Yarn says the project has not been installed.

Before editing, read the rule files that match the files you will touch. While implementing, keep gameplay mutations in canonical systems/helpers, wire player-visible behavior all the way to the live UI/renderer path, and add the smallest regression that proves the exact behavior. Before reporting completion, run the required checks, inspect both committed and uncommitted diffs, and call out any checks you could not run.

## OpenCode Workflow and Permission Hygiene

This repository's normal development work happens in a fresh linked worktree,
never in the `main` checkout. Start every implementation task from the latest
`origin/main`; do not edit, commit, rebase, merge, or switch branches in the
base checkout. Prefer OpenCode's worktree flow; `.opencode/opencode.jsonc` sets
`worktree.directory` to the sibling `../conquestoria-worktrees`, so new
OpenCode worktrees land at `conquestoria-worktrees/<name>`. Reuse your current
worktree for follow-up fixes on the same task instead of creating another. If
Git worktree creation is needed directly, put it in the same sibling directory
(`git worktree add -b <branch> ../conquestoria-worktrees/<name> origin/main`
from the canonical checkout) and use the requester's explicit branch name or
the active agent's approved prefix (Codex uses
`codex/<issue-or-task>-<short-name>`). OpenCode can create a worktree with a
detached HEAD: check `git branch --show-current` and create a named branch
with `git switch -c <branch>` before work, because the approval plugin only
trusts a named non-default branch.

In every new worktree, complete this bootstrap before meaningful work:

1. `./scripts/setup-git-hooks.sh`
2. `git config --worktree --get core.hooksPath` — it must print `.githooks`.
3. `mise trust mise.toml` only if Mise requires trust for this worktree.
4. `./scripts/run-with-mise.sh yarn install` when the worktree needs its own
   generated Yarn PnP map. An unchanged lockfile install is routine; a changed
   `package.json` or `yarn.lock` requires review before installation.

Use one direct shell command per tool call. Do not wrap routine checks in
`echo`, command substitution (`$(...)`), backticks, `&&`, `;`, loops, or shell
variables. The one composition the OpenCode approval plugin accepts (v0.3.2+) is
a closed set of read-only output filters after an already-allowed command:
`[2>&1] | tail -N`, `head -N`, `grep <pattern>` or `wc -l` (at most three);
`tee`, `> file`, `cd … &&`, `awk`/`sed`/`sort` and every other pipe still
prompt. Compare outputs in reasoning instead. This keeps commands auditable and
lets the approval system recognize the narrow safe forms below.

### Common command recipes

- Inspect before work with direct `git status --short --branch`, `git diff`,
  `git log`, `rg`, and the scoped rule files named above.
- Use `./scripts/run-with-mise.sh yarn test --run <mirrored-test-path>` for
  focused tests. For changed `src/` files, first run
  `scripts/check-src-rule-violations.sh <changed-source-paths>` and then
  `./scripts/dev.sh check`, which applies the test-selection rule.
- Run `./scripts/run-with-mise.sh yarn build` whenever TypeScript correctness
  matters. Follow the existing dual-release and domain-specific verification
  requirements; do not substitute bare `yarn`, `npm`, `npx`, or `node`.
- Before a push, PR, or merge, follow `yarn verify:impact`, including the
  durable run and status readback when selected. Inspect both the
  branch diff and the uncommitted diff before reporting completion.

### Task dispatcher: `./scripts/dev.sh` (#1256)

For build, typecheck, tests and verification use `./scripts/dev.sh <task> [paths]` — it is
the canonical form the local approver recognizes when the worktree is trusted and the entire
tracked scripts directory matches `HEAD`:

- `./scripts/dev.sh build`, `typecheck`, `test-all`, `test-regular`, `hooks`, `install`,
  `setup-hooks`, `verify-pr`, `verify-pr-status`, `verify-status`, `durable`, `durable-status`,
  `ai-playability`, `ai-long`, `web-smoke`, `docs-lifecycle`, `verify-impact`, `known-gap-owners` (read-only GitHub check), `known-gap-owners-refresh` (rewrites the owner snapshot), `maintainability-check`, `maintainability-report`,
  `maintainability-baseline` (the last two rewrite a checked-in docs file; see `docs/maintainability-audit.md`) (run it with no arguments for the list).
- Focused tests: `./scripts/dev.sh test tests/systems/city-system.test.ts` (one or more `*.test.ts(x)`
  files or directories under `tests/`; anything else is rejected with the rule it broke).
- Use the `./` form exactly. Do **not** prefix `cd <worktree> &&` (the shell already starts in the
  worktree), and do **not** pipe or redirect build/test output (`| tail`, `2>&1`, `> log`). Filters
  such as `| tail` would be accepted by the plugin, but they are redundant and `> log` is not: the
  dispatcher saves the full output to `.verification/logs/<task>.log`, prints a header with the exit
  status plus the last 60 lines, and `./scripts/dev.sh log <task> [N]` shows more (default 200, max 5000).
- It takes no flags (no `--watch`, no `-t`); anything configurable is a separate task.
- For a one-off check that is not a task (for example `yarn tsc -p <custom tsconfig>`), expect a
  single prompt and choose Allow once. Do not pick Allow always, do not widen the wrapper rule, do
  not use the `bash scripts/run-with-mise.sh` spelling, and do not create an untracked tsconfig or
  script just to get a check run. If the check will recur, propose a fixed `dev.sh` task backed by
  a tracked config instead.
- It is deliberately narrow. Installing or removing a dependency, `node -e`, `npx`, an arbitrary
  `node <file>`, `git push` to `main`, `gh pr merge` and deletions are not tasks, and are expected to ask
  for human approval — do not look for a way around that through `run-with-mise.sh`.

### The local approver plugin and `~/.config/opencode` (every agent)

The OpenCode approver plugin (`a1flecke/opencode-auto-approval`) is a security control configured in the user's
own `~/.config/opencode/opencode.jsonc`. Full rules: `.claude/rules/opencode-config.md`. In short:

- Edit `~/.config/opencode/**` only when the user explicitly asks in this conversation; back it up to
  `~/.config/opencode/backups/` first, change only the requested lines, and never copy anything from it (it holds a
  credential) into a repo, issue, PR or log.
- OpenCode **auto-loads every folder in `~/.config/opencode/plugins/`**, option-less, in addition to the config's
  `plugins` entry. Plugin releases therefore live in `~/.config/opencode/plugin-releases/opencode-auto-approval@<version>`
  and the config's `package` path points there. Never unpack a release, old version or dev checkout into `plugins/`.
- Upgrade = verify the `.sha256` and `gh attestation verify`, unpack read-only, diff the config (only `package`
  changes), restart **only when OpenCode is idle** by stopping the server by its exact pid (never `pkill`), then
  confirm the configured plugin identity at each active location, no `failed to load plugin`, and recent hook
  decisions. A server can initialize multiple locations, so a server-wide load count is not a readiness check.
- `trustedScripts` may list only narrow scripts with fixed behaviour (`dev.sh` and the sync/push helpers). Never list
  `run-with-mise.sh`, `run-under-host-lease.sh`, `run-durable-test-suite.sh` or anything that runs its arguments: the
  approver judges argument shape, so it would auto-approve `gh pr merge` or `git push origin main`.
- The plugin repo is public: issues there stay generic (no private names, paths or secrets).

### Rebase, publish, and pull-request workflow

Work keeps landing on `origin/main`; rebase your branch onto it routinely. The
one-step form is eligible for auto-approval in a trusted worktree with an unchanged tracked scripts directory:
`./scripts/sync-main.sh` (no arguments; it
runs `git fetch origin main` then `git rebase origin/main`, and refuses `main`, a detached HEAD,
a dirty tracked tree and a rebase already in progress). If it reports a conflict, follow its printed
steps. Publish the result with `./scripts/push-branch.sh` (under the same trust and script-integrity conditions): it pushes only
the current branch under the same name, refuses unless the branch contains the latest `origin/main`,
and uses a lease pinned to the remote tip your clone last saw when the branch was rebased, so it
never overwrites a newer push. If it refuses because the remote moved, fetch and inspect that
branch before doing anything else. Hand-written force pushes stay forbidden (see below).

The two-step form is equivalent: issue these as separate direct operations:
`git fetch origin`, then `git rebase origin/main`. Resolve a
conflict, explicitly stage only the resolved non-sensitive paths with
`git add -- <paths>`, then use `GIT_EDITOR=true git rebase --continue`. Never
prefix the initial rebase with `GIT_EDITOR=true`, filter the output of the
`GIT_EDITOR=true … --continue` forms with a pipe, use `git rebase --skip`, select a rebase-merges mode, merge into
the feature branch, or use an arbitrary editor prefix without explaining why
and obtaining approval.

Before an ordinary feature-branch push, inspect only that branch's remote head
with `git ls-remote origin refs/heads/<current-branch>` if needed (checking the
default branch with `git ls-remote origin main` or `refs/heads/main` is also fine), then publish
with `git push origin HEAD`. Never use `+HEAD:...`, `--force`,
`--force-with-lease`, `-f`, tags, deletion refspecs, or an alternate remote
without explicit user authorization. If a normal push rejects because the
remote moved, rebase or ask; do not rewrite remote history.

**`git push` is slow and two-phase. Do not cut it short.** Every push runs through the
pre-push hook (`.githooks/pre-push` → `scripts/verify-before-push.sh --regular`), which
itself runs `yarn test:regular` then `yarn build` sequentially (and may skip both when
a fresh `yarn verify:pr` proof exists for the same clean `HEAD`). The whole hook can
take several minutes on a contended shared host — your tool call must allow at least
the full 1800 s runaway ceiling before the hook itself can finish. A short tool
timeout does NOT abort the underlying hook; it just leaves the test+build running and
the push un-done, after which a second `git push` will queue against the same
foreground capacity lane and re-do both phases. Allow the time, or pre-warm a
`yarn verify:pr` proof for the exact commit you intend to push (it gates the hook to
exit early when one is reusable).

Create a GitHub pull request with
`gh pr create --base main --head <current-branch> --fill`; inspect it with
`gh pr view` and `gh pr checks`. A PR/MR can be created after the required
verification, but an agent must not self-approve, call `gh pr review --approve`,
merge, close, or delete a PR/MR or issue unless the user explicitly authorizes
that exact remote action.

### Shared host: launching, stopping, and PR bodies

Claude, Codex and OpenCode agents run on this one machine at the same time, in different
worktrees, running the same scripts. Two consequences (full detail in
`.claude/rules/hooks-and-tooling.md`, "Launching and stopping runs on a shared host" and "PR
bodies"):

- **Never select a process by name or process group.** No `pkill`, `killall`,
  `kill $(pgrep …)`, `… | xargs kill`, `kill -- -PGID`: they terminate every agent's matching
  run, including another agent's multi-hour `ai-long` run in a different worktree (this has
  already happened). Stop only a specific numeric pid you started, or use
  `./scripts/run-with-mise.sh yarn verify:stop <scope>|--all [--dry-run]`, which acts only on
  pids recorded in *this* worktree's `.verification/` files. `.opencode/opencode.jsonc` denies
  `pkill *`/`killall *`; `.claude/hooks/block-pattern-kill.sh` blocks the same in Claude Code.
- **Launch long verification through the helper.**
  `./scripts/run-with-mise.sh yarn verify:launch <full|ai-long|ai-playability|perf> [--wait] [--force]`
  shows what else is running/queued on the host first, reuses a passing durable result for the
  current clean HEAD (`--force` re-runs anyway), refuses a duplicate or a third concurrent
  run from one worktree, refuses a dirty tree (durable evidence is only valid for the exact tree
  it ran on; do not edit files while a run is in progress), and starts the run detached so it
  survives the tool call. `yarn verify:local:status` is the read-only view of everyone's runs.
- **PR bodies live in `/tmp/pr-bodies/<name>.md` and nowhere else.** Use
  `./scripts/pr-body.sh new <name> [--issue N]`, edit or `write` the file, `check <name>`, then
  `create <name> --title "…" [gh flags]` (or `update <pr> <name>`). Do not create a body file
  anywhere else (no repo-root scratch files, no ad-hoc `/tmp/foo.md`): that directory is the one
  the permission rules allow. Use the shell form `./scripts/pr-body.sh write <name>` if your
  editor tool cannot write outside the repo.

### Permission behavior

Use the canonical commands above before requesting approval. The local
approver automatically recognizes only a trusted GitHub worktree, the current
feature branch, and the exact command forms: direct `git fetch origin`,
`git rebase origin/main`, `git ls-remote origin refs/heads/<current-branch>` (or `main`/`refs/heads/main`),
non-force feature-branch pushes, explicit safe staging, the repository's
verification commands, and filled PR creation. It intentionally asks for
ambiguous, composed, destructive, credentials-related, dependency-changing,
or remote-history-changing operations.

When an expected routine operation still prompts, do not request a broad
"Allow always" rule and do not disguise it with shell composition. In particular
never run `./scripts/run-with-mise.sh node <file>` (it executes arbitrary code):
use the matching `./scripts/dev.sh` task, such as `maintainability-check`, and
if none exists, propose a new fixed task rather than a wider rule. First use a
canonical direct form; if it still prompts, state the exact operation and why
the narrower policy is insufficient. Never remove a worktree, reset/clean,
stash/drop state, alter credentials, publish/deploy, or approve/merge a remote
change without explicit user authorization.

## Project Structure & Module Organization
Core game code lives in `src/`. Use the existing domain split: `src/core/` for shared state and turn flow, `src/systems/` for gameplay rules, `src/renderer/` for Canvas rendering, `src/ui/` for DOM panels, `src/input/` for controls, `src/ai/` for opponents, `src/audio/` for sound, and `src/storage/` for saves. Static assets and PWA files live in `public/`. Tests live in `tests/` and generally mirror `src/` paths, for example `src/systems/map-generator.ts` pairs with `tests/systems/map-generator.test.ts`.

Platform and distribution-specific code lives outside the gameplay core. Use `src/platform/` for browser-vs-Tauri capability boundaries and `src-tauri/` for the macOS shell, bundle config, capabilities, icons, and Rust entrypoint. Shared systems, renderer, UI panels, save format, and storage logic must stay distribution-neutral.

## Build, Test, and Development Commands
All automated coding agents must use the repository wrapper
`./scripts/run-with-mise.sh <command>` for normal project Node/Yarn commands.
Do not invoke bare `yarn`, `npm`, `npx`, or `node` when an equivalent wrapper
command exists.

Prefer the repo wrapper `./scripts/run-with-mise.sh` for project commands. Do not run `eval "$(mise activate bash)"` yourself — agents must use the wrapper. Main commands:

The wrapper always executes `package.json`, project scripts, configuration, sources, hooks, and outputs from the **active worktree**. Each worktree owns its generated Yarn PnP map because it represents that worktree's lockfile; Yarn may share its download cache, but never borrow another checkout's `.pnp.cjs`. Standard focused-test paths remain root-relative, for example `tests/systems/city-system.test.ts`.

- `./scripts/dev-server.sh start` starts the Vite dev server for this worktree (recorded, per-worktree port, self-expiring); `./scripts/dev-server.sh stop` ends it and `status` lists every dev server on the host. Do not start `yarn dev` by hand (#1564).
- `./scripts/github-mcp-podman.sh up|down|status|logs|gemini-config` runs the local GitHub MCP server (GitHub's official image in Podman, HTTP on `127.0.0.1` only, no token in the container) for Gemini. Use it instead of `podman run`; stop only a server you started; never put a GitHub token on a command line or run `gh auth token`; never run bulk Podman destruction (`system reset`, `prune`, `rm --all`). See `docs/github-mcp-podman.md`.
- `./scripts/run-with-mise.sh yarn build` runs `tsc` and then produces a production bundle with Vite.
- `./scripts/run-with-mise.sh yarn test` runs the full Vitest suite and hook smoke tests once. It does not type-check; use `yarn build` for TypeScript validation.
- `./scripts/run-with-mise.sh yarn test:watch` runs Vitest in watch mode during feature work.

For automated-agent command consistency, prefer:

- `./scripts/run-with-mise.sh yarn test --run tests/path/to/file.test.ts`
- `./scripts/run-with-mise.sh yarn build`

For legendary wonder, quest-race, or wonder-panel changes, run:

- `./scripts/run-wonder-regressions.sh`

Dual-release commands:

- `./scripts/run-with-mise.sh yarn build` builds the GitHub Pages/PWA release and must keep `/conquestoria/` asset paths.
- `./scripts/run-with-mise.sh yarn build:tauri` builds the frontend for the Tauri shell with relative asset paths.
- `./scripts/run-with-mise.sh yarn tauri:dev` starts the macOS app in development mode.
- `./scripts/run-with-mise.sh yarn tauri:build:mac` produces the personal unsigned macOS `.app` and `.dmg`.
- `./scripts/run-with-mise.sh yarn tauri:check:mac-artifacts` verifies the expected macOS bundle artifacts exist after a desktop build.
- `./scripts/run-with-mise.sh yarn test:web-smoke` runs the browser smoke test for the shared web frontend.

## Architecture Notes
Systems call canonical helpers directly and follow the import boundaries in `architecture/layers.mjs` and `architecture/module-rules.mjs`. Publish outcomes through EventBus for subscribers such as notification routing and replay; gameplay commands belong in their owning system or turn flow. Shared gameplay consequences must live in canonical system helpers, not only in `main.ts` UI handlers. If the player, AI, and turn loop can all trigger the same outcome, the mutation path should be shared and the UI layer should only add viewer-specific notifications.

Keep gameplay state serializable plain objects, not class instances. Use axial hex coordinates `(q, r)` throughout gameplay code and convert to pixels only inside renderer code. Canvas 2D renders the hex map; DOM/CSS handles UI panels. Mobile-first and offline-first assumptions still apply.

Dual-release rule: GitHub Pages/PWA and macOS/Tauri are distribution layers around one shared game. Do not fork gameplay, UI rules, renderer behavior, or save format for macOS. Release-specific behavior must enter shared code through a small capability interface in `src/platform/`; shared modules must not directly import Tauri APIs or branch on Tauri/macOS globals. If a native-only feature is requested, first decide whether it belongs in the platform layer, a shared capability interface, or a deferred desktop-specific feature.

Commerce rules and extension recipes live in `docs/commerce.md`. The instant marketplace, global world price, and fashion cycle are retired; the seller offer → quote → load → manifest → home-delivery pipeline is the only purchase path.

## Rule Files
If you touch files in these areas, read the matching rule file before editing:

- `src/systems/**`, `src/core/**`, `src/ai/**` -> `.claude/rules/game-systems.md`
- `src/storage/**`, `src/core/game-state.ts`, or a persisted `GameState` field -> `.claude/rules/save-compatibility.md`
- Start placement, start style, homeland choice, geographic map data -> `.claude/rules/start-placement.md`
- `diplomacy-*`, `faction-*`, `trade-*` module ownership and layering -> `.claude/rules/system-module-maps.md`
- War and peace transitions, vassalage, `atWarWith` -> `.claude/rules/diplomacy-war.md`
- Placing a created or re-owned unit (`unit-spawn-placement.ts`, `createUnit`, `withNewOwner`) -> `.claude/rules/spawn-occupancy.md`
- Naval cargo, carriers and based aircraft -> `.claude/rules/transport-cargo.md`
- Civilization elimination -> `.claude/rules/civ-elimination.md`
- `src/core/round-phases/**`, `src/core/turn-manager.ts` -> `.claude/rules/round-phases.md`
- `public/sw.js`, `scripts/version-sw-cache.mjs` -> `.claude/rules/service-worker.md`
- `src/ui/**`, `src/renderer/**`, `src/main.ts` -> `.claude/rules/ui-panels.md`
- `src/systems/**`, `src/core/**` for mechanic-completeness, wonder-race, and storage rules -> `.claude/rules/strategy-game-mechanics.md`
- `src/**` -> `.claude/rules/end-to-end-wiring.md`
- `docs/superpowers/specs/**`, `docs/superpowers/plans/**`, or any spec-driven implementation -> `.claude/rules/spec-fidelity.md`
- `src/**` or `docs/superpowers/**` for partial MR/slice work -> `.claude/rules/incremental-mr-completion.md`
- `.claude/**` or `tests/hooks/**` -> `.claude/rules/hooks-and-tooling.md`
- The verification lease, capacity lanes, proof reuse, stall watchdog, `verify:launch` / `verify:stop` -> `.claude/rules/verification-scheduler.md`
- `scripts/dev-server.sh` and its hooks -> `.claude/rules/dev-servers.md`
- `scripts/dev.sh`, `scripts/sync-main.sh`, `scripts/push-branch.sh` -> `.claude/rules/task-dispatcher.md`
- `scripts/run-with-mise.sh`, Yarn version, peer dependencies, `vite.config.ts` -> `.claude/rules/toolchain.md`
- Local test selections and CI shards -> `.claude/rules/test-selection.md`
- `src/input/**`, primary action controls/controllers, or `tests/e2e/**` interaction helpers -> `.claude/rules/input-reliability.md`
- `src/renderer/**` -> `.claude/rules/renderer-invalidation.md`
- Balance (yields, costs, movement, unrest, logistics, city-states, production, pacing) -> the matching `.claude/rules/balance-*.md` file; each file's `paths:` frontmatter lists the files it governs
- `src/renderer/sprites/**` -> `.claude/rules/sprites.md`
- `scripts/github-mcp-podman.sh`, `docs/github-mcp-podman.md`, or anything that runs Podman or the GitHub MCP server -> `.claude/rules/github-mcp-podman.md`

Use `CLAUDE.md` for repo-wide architecture, command, and gameplay conventions.

**Documentation authority (#1024):** source + tests + the canonical rules describe what exists; `docs/superpowers/{plans,specs}/` contain only active work and cited rationale (listed in `docs/docs-lifecycle-manifest.json`); delivered plans are deleted, not annotated — git history is the archive. See `.claude/rules/spec-fidelity.md` ("Plan And Spec Lifecycle").

When writing or updating implementation plans for interactive UI, queueing, or recommendation surfaces, also read `docs/superpowers/plans/README.md` and include its guardrail sections in the plan.

## Required Verification
`./scripts/run-with-mise.sh yarn test` does not type-check. Run `./scripts/run-with-mise.sh yarn build` whenever TypeScript correctness matters, and always before `git push`, PR creation, or merge.

Run `./scripts/run-with-mise.sh yarn verify:impact` to list the evidence a given change requires before you run it (it reports requirements; it never launches them).

**`verify:impact` is the single executable verification contract (#1362).** Its map, `scripts/data/verification-impact.json`, decides which evidence is *required*; this file, `CLAUDE.md` and `.claude/rules/**` explain why that evidence exists and must not define a second required-gate matrix (`scripts/check-agent-policy-parity.mjs` fails a prose requirement for a gated command the map does not own). What the map lists under "Optional diagnostics" is useful, never required, and never a merge gate. Durable evidence stays reusable: read a runner's `:status` for the same `HEAD` before launching it again.

If a push or long-running verification returns incomplete output, treat it as
**incomplete**, not successful: preserve its terminal session ID, inspect the live process,
and poll that same session until it supplies an exit code and normal completion summary.
Never start a second equivalent verification command while the first process may still be
running. If the process exits but its status cannot be recovered, report verification as
inconclusive rather than retrying automatically or claiming it passed. Never start a
second push while the first pre-push hook may still be running.

**The pre-push hook runs in two sequential phases — do not stop early on the first "ok".**
`.githooks/pre-push` calls `scripts/verify-before-push.sh --regular`, which runs
**`yarn test:regular` then `yarn build`** in sequence (each `run_phase` blocks the next —
see `scripts/verify-before-push.sh` and `.claude/rules/hooks-and-tooling.md`, "Pre-push
gate: what it runs and how long it takes"). Seeing `Test Files N passed` and the final
`ok` does NOT mean the push has completed or even started; it only means the test phase
passed. The `yarn build` phase then runs the production bundle before the hook exits and
`git push` actually performs the network upload. The whole pre-push hook can take 3–10
minutes on a contended shared host. Concretely:

- A 120 s tool timeout on the `git push` call will cut the bash call off while the
  build phase is still running, the push never happens, and the next attempt will sit
  through both phases again. Allow the full `--regular` budget (the local pre-push gate
  is bounded at 1800 s — see the same rule file).
- If your tool timeout fires mid-push, do NOT immediately re-issue `git push`. First
  check whether the previous attempt is still running (`ps`, `.verification/`, or just
  `git ls-remote origin refs/heads/<current-branch>`); if the local branch has not yet
  appeared on the remote, the previous attempt is still in either the test or build
  phase and a second concurrent push will race the foreground capacity lane. Either
  wait for the in-flight call to complete or pass `--no-verify` deliberately after
  confirming `verify:pr` already proved the same clean HEAD.
- The "ok" line that appears at the end of `verify-before-push.sh`'s output is the
  proof the gate passed; the very next line is `git push` itself doing the upload.
  Until that line prints (and `git push` exits 0), the branch is not on the remote.

After editing files under `src/`, run:

- `scripts/check-src-rule-violations.sh path/to/changed-src-file.ts [more changed src files...]`
- `./scripts/dev.sh check`

Test-selection rule (`scripts/edit-check.mjs`, #2000):

- `./scripts/dev.sh check` runs an incremental `tsc` and, for the worktree's changed files, every changed test, the
  mirrored test `tests/foo/bar.test.ts` of each changed `src/foo/bar.ts`, and the tests of its direct importers (one
  importer level). It leaves the heavy simulation files of the regular selection to CI.
- The importers are spent against a measured-time budget (#2116): changed and mirrored tests always run; direct
  importers, cheapest first by their time in `scripts/ci-test-shards.json`, up to 10 importers and 15 estimated seconds; second-level
  importers only when all direct ones fit. CI runs the deferred default tests. The edit check uses at most 2
  workers.
- A Stop hook runs the same check once per turn that changed something and reports a failure in that turn.
- If nothing targeted is selected for the changed area, run the smallest existing relevant test file in the same domain directory.
- If no targeted test can be identified confidently, run `./scripts/run-with-mise.sh yarn test`.

CI-shard rule for agents:

- Before adding, removing, or renaming a default-discovered Vitest test, place it by the CI-selection table in `.claude/rules/test-selection.md`, refresh `scripts/ci-test-shards.json` through `yarn test:profile:default` then the explicit four-name `yarn test:ci-shards:allocate`, and run `tests/scripts/ci-test-shard-selection.test.ts`. Every default-discovered test must appear in exactly one CI shard. For a measured critical-shard split, retain every noncritical assignment byte-for-byte, use successful retained GitHub JSON reporter timings only for the critical shard, pass all retained names through `--fixed-shards`, and allocate only the critical shard plus its new companion; never guess from file counts, raise timeouts, or weaken tests.
- Classify a costly multi-city, multi-era, multi-seed, or long-running simulation in the local `intensive-simulations` selection as well; that local classification is independent of its required CI shard assignment.
- Keep browser coverage under `tests/e2e/` and the browser workflow; never put it in a Vitest CI shard. Keep shell hook coverage under `tests/hooks/` and run `yarn test:hooks`.

Hosted macOS packaging is conditional: keep the authoritative path policy in
`scripts/desktop-build-inputs.mjs`, test it in
`tests/scripts/desktop-build-inputs.test.ts`, and protect its workflow wiring
in `tests/hooks/verification-config.test.sh`. Add a path only when changing it
can break the Tauri package itself; workflow-only, test, docs, ordinary
gameplay/UI, and unrelated script changes must not trigger hosted macOS.
`tauri-frontend-build` and merge-gate coverage remain required on every PR.

Before publication use `yarn verify:impact` for local evidence. The protected
`merge-gate` requires all default Vitest shards, hook shards, browser smoke
and both frontend builds. Verification infrastructure changes retain a local
durable run as selected by the map. Never treat a focused run as a full proof.

For agent-driven full-suite verification, do not use plain `yarn test` as
completion evidence: terminal output may be truncated after the process has
already completed. `yarn test:durable` runs the same complete suite while
persisting worktree-local evidence under the ignored `.verification/`
directory. Confirm it with `yarn test:durable:status`; it accepts a result
only when it passed for the current `HEAD` and working tree. Plain `yarn test`
remains appropriate for interactive/local investigation where durable evidence
is not being used to support a completion claim.
If durable-run terminal output is incomplete, run `yarn test:durable:status`
before inspecting processes: a completed status result is authoritative even
when streamed output was truncated. Inspect the process tree only when status
reports an active run; do not call a completed durable run "still running"
solely because its terminal stream ended early.
Never chain `yarn build && yarn test` in one terminal session. Run the build
separately, then use `yarn verify:pr` followed by `yarn verify:pr:status` for
a bounded build-plus-durable-suite proof. The result is worktree/HEAD-bound
and records elapsed time. Exceeding 480 seconds is a latency-SLO warning
(host contention), not a failure; only a runaway past 1800 seconds fails
(#1166). When that run passed on a clean worktree, the pre-push gate reuses
it as proof for the same `HEAD` and skips its redundant regular suite and
build -- so run `yarn verify:pr` on the exact commit you are about to push.
If a push terminal stream is incomplete after its process exits, verify the remote branch ref equals local `HEAD` before treating the push as successful; do not infer success from partial hook output.
Do not point two worktrees at a shared durable-artifact directory. Heavy
Vitest runs are admitted through host capacity lanes (#1166,
`.claude/rules/verification-scheduler.md` -> "Capacity lanes, collision locks,
and proof reuse"): push/PR verification uses a reserved foreground slot,
and everything else (`yarn test`, `test:durable`, `test:ai-long`) shares
background slots, so a long diagnostic never blocks a push. If a command
says it is waiting for a slot, run `yarn verify:local:status` to see who
holds it instead of retrying. None of this touches `.verification/` or any
Vite/Vitest cache.

When `HEAD` is ahead of `origin/main`, also review both:

- `git diff --stat origin/main...HEAD`
- `git diff --stat`

If either diff includes source changes, inspect the full diff before concluding review is complete.

After editing `.claude/hooks/**`, `.claude/settings.json`, `tests/hooks/**`, `scripts/**` or `.githooks/**`, run (the local push gate runs it only for such a change, #2110; CI always does):

- `./scripts/run-with-mise.sh yarn test:hooks`

When touching `src/platform/**`, `src-tauri/**`, Vite distribution config, service worker registration, or save import/export:

- run `scripts/check-src-rule-violations.sh` for any changed `src/` files
- run the mirrored platform/storage/UI tests
- run `./scripts/run-with-mise.sh yarn build`
- run `./scripts/run-with-mise.sh yarn build:tauri`
- if Tauri packaging changed, run `./scripts/run-with-mise.sh yarn tauri:build:mac` and `./scripts/run-with-mise.sh yarn tauri:check:mac-artifacts`

Before claiming dual-release work is complete, confirm the web build still uses `/conquestoria/` and the Tauri build uses relative asset paths.

## Coding Style & Naming Conventions
Follow `.editorconfig`: UTF-8, LF endings, 2-space indentation, final newline. Write TypeScript modules with one clear responsibility per file. Prefer kebab-case filenames such as `city-system.ts` and `fog-of-war.ts`; keep tests named `*.test.ts`. For DOM updates, use `textContent` or `createTextNode()` instead of `innerHTML`.

## Testing Guidelines
Vitest is the test runner. Add tests beside the relevant domain under `tests/`, and mirror the source directory structure. Cover deterministic gameplay behavior, especially systems that affect turn order, diplomacy, combat, map generation, or save persistence. Do not use `Math.random()` in game logic; seeded randomness is required so tests stay reproducible.

When fixing a bug or implementing from a plan/spec, add at least one regression test for the exact failure mode before changing production code. Assert the fixture's prerequisites, then exercise the live choice or execution path. A test that fails for the expected reason before the fix establishes the red baseline. Continue to implementation and rerun after a meaningful change. Apply retry limits to repeated unexpected failures. When a shared helper's semantics caused the bug, inspect its other callers and cover those with the same faulty assumption.

If you introduce a new owner/faction or neutral hostile actor such as `rebels`, add an interaction test covering AI or player handling of that owner. If a rule in a spec is conjunctive, such as "A and B must both be true", write a negative test proving that only `A` or only `B` is insufficient.

When adding or changing a trainable unit, keep AI integration catalog-driven: generic coverage must prove every trainable unit has strategic roles, enters eligible production candidates, and participates in research planning. Model upgrade chains with explicit typed `upgradesTo` metadata; never infer a target merely because units share a technology ID. Derive air, transport, and spy test sets from definitions or shared predicates instead of hardcoded rosters.

When adding or changing a building or national project, generic coverage must prove every currently eligible building enters AI production candidates. Empire-unique availability must include both completed and queued projects through `getReservedNationalProjectKeys`, and tests must prove two cities cannot queue the same project. National-project effects are empire-wide: test that the host city does not receive a duplicate local yield and that the city panel labels the scope.

When adding or changing a legendary wonder, keep AI selection definition-driven and test eligibility, simultaneous-investment limits, global uniqueness, and no same-civ self-competition. A new wonder must not require an ID-specific AI branch unless its typed metadata introduces genuinely new semantics.

If a UI panel is the only place a player can inspect or trigger a full catalog of actions, tests must prove every actionable item remains reachable. Recommendation or prioritization may reorder the surface, but it must not silently hide lower-ranked items unless there is an explicit secondary affordance such as `Show all` that is itself tested.

If a panel action changes state that the same panel renders, add a regression that performs the interaction and asserts the visible panel updates immediately. Do not treat HUD updates or underlying state mutation as sufficient proof for panel correctness.

If you add a derived UI helper or label such as `next layer`, `reachable`, `recommended`, or `available soon`, add a negative test that proves items outside that semantic boundary remain hidden.

If you add or modify a player-visible queue, tests must verify both data integrity and rendered behavior: active item, queued order, ETA text when relevant, and visible post-action state after reorder/remove.

If you extract an existing player-visible launcher, modal, or setup flow into a shared UI helper, wire the live caller to that helper in the same change. Do not leave the old inline path active while only testing the new helper in isolation.

If an extracted flow previously blocked on invalid input or showed a warning, preserve the intended validation behavior unless the user or spec explicitly changes it. Do not preserve inherited bugs just because they were already present.

If you discover an inherited player-visible bug while extracting or refactoring a flow, either fix it in the same change or pause and get a user decision to defer it into a GitHub issue with reproduction steps, impact, and implementation notes.

When a gameplay rule is attached to combat resolution, camp destruction, capture, or any other actor-agnostic state change, add parity coverage for the human path and at least one non-human path (`AI`, `turn-manager`, or another system caller). Do not treat a UI handler as the only execution path for game-state history or progression rules.

If a system seeds local placeholders or project shells ahead of true eligibility, do not treat those seeded records as actionable by default. UI guidance, AI prioritization, and recommendation systems must use a shared helper that filters seeded state down to currently reachable opportunities.

For globally unique content with local per-city state, test both invariants separately:
- global uniqueness across different civilizations
- no self-competition within the same civilization unless the spec explicitly allows it

Viewer-scoped intel must be stored at the same granularity the player actually earned. Do not reuse richer live objects to render persistent intel surfaces.

Emit gameplay events from the mutation or an explicit before/after diff. Do not re-derive one-time events by scanning final state for a phase/value.

When adding or changing legendary wonder rules:
- encode new semantics in typed definition metadata before adding `stepId`-specific evaluator branches
- do not use wonder step prose to imply host-city versus empire scope; encode it in metadata
- do not use `map-discoveries` without explicit `discoveryTypes`; the evaluator must never infer discovery scope from quest text
- if a gameplay event should advance wonder progress, record it in `legendaryWonderHistory` at the event source instead of reconstructing it later
- normalize newly seeded wonder projects immediately so the same turn shows current progress and buildability
- keep existing seeded projects in sync with current definition descriptions and completion truth so UI/save state does not drift from the roster
- if AI or another non-player system can abandon or resolve multiple projects in one turn, process the full set instead of early-returning after the first match

## Commit & Pull Request Guidelines
Recent history uses concise Conventional Commit style, often with scopes, for example `fix(m5): wire marketplace supply/demand from game state` or `docs: triage open issues`. Keep commit subjects imperative and specific. PRs should explain gameplay impact, list tests run, link the relevant issue or milestone, and include screenshots when UI or rendering changes are visible.

When adding a new unit or building type with a sprite, add one line to `UNIT_SPRITE_CATALOG` or `BUILDING_SPRITE_CATALOG` in `src/renderer/sprites/sprite-catalog.ts` in the same PR — the catalog coverage test enforces this.

## Spec Fidelity
When working from `docs/superpowers/specs/` or `docs/superpowers/plans/`, preserve the exact gameplay contract unless the user explicitly changes it. Do not broaden gated mission effects, relax resolution conditions, or leave bonus-effect fields partially wired. Review branch work against both `origin/main...HEAD` and the local uncommitted delta, not just untracked files, before claiming review coverage.
