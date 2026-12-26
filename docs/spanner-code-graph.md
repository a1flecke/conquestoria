# Local Spanner Omni & SpannerCG (Code Graph)

Conquestoria can be indexed into a local **Spanner Omni** (free single-server Google Spanner engine) container using **[SpannerCG](https://github.com/cloudspannerecosystem/spannercg)** so local coding agents (Claude Code, Antigravity/Gemini, Codex) can query symbol definitions, call chains, and blast-radius dependencies over MCP instead of burning tokens on repeated file searches.

Everything is launched through **`mise`** and bound strictly to **`127.0.0.1`** so only this computer can access it.

> Agents working in this repo follow [`.claude/rules/spanner-code-graph.md`](../.claude/rules/spanner-code-graph.md).
> **Cloud/remote agents** cannot reach your local `127.0.0.1` Spanner Omni instance and are instructed to skip SpannerCG without wasting tokens or time.

## Requirements

- **`mise`** (already used for Conquestoria's Node, Yarn, Rust, and `gh` toolchains).
- **Podman** with an initialized machine on macOS/Windows (`podman machine init` once). `mise run spanner:up` starts a stopped machine automatically.
- **Hardware**: Apple Silicon Mac (macOS 14.7+) or x86-64 Linux with adequate RAM/disk for Spanner Omni.

## Quick start

```bash
# 1. Start local Spanner Omni (loopback 127.0.0.1 only) and configure SpannerCG
mise run spannercg:up

# 2. Index Conquestoria into the local code graph
mise run spannercg:index

# 3. Print MCP / plugin setup commands for Claude Code, Antigravity, Gemini CLI, or Codex
#    (this only prints instructions — run the snippet for your agent yourself, then start a new session)
mise run spannercg:config
```

### Connecting local agents (one-time per harness)

Agents never edit user-level MCP configs on your behalf. Run the setup for each local agent you use, then **start a new session / restart the agent** so it registers the `spannercg_*` MCP tools:

- **Claude Code:**
  ```bash
  claude plugin marketplace add cloudspannerecosystem/spannercg
  claude plugin install spannercg@spannercg
  ```
- **Antigravity:** install the plugin (`agy plugin install https://github.com/cloudspannerecosystem/spannercg/plugin`) or merge `spannercg` into **`~/.gemini/config/mcp_config.json`** (not `~/.gemini/settings.json`):
  ```json
  {
    "mcpServers": {
      "spannercg": {
        "command": "npx",
        "args": ["-y", "@google-cloud/spannercg", "serve", "--mcp"]
      }
    }
  }
  ```
- **Gemini CLI:** merge the same `mcpServers.spannercg` block into `~/.gemini/settings.json`.
- **OpenAI Codex:** install the plugin (`codex plugin marketplace add cloudspannerecosystem/spannercg` then `codex plugin add spannercg@spannercg`), or register the MCP server directly into `~/.codex/config.toml`:
  ```bash
  codex mcp add spannercg -- npx -y @google-cloud/spannercg serve --mcp
  codex mcp list
  ```

To keep the graph fresh automatically as PRs land on `origin/main` (macOS `launchd` agent, checks every 15 minutes using an isolated cache clone and skips if Spanner Omni is stopped or `origin/main` has not moved):

```bash
mise run spannercg:auto-sync:install
mise run spannercg:auto-sync:status
```

Or sync manually at any time:

```bash
mise run spannercg:sync
```

To check status or stop the container (your indexed data stays in the `spanner-omni-data` Podman volume):

```bash
mise run spannercg:status
mise run spanner:down
```

## `mise` tasks

| Task | Underlying script | What it does |
|---|---|---|
| `mise run spanner:up` | `scripts/spanner-omni.sh up` | Starts Podman machine if needed, creates the persistent volume, runs Spanner Omni on `127.0.0.1:15000` (gRPC) and `127.0.0.1:15026` (console), and waits until ready. |
| `mise run spanner:down` | `scripts/spanner-omni.sh down` | Stops and removes the `spanner-omni` container while preserving the persistent data volume. |
| `mise run spanner:status` | `scripts/spanner-omni.sh status` | Reports container state, volume, and whether `127.0.0.1:15000` is answering. Exits non-zero when not ready. |
| `mise run spanner:logs` | `scripts/spanner-omni.sh logs` | Prints container logs (pass `-f` via `./scripts/spanner-omni.sh logs -f` to follow). |
| `mise run spannercg:up` | `spanner:up` → `scripts/spannercg.sh setup` | Starts Spanner Omni and configures SpannerCG for `--backend omni --endpoint 127.0.0.1:15000`. |
| `mise run spannercg:setup` | `scripts/spannercg.sh setup` | Configures SpannerCG against the running local Spanner Omni instance. |
| `mise run spannercg:index` | `scripts/spannercg.sh index` | Indexes Conquestoria (`--store-source`) using `spannercg.json` exclusions. |
| `mise run spannercg:sync` | `scripts/spannercg.sh sync` | Incrementally syncs Conquestoria changes into the local code graph. |
| `mise run spannercg:serve` | `scripts/spannercg.sh serve` | Runs the SpannerCG MCP server over `stdio` for local MCP clients. |
| `mise run spannercg:status` | `scripts/spannercg.sh status` | Fast check for `spannercg.json`, CLI availability, and `127.0.0.1:15000` reachability. |
| `mise run spannercg:config` | `scripts/spannercg.sh config` | Prints copy-pasteable MCP configuration snippets without modifying user config files. |
| `mise run spannercg:auto-sync:install` | `scripts/spannercg-auto-sync.sh install` | Installs and loads a macOS `launchd` agent (`dev.conquestoria.spannercg-sync`) that checks `origin/main` every 15 minutes and runs an incremental sync only when the SHA advances and Spanner Omni is running. |
| `mise run spannercg:auto-sync:uninstall` | `scripts/spannercg-auto-sync.sh uninstall` | Unloads and removes the macOS `launchd` agent. |
| `mise run spannercg:auto-sync:status` | `scripts/spannercg-auto-sync.sh status` | Shows whether the `launchd` agent is loaded, the last synced SHA, Spanner Omni reachability, and log path. |
| `mise run spannercg:auto-sync:run` | `scripts/spannercg-auto-sync.sh run` | Runs one auto-sync check immediately against `origin/main`. |
| `mise run spannercg:auto-sync:logs` | `scripts/spannercg-auto-sync.sh logs` | Prints recent lines from the auto-sync log. |

## Security model

- **Loopback only (`127.0.0.1`).** Both the gRPC API (`15000`) and management console (`15026`) are published strictly as `127.0.0.1:<port>:<port>`. Nothing on your LAN or Tailscale network can reach Spanner Omni. `--network host`, `0.0.0.0`, and `-P` are never used and are blocked by `.claude/hooks/block-unsafe-podman.sh`.
- **Loopback-only client guard.** `scripts/spannercg.sh` validates that `SPANNERCG_ENDPOINT` targets `127.0.0.1`, `localhost`, or `[::1]`.
- **Minimal container privileges.** No `--privileged`, no host namespaces, no container-engine socket mounts, and no `/` or `$HOME` mounts — only the named volume `spanner-omni-data` mounted at `/spanner`.
- **No cloud credentials or machine paths in git.** `spannercg.json` contains only `repoId` and `exclude` patterns. Local SpannerCG settings live in `~/.config/spannercg/` outside the repository.
- **No silent edits to user config.** `mise run spannercg:config` prints snippets for you to apply; agents are blocked from silently editing user MCP configs (`~/.gemini/config/mcp_config.json`, `~/.gemini/settings.json`, `~/.claude.json`, `~/.codex/config.toml`).

## Configuration overrides

All overrides are optional environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `SPANNER_OMNI_PORT` | `15000` | Host gRPC port on `127.0.0.1`. |
| `SPANNER_OMNI_CONSOLE_PORT` | `15026` | Host console port on `127.0.0.1`. |
| `SPANNER_OMNI_IMAGE` | `us-docker.pkg.dev/spanner-omni/images/spanner-omni:2026.r6.3` | Spanner Omni container image. |
| `SPANNER_OMNI_NAME` | `spanner-omni` | Podman container name. |
| `SPANNER_OMNI_VOLUME` | `spanner-omni-data` | Persistent Podman volume name mounted at `/spanner`. |
| `SPANNER_OMNI_PODMAN` | found automatically | Explicit path to `podman` if not on `PATH` or in standard install dirs. |
| `SPANNER_OMNI_WAIT_SECONDS` | `60` | Seconds to wait for `127.0.0.1:${SPANNER_OMNI_PORT}` on startup. |
| `SPANNERCG_ENDPOINT` | `127.0.0.1:${SPANNER_OMNI_PORT}` | Loopback gRPC endpoint for SpannerCG. |
| `SPANNERCG_PACKAGE` | `@google-cloud/spannercg` | npm package invoked via `mise`/Node `npx` when `spannercg` is not globally installed. |
| `SPANNERCG_BIN` | found automatically | Explicit path to a pre-installed `spannercg` executable. |

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `podman not found` | Install Podman, or set `SPANNER_OMNI_PODMAN` to the executable. |
| `no podman machine exists` | Run `podman machine init` once, then retry `mise run spanner:up`. |
| `did not answer within 60s` | First startup pulls the Spanner Omni image and initializes storage. Check `mise run spanner:logs` or re-run with `SPANNER_OMNI_WAIT_SECONDS=120 mise run spanner:up`. |
| `cloud/CI environment detected` | Local Spanner Omni is intentionally disabled when `CI`, `GITHUB_ACTIONS`, `CODESPACES`, or `CLOUD_SHELL` is set. |
| Address already in use on `15000` | Choose another loopback port: `SPANNER_OMNI_PORT=15001 mise run spannercg:up`. |
| Local agent has no `spannercg_*` tools | Run the one-time setup from `mise run spannercg:config` for that harness, then **start a new session / restart the agent** (existing sessions do not hot-reload MCP tools). For Antigravity, check `~/.gemini/config/mcp_config.json` (not `~/.gemini/settings.json`). If a macOS GUI app cannot find `npx` on its minimal `PATH`, set `"command"` to the full path from `which npx` (or install `@google-cloud/spannercg` globally). |

## Using this with agents

- **Local agents** (Claude Code, Antigravity/Gemini, Codex running on this machine with SpannerCG MCP connected) use SpannerCG tools to inspect call graphs, definitions, and blast radius before falling back to broad text searches, and manage Spanner Omni only via `mise run spanner:*` / `mise run spannercg:*`.
- **Cloud/remote agents** (GitHub Actions, remote sandboxes, or any session where `spannercg_*` MCP tools are absent) skip SpannerCG immediately and use normal file search/read tools.
- `.claude/hooks/block-unsafe-podman.sh` (delegated by `.agents/hooks/pre-run-command.sh` for Antigravity) blocks hand-starting `spanner-omni`, `--network host`, non-loopback ports, privileged flags, and bulk Podman destruction.
