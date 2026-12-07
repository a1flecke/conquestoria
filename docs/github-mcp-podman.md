# Local GitHub MCP server for Gemini (Podman)

`scripts/github-mcp-podman.sh` starts and stops [GitHub's official MCP server](https://github.com/github/github-mcp-server) in a
local Podman container so that Gemini CLI can read (and, if you allow it, change) GitHub issues, pull requests, code and
workflow runs through MCP tools.

It runs the server in **Streamable HTTP** mode on your own machine. Nothing is exposed to your network, and the container never
holds your GitHub token.

> Agents working in this repo follow [`.claude/rules/github-mcp-podman.md`](../.claude/rules/github-mcp-podman.md). This page is
> for people.

## Requirements

- **Podman**, with a working machine on macOS and Windows (`podman machine init` once). The script starts a stopped machine for you.
- **A GitHub token** you create yourself. A [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new)
  limited to the repositories you want, with only the permissions you want the model to have, is the safest choice.
- **Gemini CLI**.

## Quick start

```bash
./scripts/github-mcp-podman.sh up             # pulls the image on first use, then starts the server
./scripts/github-mcp-podman.sh gemini-config  # prints the settings to add to Gemini
```

Add the printed `github` entry to `~/.gemini/settings.json` (or to `<project>/.gemini/settings.json` to scope it to one project),
merging it into any existing `mcpServers` object:

```json
{
  "mcpServers": {
    "github": {
      "httpUrl": "http://127.0.0.1:8082/readonly",
      "headers": { "Authorization": "Bearer $GITHUB_PERSONAL_ACCESS_TOKEN" },
      "timeout": 30000
    }
  }
}
```

Export your token in the shell that launches Gemini, then check that the server is connected:

```bash
export GITHUB_PERSONAL_ACCESS_TOKEN=...   # your own token; never commit it, never paste it into a chat
gemini mcp list                           # or /mcp inside a Gemini session
```

When you are done:

```bash
./scripts/github-mcp-podman.sh down
```

## Commands

| Command | What it does |
|---|---|
| `up` (alias `start`) | Starts the podman machine if it is stopped, removes a stale container of the same name, runs the server, and waits up to about 15 s until it answers. Running `up` twice is harmless. |
| `down` (alias `stop`) | Stops and removes the container. Harmless if it is not running or if the podman machine is stopped. |
| `status` | Prints whether the container is running and whether the endpoint answers. Exits 1 when it is not running, so it works in scripts. |
| `logs [-f]` | The container's logs; extra arguments go to `podman logs`. |
| `gemini-config` (alias `config`) | Prints the Gemini settings snippet for the port you are using. |
| `help` | Usage. |

## Configuration

All optional, set in the environment of the command (`GITHUB_MCP_PORT=9191 ./scripts/github-mcp-podman.sh up`). `up`, `status` and
`gemini-config` use the port, so give all three the same `GITHUB_MCP_PORT`; `down` and `logs` find the container by its name only.

| Variable | Default | Meaning |
|---|---|---|
| `GITHUB_MCP_PORT` | `8082` | Host port, published on `127.0.0.1` only. |
| `GITHUB_MCP_READ_ONLY` | unset | `1` starts the server with all write tools disabled. |
| `GITHUB_MCP_TOOLSETS` | upstream defaults | Comma-separated toolsets to enable, for example `repos,issues,pull_requests`. |
| `GITHUB_MCP_IMAGE` | `ghcr.io/github/github-mcp-server:latest` | Image to run. |
| `GITHUB_MCP_NAME` | `github-mcp-server` | Container name. |
| `GITHUB_MCP_PODMAN` | found automatically | Path to the `podman` executable, if it is not on `PATH` or in a standard install directory. |

### Finding Podman

The script uses, in order: `GITHUB_MCP_PODMAN`; `podman` on `PATH`; then the standard installer directories (`/opt/podman/bin`,
`/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`). The macOS `.pkg` installs to `/opt/podman/bin`, which shells that do not read
your login profile (IDE terminals, cron, automation) often miss.

## Choosing what Gemini may do: routes

One running server offers several views, chosen by the URL the client uses, so you can give different clients different power without
restarting anything.

| URL | Tools |
|---|---|
| `http://127.0.0.1:8082/` | All tools, including ones that create, change or delete things on GitHub. |
| `http://127.0.0.1:8082/readonly` | Read tools only. **Recommended default.** |
| `http://127.0.0.1:8082/x/<toolset>` | One toolset, for example `/x/issues`. |
| `http://127.0.0.1:8082/x/<toolset>/readonly` | One toolset, read tools only. |

Your token is the second line of defence: even `/` cannot do more than the token allows. Use a token with the minimum permissions as
well as a read-only route.

## Verifying it by hand

An unauthenticated request is refused, and an authenticated one speaks MCP:

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8082/          # 401: the server wants a token

curl -s -X POST http://127.0.0.1:8082/readonly \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Protocol-Version: 2025-06-18' \
  -H "Authorization: Bearer $GITHUB_PERSONAL_ACCESS_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

The second command returns a server-sent-events message listing the tools. `http://127.0.0.1:8082/readonly` lists noticeably fewer
tools than `http://127.0.0.1:8082/`.

## Security model

- **No token in the container.** In HTTP mode the server reads the token from each request's `Authorization` header, so the script
  does not take, store or pass one. A token in `GITHUB_PERSONAL_ACCESS_TOKEN` is read by Gemini from your shell, not by this script.
- **Loopback only.** The port is published as `127.0.0.1:<port>`, so other machines on your network cannot connect. Another program
  running as you on this machine can still reach it, but it still needs a valid token.
- **Official image.** The image comes from GitHub's own registry. `latest` follows upstream releases; set `GITHUB_MCP_IMAGE` to a
  version tag or digest if you want to pin it.
- **Nothing to clean up.** The container is started with `--rm`, so stopping it removes it, and the script writes no files. Only the
  pulled image stays in Podman's image store.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `podman not found` | Install Podman, or set `GITHUB_MCP_PODMAN` to the executable. |
| `no podman machine exists` | Run `podman machine init` once. |
| `podman machine started but podman is still unreachable` | `podman machine stop`, then try `up` again. |
| `up` fails with an address already in use error | Something else is using the port. Pick another: `GITHUB_MCP_PORT=9191 ./scripts/github-mcp-podman.sh up`, and use the URL `gemini-config` prints for that port. |
| Container exits during startup | The script prints the last log lines. Run `logs` for the rest; a bad `GITHUB_MCP_TOOLSETS` or `GITHUB_MCP_IMAGE` value is a likely cause. |
| `did not answer within 15s` | The first start can be slow while the image pulls; run `status`, then `logs`. |
| Gemini shows the server as disconnected | Is it up (`status`)? Does the URL in `settings.json` match the port? Is `GITHUB_PERSONAL_ACCESS_TOKEN` exported in the shell that started Gemini? |
| `400 Authorization header is badly formatted` | The token is empty or not a GitHub token (the server checks the shape before using it). Check that `GITHUB_PERSONAL_ACCESS_TOKEN` is exported in the shell that started Gemini and that you copied the whole value. |
| Tool calls fail with `401 Bad credentials` | The token is wrong, expired or lacks the permission; the server itself is working. |
| Tools you expect are missing | You may be on `/readonly` or a narrower toolset route, or `GITHUB_MCP_TOOLSETS` excludes them. |
| Pull fails with an authentication error for `ghcr.io` | An expired registry login: `podman logout ghcr.io`, then retry; the image is public. |

## How it works

`up` runs, in effect:

```text
podman run -d --rm --name github-mcp-server \
  -p 127.0.0.1:8082:8082 \
  ghcr.io/github/github-mcp-server:latest http --port 8082
```

plus `--toolsets` and `--read-only` when configured. `http` is the upstream server's Streamable HTTP mode. See the
[upstream documentation](https://github.com/github/github-mcp-server/blob/main/docs/streamable-http.md) for its other options
(scope challenge, OAuth metadata, base paths), none of which this script enables.

The upstream server can also run over stdio, where Gemini would start the container itself for each session. This script exists for
the case where you want one long-lived local server that you start and stop on purpose.

## Using this with agents

Coding agents in this repository (Claude Code, and Gemini/Antigravity through `.agents/`) are guarded as follows. The details and
the reasons are in [`.claude/rules/github-mcp-podman.md`](../.claude/rules/github-mcp-podman.md).

- They may start and stop the server only through the script, and stop only a server they started themselves.
- They are blocked from hand-starting the image, from privileged or network-exposed containers, from bulk Podman destruction
  (`system reset`, `prune`, `rm --all`, ...), and from putting a GitHub token on a command line or reading it with `gh auth token`.
- They cannot read `~/.gemini/.env` or `~/.gemini/oauth_creds.json`, and editing `~/.gemini/settings.json` needs your approval.
- They default to the `/readonly` route.

The enforcement is `.claude/hooks/block-unsafe-podman.sh`, tested by `tests/hooks/block-unsafe-podman.test.sh`. It checks command
lines, so it is a backstop for common mistakes and not a sandbox.
