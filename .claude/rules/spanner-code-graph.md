---
paths:
  - "scripts/spanner-omni.sh"
  - "scripts/spannercg.sh"
  - "scripts/spannercg-auto-sync.sh"
  - "spannercg.json"
  - "docs/spanner-code-graph.md"
  - "mise.toml"
  - ".claude/hooks/block-unsafe-podman.sh"
  - "tests/hooks/block-unsafe-podman.test.sh"
---

# Local Spanner Omni & SpannerCG (Code Graph)

`scripts/spanner-omni.sh` runs Google Spanner Omni (free local single-server Spanner) in a local Podman container, and `scripts/spannercg.sh` manages [SpannerCG](https://github.com/cloudspannerecosystem/spannercg) against it. Both are launched through `mise` (`mise run spanner:*` / `mise run spannercg:*`). Usage for people: `docs/spanner-code-graph.md`.

## Local vs Cloud / Remote Agents

| Environment | What to do |
|---|---|
| **Local host** (interactive macOS/Linux machine where `spannercg_*` MCP tools are available in this session) | Prefer SpannerCG MCP tools (e.g., `spannercg_explore`) for call chains, symbol references, architecture discovery, and blast-radius analysis before broad `rg`/`grep` sweeps. |
| **Cloud / remote / CI agent** (`CI=true`, GitHub Actions, remote sandbox, or no `spannercg_*` MCP tools registered in this session) | **Do not use SpannerCG.** Do not probe `127.0.0.1:15000`, do not run `mise run spanner:*` or `mise run spannercg:*`, do not pull container images, and do not install `@google-cloud/spannercg`. Use standard repo search/read tools directly so you do not waste tokens or time. |

## Security Invariants (Loopback Only)

- **This computer only:** `scripts/spanner-omni.sh` publishes ports strictly on `127.0.0.1` (`127.0.0.1:15000:15000` and `127.0.0.1:15026:15026`). Never bind `0.0.0.0`, never use `-P`, and never use `--network host` (blocked by `.claude/hooks/block-unsafe-podman.sh`).
- **Loopback client only:** `scripts/spannercg.sh` refuses any `SPANNERCG_ENDPOINT` that is not `127.0.0.1:*`, `localhost:*`, or `[::1]:*`.
- **No host filesystem or socket mounts:** Only the named persistent volume (`spanner-omni-data:/spanner`) is mounted. Never mount `/`, `$HOME`, or a container socket.
- **No machine-specific paths or credentials in repo:** `spannercg.json` stores only `repoId` and `exclude` patterns — never GCP project IDs, instance names, tokens, usernames, or home paths.

## Rules for Agents

1. **Launch only through `mise` or the managed scripts:** `mise run spanner:up|down|status|logs` and `mise run spannercg:up|setup|index|sync|status|config` (or `./scripts/spanner-omni.sh` / `./scripts/spannercg.sh`). Never hand-start the `spanner-omni` image with `podman run` or `docker run`. *Enforced:* `.claude/hooks/block-unsafe-podman.sh`.
2. **Stop only what you started.** If `mise run spanner:up` prints `Already running`, leave it running — the user or another local agent owns it. If you started it yourself, stop it with `mise run spanner:down` when finished (the persistent volume is preserved).
3. **Never touch other containers or prune the engine.** The Podman engine is shared across local agents and the user. Never run `podman system reset|prune`, `podman volume prune`, or `rm|stop|kill --all`. *Enforced:* `.claude/hooks/block-unsafe-podman.sh`.
4. **Never edit user-level MCP configs or install/uninstall background `launchd` agents without explicit user authorization** (`~/.gemini/config/mcp_config.json`, `~/.gemini/settings.json`, `~/.claude.json`, `~/.codex/*`, `~/Library/LaunchAgents/dev.conquestoria.spannercg-sync.plist`). Print the snippet with `mise run spannercg:config` and let the user apply it (and restart/open a new session so `spannercg_*` tools register).
5. **Do not widen permissions to make this quieter.** Container lifecycle tasks (`spanner:up`, `spanner:down`, `spannercg:up`) stay outside `permissions.allow`; do not weaken `.claude/hooks/block-unsafe-podman.sh`.
6. **Keep `mise.toml` `[tools]` lean for CI/cloud.** Do not add `@google-cloud/spannercg` to `[tools]` in `mise.toml`; cloud/CI runners should not download it during `mise install`.

## Changing the Scripts

- Keep the header comments in `scripts/spanner-omni.sh`, `scripts/spannercg.sh`, and `scripts/spannercg-auto-sync.sh`, `mise.toml`, `docs/spanner-code-graph.md`, and this rule file in step.
- After any change, run `./scripts/dev.sh verify-impact` to confirm the required hook and policy-parity checks.
