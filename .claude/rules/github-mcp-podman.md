---
paths:
  - "scripts/github-mcp-podman.sh"
  - "docs/github-mcp-podman.md"
  - ".claude/hooks/block-unsafe-podman.sh"
  - "tests/hooks/block-unsafe-podman.test.sh"
---

# Local GitHub MCP Server (Podman)

`scripts/github-mcp-podman.sh` runs GitHub's official MCP server (`ghcr.io/github/github-mcp-server`) in a local Podman
container, in Streamable HTTP mode, so a Gemini client can use it. Usage for people: `docs/github-mcp-podman.md`. This file is
what an **agent** may and may not do with it, and how to change it safely.

## The shape, and why it is safe by construction

| Fact | Consequence |
|---|---|
| HTTP mode holds **no token**: each client request carries its own `Authorization: Bearer` header | The container, the script, the repo and the logs never see a credential. Nothing here may change that. |
| The port is published as `127.0.0.1:<port>` only | Nothing on the network can reach it. Never publish on `0.0.0.0` or use `--network host`. |
| The container has one fixed name (`github-mcp-server`) | There is one container to start and stop; there is never a reason to touch any other. |
| The route chooses the tool set: `/` all tools, `/readonly` read tools only, `/x/<toolset>` one toolset | A client can be restricted without restarting the server. |

## Rules for agents

1. **Start and stop it only through the script**: `./scripts/github-mcp-podman.sh up | down | status | logs | gemini-config`.
   Never `podman run` the image by hand. *Enforced:* `.claude/hooks/block-unsafe-podman.sh`.
2. **Stop only what you started.** If `up` says "Already running", the user (or another agent) started it: leave it running. If you
   started it, run `down` when you are finished, the way a dev server is stopped; do not leave it running at the end of a session.
3. **The container engine is shared** with the user's own containers, images and volumes and with other agents. Never run
   `podman system reset|prune`, `podman machine rm|reset`, any `... prune`, or `rm|stop|kill|rmi` with `--all`, `-a`, `$(...)`,
   backticks or `xargs`; never `pkill`/`killall` anything. Name the single container. *Enforced:* the hook.
4. **No risky container options**, for any image: `--privileged`, host namespaces (`--network host`, `--pid host`, ...), a
   container-engine socket, a mount of `/` or the home directory, `-P`, or a published port without a loopback address. *Enforced:*
   the hook.
5. **Never handle the user's token.** Do not read it (`gh auth token` is blocked), type it, echo it, write it to a file, put it on a
   command line (`-e GITHUB_PERSONAL_ACCESS_TOKEN=...`, `Bearer ghp_...`) or ask the user to paste it in chat. Refer to it only as
   `$GITHUB_PERSONAL_ACCESS_TOKEN`, which the user exports in their own shell. *Enforced:* the hook (literal tokens, the `-e NAME=value`
   form, `gh auth token`) and the `Read` denies on `~/.gemini/.env` and `~/.gemini/oauth_creds.json`.
6. **Do not edit the user's Gemini config** (`~/.gemini/settings.json`). Print the snippet with `gemini-config` and let the user apply
   it. *Enforced:* `ask` permission in `.claude/settings.json` and a `force_ask` in `.agents/hooks/pre-file-op.sh`.
7. **Read-only by default.** Point a client at `/readonly` unless the user explicitly asks, in this conversation, for write access.
   Creating, changing or deleting anything on GitHub through the MCP server follows the normal explicit-permission rules; a running
   server is not authorisation.
8. **Nothing machine-specific in the repo.** The script, its docs, tests and error messages must not contain a username, home path,
   hostname, email, resolved `PATH`, or a path found on one person's machine. Podman is found through `GITHUB_MCP_PODMAN`, `PATH`, then
   the standard installer directories; a different location is the user's `GITHUB_MCP_PODMAN`, never a new hard-coded path.
9. **The image is GitHub's, from `ghcr.io/github/github-mcp-server`.** Do not change the default to another registry or fork. Pinning
   it by digest, or adding `--pull` behaviour, is an owner decision: report it, do not slip it in.
10. **Do not widen permissions to make this quieter.** The script is deliberately not in `permissions.allow` (it starts a container),
    and `.claude/hooks/block-unsafe-podman.sh` is not to be weakened to get a command through; ask the user.

## Changing the script

- Keep the header comment, `docs/github-mcp-podman.md` (commands, environment variables, routes) and this file in step. The header's
  environment table is the source of truth for names and defaults.
- A new option that reaches `podman run` must keep: loopback publish, no token, no privileged or host-namespace flags. If it needs
  one of them, that is a design decision for the owner, not a flag.
- A new risky pattern the hook should refuse is one `block ...` branch in the hook plus its cases in
  `tests/hooks/block-unsafe-podman.test.sh` (block and allow); a pattern with no test silently stops working.
- Antigravity/Gemini agents get the same hook through `.agents/hooks/pre-run-command.sh`; a new hook script must be added there
  too (`tests/hooks/antigravity-hooks.test.sh`).
- After any change, run `./scripts/dev.sh hooks` (the hook suite) and `./scripts/dev.sh verify-impact`.

## What is not covered

The hook reads the command line, so it cannot see inside a script an agent writes and then runs. Rules 2, 7 and 8 are judgement,
not mechanism. Treat the hook as a backstop for the common mistakes, not a sandbox.
