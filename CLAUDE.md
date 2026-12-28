# Conquestoria

Civilization-building strategy game. TypeScript + Canvas 2D + Vite.

## Agent Policy

**NEVER use subagents or parallel agents.** Execute all tasks inline in the current session. Do not spawn Agent tool calls, fork subagents, or delegate to parallel workers for any reason.

## Worktree Policy

**ALL implementation work MUST happen in a git worktree.** At the start of every coding session:
1. Check if already in a worktree (`git worktree list`).
2. If not, create one via `EnterWorktree` tool BEFORE writing any code.
3. Never write code on `main` or on a feature branch in the main working tree — always use a worktree.
4. After creating a new worktree, run `./scripts/setup-git-hooks.sh` (or `./scripts/dev.sh setup-hooks`) immediately, then verify `git config --worktree --get core.hooksPath` returns `.githooks` — a worktree without this has its hooks silently resolve to `main`'s checkout or the plain git default, and `#608`'s investigation found this had regressed on 12 already-active worktrees.
5. Also run `mise trust <worktree-path>/mise.toml` before the first push — otherwise the `run-with-mise-worktree.test.sh` smoke test will block the push.

This is enforced by the user and is not optional. Hooks enforce it too (#2008): `block-main-checkout-edit.sh` refuses a Write/Edit in the main checkout, `.githooks/pre-commit` refuses a commit there, and `check-worktree-setup.sh` reports a missing step 4 or 5 at session start. `block-mise-activate.sh` makes sure a command never runs `mise activate`.

## Commands

**Always use `./scripts/run-with-mise.sh yarn <cmd>` — never `eval "$(mise activate bash)" && yarn <cmd>`.** Spell it exactly `./scripts/run-with-mise.sh`, not `bash scripts/run-with-mise.sh`. Use the canonical direct form across agents; plugin compatibility with legacy spellings is not a reason to vary it. Prefer `./scripts/dev.sh <task>` where a task exists.

- `./scripts/dev.sh <task> [paths]` — **Preferred for build/test/verify** (#1256): a narrow dispatcher with a fixed task table (`build`, `typecheck`, `check`, `test <tests/… paths>`, `test-all`, `test-regular`, `hooks`, `install`, `setup-hooks`, `verify-pr`, `verify-pr-status`, `verify-status`, `durable`, `durable-status`, `ai-playability`, `ai-long`, `web-smoke`, `docs-lifecycle`, `verify-impact`, `yarn-parity`, `known-gap-owners`, `known-gap-owners-refresh`, `maintainability-check|report|baseline`). No flags and no pipes needed: output is saved to `.verification/logs/<task>.log`, the last 60 lines print, and `./scripts/dev.sh log <task> [N]` shows more. Run it without arguments for the list. Details: `.claude/rules/hooks-and-tooling.md` → "Task dispatcher".
- `./scripts/dev.sh check` — **The edit-time check (#2000):** incremental `tsc` plus the mirrored and direct-importer tests of this worktree's changed files, the importers bounded by a measured-time budget (#2116; `scripts/edit-check.mjs`). A Stop hook (`.claude/hooks/edit-check-on-stop.sh`) runs it once per turn that changed something and reports a failure in the same turn; `CONQUESTORIA_EDIT_CHECK=off` disables it.
- **Never `./scripts/run-with-mise.sh node <file>`** (e.g. the maintainability audit): it runs arbitrary code, is deliberately not pre-approved, and prompts. Use the matching `dev.sh` task. `./scripts/check-src-rule-violations.sh <src paths>` is pre-approved as written. If another routine command still prompts, do **not** pick "Allow always" or widen the wrapper rule — state the command and propose a fixed `dev.sh` task (a `case` arm, usage line and test-table row) instead.
- `./scripts/sync-main.sh` — **Bring your branch up to date with `origin/main`** (fetch + rebase, no arguments; auto-approval requires a trusted worktree and an unchanged tracked scripts directory; refuses `main`, a dirty tree, a detached HEAD). Run it whenever work has landed on `origin/main`; on a conflict resolve, `git add -- <paths>`, then `GIT_EDITOR=true git rebase --continue`.
- `./scripts/push-branch.sh` — **Publish the current feature branch**, including after a rebase (#1260; no arguments; auto-approval requires a trusted worktree and an unchanged tracked scripts directory). It pushes only the current branch to `origin` under the same name, requires the branch to contain the latest `origin/main` (run `sync-main.sh` first), and for a rebased branch uses a lease pinned to the remote tip this clone last saw, so another agent's newer push is never overwritten. Raw `git push --force*` stays denied/asking.
- `./scripts/dev-server.sh start|stop|status|reap` — **The only way to start a dev server** (#1564). Serves THIS worktree on its own port, prints the URL, worktree and branch, and records itself; it stops itself after 2 h, when the worktree is removed and at session end. Open it with the browser preview's `url` form (`preview_start {url: …}`) — the preview's own `name` form serves the folder the session was *launched* in, not the worktree you entered. Run `stop` when you finish. A raw `yarn dev` / `vite` Bash call is blocked by `.claude/hooks/block-raw-dev-server.sh`. Details: `.claude/rules/hooks-and-tooling.md` → "Dev servers".
- `./scripts/github-mcp-podman.sh up|down|status|logs|gemini-config` — **The only way to run the local GitHub MCP server** (GitHub's official image in Podman, Streamable HTTP on `127.0.0.1` only, no token in the container) for a Gemini client. Stop only a server you started; never hand-start the image, never put a GitHub token on a command line, never run `gh auth token`, never `podman system reset|prune` or `rm|stop|kill --all` (blocked by `.claude/hooks/block-unsafe-podman.sh`). Rules: `.claude/rules/github-mcp-podman.md`; usage: `docs/github-mcp-podman.md`.
- `mise run spanner:up|down|status|logs` & `mise run spannercg:up|index|sync|status|config` — **Local-only Spanner Omni + SpannerCG code graph** (`scripts/spanner-omni.sh`, `scripts/spannercg.sh`, `127.0.0.1` loopback only). **Local agents:** when `spannercg_*` MCP tools are available in-session, prefer them for call chains, symbol references, and blast-radius exploration before broad grep sweeps; never hand-start `spanner-omni` or use `--network host` (blocked by `.claude/hooks/block-unsafe-podman.sh`), and stop only what you started. **Cloud / remote / CI agents** (no local `127.0.0.1` Spanner Omni or no `spannercg_*` MCP tools in-session): skip SpannerCG completely — do not probe localhost, run `mise run spanner*`, or install `@google-cloud/spannercg`; use normal search/read tools directly. Rules: `.claude/rules/spanner-code-graph.md`; usage: `docs/spanner-code-graph.md`.
- `./scripts/run-with-mise.sh yarn build` — Production build
- `./scripts/run-with-mise.sh yarn test` — Full Vitest and hook suite without type checking. Follow `yarn verify:impact` before publication. CI requires all default shards and hooks at the protected merge gate. Use durable evidence when the map selects a local full run.
- `./scripts/run-with-mise.sh yarn test:durable` — Run the complete suite and persist its result in this worktree's ignored `.verification/` directory. Use this for agent-driven full-suite checks when terminal output might be interrupted; it removes stale completed evidence before it starts, refuses to replace a live run in the same worktree, and records the tested HEAD plus exit code.
- `./scripts/run-with-mise.sh yarn test:durable:status` — Accept durable evidence only when it passed and belongs to the current `HEAD` and working tree; otherwise it exits non-zero and explains why.
- `./scripts/run-with-mise.sh yarn test:regular` — Run the local push-gate selection, excluding expensive simulation coverage.
- `./scripts/run-with-mise.sh yarn test:intensive-simulations` — Run the expensive local simulation selection.
- `./scripts/run-with-mise.sh yarn test:ci:shard-a` / `test:ci:shard-b` / `test:ci:shard-c` / `test:ci:shard-d` / `test:ci:shard-corpus` — Run one CI shard (A–D balanced, campaign isolated); these are not local tiers.
- `./scripts/run-with-mise.sh yarn test:watch` — Run tests in watch mode
- `./scripts/run-with-mise.sh yarn verify:launch <full|ai-long|ai-playability|perf> [--wait] [--force]` — Start a durable verification run detached, after showing who else is running on the host; when the worktree is clean and a durable result for this HEAD already passed, it reuses it (`Reusing durable …`; `--force` re-runs anyway); refuses duplicates, a dirty tree (without `--allow-dirty`) and pile-ons.
- `./scripts/run-with-mise.sh yarn verify:stop <scope>|--all [--dry-run]` — Stop **only this worktree's own** durable runs, by recorded pid.
- `./scripts/run-with-mise.sh yarn verify:local:status` — See every agent's active/queued heavyweight runs on this host (read-only).
- `./scripts/pr-body.sh new|write|check|create|update <name> …` — Write PR bodies in `/tmp/pr-bodies/<name>.md` (the one directory that is pre-allowed), then `create`/`update` from there. Never improvise a body file elsewhere.
- `./scripts/dev.sh verify-impact` (or `./scripts/run-with-mise.sh yarn verify:impact [files...]` for explicit files) — **The single executable verification contract (#1362):** lists the evidence the current change requires (source rules, mirrored tests, build, durable suite, perf, AI, docs, SFX, shards), each with a reason and command, plus any *optional* diagnostics (never required). Reports requirements; never runs them. Prose explains why evidence exists; `scripts/data/verification-impact.json` decides what is required, and the agent-policy parity check fails a conflicting prose requirement.
- `./scripts/dev.sh yarn-parity` — **Yarn version parity guard (#1460):** one offline, read-only check (`scripts/check-yarn-version-parity.mjs`) that `package.json` `packageManager`, `mise.toml`'s `[tools]` `yarn` entry and the checked-in `yarnPath` release artifact (`.yarn/releases/yarn-<version>.cjs`) all name the same Yarn version, and that a configured `yarnPath` file exists. CI's hooks job runs it too, so upgrading Yarn in one place only fails before merge. Details: `.claude/rules/hooks-and-tooling.md` → "Yarn version parity".

**Shared host — several agents run at once.** Never kill processes by name or process group: no `pkill`, `killall`, `kill $(pgrep …)`, `… | xargs kill`, `kill -- -PGID`. That terminates other agents' runs in other worktrees (it already killed someone's multi-hour `ai-long` run). Stop only a specific numeric pid you started, or use `yarn verify:stop`. `.claude/hooks/block-pattern-kill.sh` blocks these. Do not edit files in a worktree while a durable run of it is in progress. Details: `.claude/rules/hooks-and-tooling.md` → "Launching and stopping runs on a shared host" and "PR bodies".

**Bash tool timeout guidance** — set `timeout` to match what the command actually does:
- `git commit` → **30 000 ms** (commit itself < 1s; no hook runs tests on commit)
- `git push` / `gh pr create` / `gh pr merge` → **1 800 000 ms** (pre-push verification runs the regular local selection, then the production build, sequentially; raised from 240 000ms because `verify-before-push.sh` now retries a detected STALL with backoff — see `.claude/rules/hooks-and-tooling.md`)
- Using a 360 000 ms timeout for commits papers over the root cause; the correct fix is matching the timeout to the command's expected duration.

## Rules Index

Detailed rules live in `.claude/rules/` and auto-apply based on the files you edit. Every rule needs `paths:` frontmatter naming the files it governs: a rule without it loads into every session, and `tests/scripts/agent-rule-context-budget.test.ts` keeps `CLAUDE.md` plus unscoped rules under 40 KB and each rule file under 8 KB, with no exceptions; rationale goes to `docs/rules-rationale/` (#2005).
- `.claude/rules/game-systems.md` — RNG, events-vs-state, diplomacy, unit types, **immutable turn processing**, **diplomacy lifecycle**, **no dead return fields**, **spawn occupancy**. Rules only; the reasons and incidents are in `docs/rules-rationale/game-systems.md` (#2005). Split out of it:
  - `.claude/rules/save-compatibility.md` — load-canonical game creation, schema version, the three save registries, persisted-shape changes
  - `.claude/rules/start-placement.md` — start quality, start style, turn-1 homeland choice, geographic map data
  - `.claude/rules/system-module-maps.md` — diplomacy, faction and trade module ownership and layering
  - `.claude/rules/diplomacy-war.md` — bilateral major war, vassal war and peace (#1054), minor-civ ids in `atWarWith`
  - `.claude/rules/spawn-occupancy.md` — where created or re-owned units may be placed
  - `.claude/rules/transport-cargo.md` — naval cargo and based aircraft: the two carriage models and their reciprocity contract
  - `.claude/rules/civ-elimination.md` — complete elimination and the `ELIMINATED_CIV_AREAS` classification
  - `.claude/rules/round-phases.md` — the `processTurn` phase order contract
  - `.claude/rules/service-worker.md` — `public/sw.js` caching invariants
- `.claude/rules/architecture-layers.md` — the five-layer map of `src/`, the dependency-cruiser check and its remove-only known-violations baseline (#2056)
- `.claude/rules/ui-panels.md` — hot-seat `currentPlayer`, **cities[0] is never the answer**, **privacy and discovery**, **no silent destructive UI**, **panel rerender after interaction**, XSS-safe rendering, **no bare buttons**, the viewer-safety contract. Split out of it:
  - `.claude/rules/battle-forecast.md` — the attack and air-strike forecasts: one formula, viewer-safe projections (#1135, #1213)
  - `.claude/rules/notification-routes.md` — which domain router owns an event family, and the router layering (#1250)
- `.claude/rules/strategy-game-mechanics.md` — combat, tech gating, victory
- `.claude/rules/end-to-end-wiring.md` — computed-data-must-render
- `.claude/rules/spec-fidelity.md` — spec conjunctions, gating preservation, visible-UI contract preservation, and the **plan/spec lifecycle**: delivered plans are deleted in the PR that completes them, every surviving plan/spec is classified in `docs/docs-lifecycle-manifest.json`
- `.claude/rules/incremental-mr-completion.md` — partial-MR PR title/body requirements and dead-end UX prevention
- `.claude/rules/hooks-and-tooling.md` — hook stdin/jq contract, exit codes, and required smoke tests; **shared-host launch/stop of verification runs (never `pkill`/`killall`)** and **PR bodies in `/tmp/pr-bodies`**. Rules only; the history is in `docs/rules-rationale/hooks-and-tooling.md` (#2005). Split out of it:
  - `.claude/rules/verification-scheduler.md` — the Python scheduler as the one admission authority, the shell library, proof reuse, status, stall watchdog, `verify:launch` / `verify:stop`
  - `.claude/rules/dev-servers.md` — `scripts/dev-server.sh`, its lifetime and hooks
  - `.claude/rules/task-dispatcher.md` — `scripts/dev.sh`, `scripts/sync-main.sh`, `scripts/push-branch.sh`
  - `.claude/rules/toolchain.md` — worktree command runner, Yarn version parity, peer dependencies, caches
  - `.claude/rules/test-selection.md` — local test selections and the CI shard contract
  - `.claude/rules/shell-scripts.md` — never substitute a command inside `$(( ))` (bash 3.2 signal semantics)
  - `.claude/rules/hook-tests.md` — hook test time budgets, the hooks job's shards
  - `.claude/rules/run-markers.md` — every process a verification run starts carries its inherited marker: leftovers stopped by pid at the end, orphans reported by `verify:local:status` (#2117)
  - `.claude/rules/verification-routes.md` — every entry point that starts Vitest or a browser is listed in `scripts/data/verification-routes.json` with a checked admission (scheduler, budget, nested, …); a heavy one is a scheduler job (#2085)
- `.claude/rules/input-reliability.md` — one semantic activation event, promise-owned single-flight mutations and busy UI, event-time touch classification, and outcome-driven Playwright actions
- `.claude/rules/action-contracts.md` — one legality source per action family: previews/AI consume it, executors re-run it, typed denials; links the audited inventory
- `.claude/rules/movement-actions.md` — the worked example: `resolveUnitMoveIntent` → `ValidatedUnitMove` → `executeValidatedUnitMove`. Split out of it:
  - `.claude/rules/territorial-access.md` — may an armed land unit enter another polity's territory: the relation and mover matrices, consumers, egress (#871)
- `.claude/rules/caller-discipline.md` — how "caller must remember" contracts are turned into structure; the inventory, the mechanisms, and the decision procedure for a new contract
- `.claude/rules/session-publication.md` — `GameSession` publication: `commit`/`update`/`batch`, the closed set of silent-write reasons, no hand-written renderer/HUD refresh
- `.claude/rules/renderer-invalidation.md` — idle-aware canvas: the observable owners for a new canvas-visible input, time-bound work completes in `advance()`, time-varying visuals report to the paint clock (#1439)
- `.claude/rules/sprites.md` — unit/building/terrain/improvement extension recipes, FactionPalette contract, catalog coverage, animation class reference, terrain tile contracts
- `.claude/rules/balance-*.md` — the balance rules, one file per subsystem (#2005), each scoped to the files it governs; constant values are in the generated `docs/balance-knobs.md`, never restated in a rule:
  - `.claude/rules/balance-wonders-and-projects.md` — wonder/national-project yield ceilings, the per-city allowlist, the NP lifecycle and production-discount table, the new-content checklist
  - `.claude/rules/balance-movement.md` — movement bonus stacking policy
  - `.claude/rules/balance-city-assault.md` — city attack, siege, bombardment and capture (`resolveCityInteraction`, #974)
  - `.claude/rules/balance-unrest-and-governance.md` — happiness, unrest relief ladder, Appease/Concede, governance policies, governors
  - `.claude/rules/balance-logistics.md` — passage vs support, naval endurance, air readiness
  - `.claude/rules/balance-minor-civ-economy.md` — city-state economy knobs, population ceiling, era grants, emergency levy
  - `.claude/rules/balance-city-state-graduation.md` — city-state graduation (#497)
  - `.claude/rules/balance-production.md` — production overflow and the **canonical production-cost context (Civilization Era vs World Age)**
  - `.claude/rules/balance-great-general-specialties.md` — Great General specialty bounds and Breach the Walls
  - `.claude/rules/balance-pacing-and-tech.md` — pacing regression gates and tech-effect rules
- `.claude/rules/wonder-content.md` — legendary/natural wonder gating, name collisions, quest-step baselines, codex ledger sync
- `.claude/rules/audio-sfx.md` — capability-derived unit SFX coverage, named shared families, synthetic-cue provenance/manifest (#612)
- `.claude/rules/content-description-honesty.md` — keeping `Tech.unlocks`/`Building.description`/`UNIT_DESCRIPTIONS` text honest about implemented mechanics
- `.claude/rules/ai-simulation.md` — AI behaviour rules (fog-safe tactics, expansion, home guard, demand seeding) and what the long-horizon suite is and when to run it (#1005, #1064). Split out of it:
  - `.claude/rules/ai-value-model.md` — one value currency (PTE) for tactical scores, the fog-safe threat map, and the coordinator that lets an army act as one (#2307, #2308)
  - `.claude/rules/ai-strategy.md` — the victory director, the force envelope, which wars are fought, settler escorts (#2309)
  - `.claude/rules/ai-turn-agenda.md` — the turn's agenda, who holds a unit, the one gold budget, and why each choice was made (#2310)
  - `.claude/rules/npc-actors.md` — the router, strike bar and executors the world's own actors share; beast, pirate, barbarian, city-state, rebel and stampede behaviour (#2311, #2312)
  - `.claude/rules/ai-long-horizon-suite.md` — reading campaign artifacts, the known-gap ratchet, adding a scenario, determinism, and the scorecard/arena diagnostics (#1934)
- `.claude/rules/immutable-state.md` — game state is an immutable value (#1976): domain types `readonly` all the way down, writes only on an owned `Draft` (`draftOf`, constructors), the shrink-only writable-member ratchet, no cast to `Draft`, and the session's reader/writer ports
- `.claude/rules/strict-index.md` — the `noUncheckedIndexedAccess` check (#1975) for all source and tests, plus zero `!`/`as` indexed assertions in production; `getMajorCiv`/`requireMajorCiv`/`updateMajorCiv`
- `.claude/rules/bounded-search.md` — rank what can be done before a cost-bounded cut; never `slice(0, n)` then filter (#1922); `takeFeasible`; the AST guard and its reviewed `shortlist-cut:` markers
- `.claude/rules/invariants.md` — cross-system `GameState` invariants: the three enforcement mechanisms and what a new relationship or field needs (#1003)
- `.claude/rules/performance-budgets.md` — turn/pathfinding/fog/storage performance budgets and their baselines
- `.claude/rules/great-general-content.md` — authored Great General roster content: descriptor vs `GeneralProfile` layers, biography, facts, provenance
- `.claude/rules/github-mcp-podman.md` — the local GitHub MCP container (`scripts/github-mcp-podman.sh`): loopback only, no token in the container, stop only what you started, read-only route by default, never touch the user's Gemini config or credentials, nothing machine-specific in the repo; what `block-unsafe-podman.sh` enforces and what is judgement
- `.claude/rules/spanner-code-graph.md` — local Spanner Omni + SpannerCG via `mise` (`scripts/spanner-omni.sh`, `scripts/spannercg.sh`, `spannercg.json`): loopback `127.0.0.1` only, local agents prefer `spannercg_*` MCP tools when present, cloud/remote/CI agents skip SpannerCG without probing localhost or installing it, never hand-start `spanner-omni` or edit user MCP configs

A PostToolUse hook (`.claude/hooks/check-src-edit.sh`) checks TypeScript edits under `src/` using the edited worktree's type-aware ESLint configuration. The hooks CI job uses the same rules for the full tree. See [source lint](scripts/lint/README.md) for the rule and baseline workflow.

## Skills

Project skills live in `.claude/skills/<name>/SKILL.md`, the only layout Claude Code discovers (https://code.claude.com/docs/en/skills). Each is shared with the other agents through an `.agents/skills/<name>/SKILL.md` symlink; an agent-only skill records why in a `parity-exemption` frontmatter line. The `skill-parity` rule in `scripts/check-agent-policy-parity.mjs` enforces both (#2007):
- `.claude/skills/button-styling/SKILL.md` — `createGameButton()` API reference; invoke before writing any button in `src/adapters/ui/`
- `.claude/skills/work-issue/SKILL.md` — implement a GitHub issue end-to-end in a worktree through verification and a PR (never merging)
- `.claude/skills/generate-sprite-prompt/SKILL.md` — invoke whenever the user asks to add sprites, terrain tiles, animations, improvement markers, or wonder graphics, or asks you to generate a Claude Design prompt for any visual asset

When planning interactive UI or queue work, use `docs/superpowers/plans/README.md` as the minimum checklist for player-visible state transitions, misleading derived labels, and replayable interaction coverage.

**Visual asset reference**: `docs/sprite-design-system.md` — canonical inventory of all sprites (units, buildings, terrain, improvements, wonders), placeholder list, full material palette, animation class map, and GitHub reference URLs for Claude Design prompts.

## Documentation Authority (#1024)

- Keep volatile factual counts out of policy unless supported by a named probe in `scripts/check-agent-policy-parity.mjs`. The claims rule checks its documented count sentence shapes and their visible numbers. Cite authoritative source for other factual claims.
- **Source, tests and canonical rules** (`CLAUDE.md`, `AGENTS.md`, `.claude/rules/**`) describe what exists. When a doc and the code disagree, the code wins.
- **`docs/superpowers/{plans,specs}/`** hold only what `docs/docs-lifecycle-manifest.json` lists: `active` work owned by an open issue, and `durable-reference` rationale that source, tests or rules cite. A delivered plan is **deleted** (git history is the archive), not annotated and kept. Treat any surviving doc as a snapshot and verify its claims against source before relying on them.
- Other `docs/*.md` (inventories, sprite design system, benchmarks, ledgers) are current engineering references and are kept honest in the PR that changes what they describe.
- **A generated document is pinned fresh or not checked in (#2004).** One whose header says it is generated is listed in `GENERATED_DOCS` (`tests/scripts/generated-docs-manifest.test.ts`) with a test that regenerates it and fails on any difference. Measured output that changes with most edits (the maintainability report) is written on demand to `.verification/`, never committed.
- `node scripts/docs-lifecycle.mjs check` (offline; run by the hooks job) enforces the above; see `.claude/rules/spec-fidelity.md` ("Plan And Spec Lifecycle").

## Architecture
- Systems call canonical helpers directly and follow the import boundaries in `architecture/layers.mjs` and `architecture/module-rules.mjs`. Publish outcomes through EventBus for subscribers such as notifications and replay; do not use events as gameplay commands.
- All game state is a single serializable plain object (no class instances)
- Canvas 2D renders the hex map; DOM/CSS handles all UI panels
- Mobile-first: touch input is primary, mouse/keyboard secondary
- Offline-first: Service Worker caches everything, IndexedDB stores saves
- Sprites: JSX→SVG→HTMLImageElement pipeline; unit/building sprites in `src/adapters/renderer/sprites/`; terrain tiles in `src/adapters/renderer/terrain/`; improvement markers in `src/adapters/renderer/improvements/`; wonder graphics in `src/adapters/renderer/wonders/`
- Terrain tiles: 4 SVG variants per terrain type, variant chosen by `Math.abs(q*7 + r*13) % 4`; fallback to flat `TERRAIN_COLORS` while loading
- `src/main.ts` is a composition root only. New app behavior goes in `src/application/controllers/` (depending on `src/application/ports.ts`) or a `src/application/presentation/register-*.ts` registrar. A new panel is one `PANEL_REGISTRY` entry; a new notification is one handler in the matching registrar; a new persisted save field is one numbered migration in `save-migrations.ts`. Enforced by `tests/application/architecture-boundaries.test.ts`.

## Conventions
- Axial hex coordinates (q, r) everywhere
- All positions are in hex coordinates; pixel conversion happens only in renderer
- Tests live in tests/ mirroring src/ structure
- Use vitest for testing
- Keep files focused and small — one clear responsibility per file. A `src/` file over **1,000 lines** is in `scripts/data/file-size-baseline.json` and may grow at most **25 lines** past it (#1978, `tests/scripts/file-size-ratchet.test.ts`): split it instead; if growth is justified, `./scripts/dev.sh file-size-refresh` and say why in the PR. Shrinkage must be recorded the same way.
- The authored TypeScript source size limit is 2,000 lines. <!-- claim: source-line-limit --> It covers non-declaration `.ts` and `.tsx` files under `src/`. Existing oversized files have shrink-only ceilings in `docs/source-size-ratchet.json`. Refreshing the 1,000-line baseline cannot raise these ceilings.
- Use mise for all tool installation (node, yarn, etc.)
- Do not bypass the type system with `as unknown as`, `@ts-ignore`, or `@ts-expect-error` in `src/` (compile-time negative fixtures in `tests/` are the legitimate exception) — fix the types instead

## Hot Seat Multiplayer Rules
- NEVER hardcode `'player'` for ownership checks — always use `state.currentPlayer`
- Major↔major war, peace and treaties are bilateral **by construction**: use `declareMajorWar`/`makeMajorPeace`; the single-side writers are unreachable from the `diplomacy-system` barrel and their importers are pinned (see `.claude/rules/caller-discipline.md`)
- Renderer must accept `currentPlayer` for context-dependent visuals (borders, fog)
- Advisors, UI panels, and HUD must all use `state.currentPlayer`

## Game System Rules
- NEVER use `Math.random()` — all randomness must use seeded RNG for determinism
- When an event fires (e.g., `city:unit-trained`), the corresponding state mutation MUST also happen — events are notifications, not commands
- All unit types defined in `types.ts` must be trainable in `trainable-units.catalog.ts` (gate by tech if needed)
- `declareWar` must deduplicate `atWarWith` — never add the same civ twice
- AI must check `isAtWar()` before initiating combat against non-barbarian units
- City panels must cycle through all cities, not just `cities[0]`
- HUD should show per-turn yield rates (food, production, gold, science), not just totals
- Building yields must be displayed in city panel build queue
- If you compute data (movement range, attack targets, etc.), it MUST be rendered — dead computed data is a bug
- Map wrapping must be applied in BOTH rendering (ghost tiles at edges) AND input (coordinate normalization in handleHexTap)
- All UI elements must be self-explanatory — add help text, descriptions, and inline info where users make choices
- Use `textContent`/`createTextNode()` for dynamic text in DOM — never `innerHTML` with game-generated strings
