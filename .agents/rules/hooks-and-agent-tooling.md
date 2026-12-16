---
trigger: glob
globs: "**/.claude/**, **/.agents/**, **/.opencode/**, **/tests/hooks/**, **/AGENTS.md, **/CLAUDE.md, **/GEMINI.md, **/scripts/**, **/package.json, **/mise.toml, **/.yarnrc.yml, **/vite.config.ts, **/.github/workflows/**"
description: "Canonical Conquestoria rules for agent hooks, tooling, policy parity, and OpenCode config."
---

Before editing agent instructions, hooks, tooling scripts, or hook tests, read:
- `.claude/rules/hooks-and-tooling.md` — hook contracts, smoke-test checklist, agent policy parity (`scripts/check-agent-policy-parity.mjs`), the pre-push gate, and PR bodies.
- `.claude/rules/verification-scheduler.md` — the host lease, capacity lanes, proof reuse, status, the stall watchdog, launching and stopping runs.
- `.claude/rules/dev-servers.md` — `scripts/dev-server.sh` and its hooks.
- `.claude/rules/task-dispatcher.md` — `scripts/dev.sh`, `scripts/sync-main.sh`, `scripts/push-branch.sh`.
- `.claude/rules/toolchain.md` — the worktree command runner, Yarn version parity, peer dependencies, caches.
- `.claude/rules/test-selection.md` — local test selections and the CI shard contract.
- `.claude/rules/shell-scripts.md` — shell scripts never substitute a command inside `$(( ))`.
- `.claude/rules/hook-tests.md` — every hook test's time budget, the hooks job's shards, and tests that never wait on a timer they do not mean to.
- `.claude/rules/run-markers.md` — run markers: what a verification run leaves running is stopped by pid; orphans of a killed run are reported by `verify:local:status`.
- `.claude/rules/verification-routes.md` — the route inventory: every entry point that starts Vitest or a browser declares a checked admission; heavy ones take a capacity slot.
- `.claude/rules/opencode-config.md` — guardrails for `~/.config/opencode/**` and `trustedScripts`.

Run `./scripts/dev.sh verify-impact` to check required hook verification before finishing.
