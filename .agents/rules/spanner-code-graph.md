---
trigger: glob
globs: "**/scripts/spanner-omni.sh, **/scripts/spannercg.sh, **/scripts/spannercg-auto-sync.sh, **/spannercg.json, **/docs/spanner-code-graph.md, **/mise.toml, **/.claude/hooks/block-unsafe-podman.sh, **/tests/hooks/block-unsafe-podman.test.sh"
description: "Canonical Conquestoria rules for local Spanner Omni and SpannerCG (code graph) via mise."
---

Before using or editing the local Spanner Omni / SpannerCG scripts, `spannercg.json`, `mise.toml` spanner tasks, or container guard hooks, read `.claude/rules/spanner-code-graph.md`:

- **Local agents** (when `spannercg_*` MCP tools are available in-session): prefer SpannerCG for call chains, symbol references, and blast-radius exploration before broad `rg`/`grep` sweeps; manage containers only through `mise run spanner:*` / `mise run spannercg:*` (loopback `127.0.0.1` only), stop only what you started, and never edit user MCP configs.
- **Cloud / remote / CI agents** (or any session without `spannercg_*` MCP tools): do **not** probe `127.0.0.1:15000`, run `mise run spanner:*` / `mise run spannercg:*`, or install `@google-cloud/spannercg` — use standard repo search/read tools directly.

Usage for people is in `docs/spanner-code-graph.md`. Run `./scripts/dev.sh verify-impact` to confirm required hook verification.
