#!/usr/bin/env bash
# PreToolUse hook -- guardrails for the local GitHub MCP container (scripts/github-mcp-podman.sh) and for container
# engines on a shared host. Rules and rationale: .claude/rules/github-mcp-podman.md.
#
# Blocks (exit 2) a Bash command that:
#   1. starts the github-mcp-server image by hand instead of through scripts/github-mcp-podman.sh;
#   2. destroys container state in bulk (system reset/prune, machine rm/reset, `rm|stop|kill --all`, `$(podman ps ...)`,
#      `podman ... | xargs`) -- other agents and the user share this engine;
#   3. starts a container with --privileged, a host namespace, a container-engine socket, a root/home mount, or a port
#      published on anything but loopback;
#   4. puts a GitHub token on a command line, or fetches the user's token with `gh auth token`.
#
# Hook contract: tool input arrives as JSON on stdin (NOT in CLAUDE_TOOL_INPUT). See .claude/rules/hooks-and-tooling.md.

INPUT=$(cat)
COMMAND=$(echo "$INPUT" | jq -r '.tool_input.command // empty' 2>/dev/null)
[ -n "$COMMAND" ] || exit 0

block() {
  {
    echo "ERROR: $1"
    echo
    echo "$2"
    echo
    echo "See .claude/rules/github-mcp-podman.md and docs/github-mcp-podman.md."
  } >&2
  exit 2
}

# A git/gh/pr-body command may MENTION these words in a message; scan only its first line with quoted text removed.
if echo "$COMMAND" | grep -qE '^[[:space:]]*(git|gh)[[:space:]]|pr-body\.sh'; then
  SCAN="$(printf '%s' "$COMMAND" | head -n 1 | sed -E "s/'[^']*'//g; s/\"[^\"]*\"//g")"
else
  SCAN="$COMMAND"
fi

# --- 4. Tokens: checked on the whole command, quoted text included -- a token in a commit message leaks just the same. ---
if echo "$COMMAND" | grep -qE '(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})'; then
  block "a GitHub token appears in this command." \
    "A token on a command line lands in shell history, the process list and this transcript. Export it in your own shell and refer to it as \$GITHUB_PERSONAL_ACCESS_TOKEN; never write its value."
fi
if echo "$SCAN" | grep -qE '(^|[[:space:];&|(`])(-e|--env)([[:space:]]+|=)GITHUB_PERSONAL_ACCESS_TOKEN='; then
  block "do not set GITHUB_PERSONAL_ACCESS_TOKEN to a value on a container command line." \
    "The local GitHub MCP server needs no token in the container: the client sends it per request. If one is ever required, inherit it with a bare '-e GITHUB_PERSONAL_ACCESS_TOKEN'."
fi
CMDPOS=$'(^|[;&|(`]|(sudo|env|nohup|time|exec|then|do|else)[[:space:]])[[:space:]]*'
if echo "$SCAN" | grep -qE "${CMDPOS}gh[[:space:]]+auth[[:space:]]+token([[:space:]);\`&|]|\$)"; then
  block "'gh auth token' is blocked." \
    "An agent must not read the user's GitHub token. The user exports their own token for the Gemini client; ask them to."
fi

# --- Container engine commands -------------------------------------------------------------------------------------------
ENGINE='(/[^[:space:];&|]*/)?(podman|docker)'
RUN="${CMDPOS}${ENGINE}[[:space:]]+(container[[:space:]]+)?(run|create)[[:space:]]"

# --- 1. Managed container images are started only by their managed scripts. ---
if echo "$SCAN" | grep -qE "${RUN}[^;&|]*github-mcp-server"; then
  block "do not start the GitHub MCP server image by hand." \
    "Use the managed script, which binds loopback only and keeps the token out of the container:
  ./scripts/github-mcp-podman.sh up      (and: down | status | logs | gemini-config)"
fi
if echo "$SCAN" | grep -qE "${RUN}[^;&|]*spanner-omni"; then
  block "do not start the Spanner Omni image by hand." \
    "Use mise or the managed script, which binds 127.0.0.1 loopback only and never uses --network host:
  mise run spanner:up                    (or: ./scripts/spanner-omni.sh up | down | status | logs)
See .claude/rules/spanner-code-graph.md and docs/spanner-code-graph.md."
fi

# --- 2. Bulk or whole-engine destruction. ---
if echo "$SCAN" | grep -qE "${CMDPOS}${ENGINE}[[:space:]]+system[[:space:]]+(reset|prune|migrate|renumber)([[:space:]]|\$)" \
  || echo "$SCAN" | grep -qE "${CMDPOS}${ENGINE}[[:space:]]+machine[[:space:]]+(rm|reset)([[:space:]]|\$)" \
  || echo "$SCAN" | grep -qE "${CMDPOS}${ENGINE}[[:space:]]+([a-z]+[[:space:]]+)?prune([[:space:]]|\$)"; then
  block "this podman command destroys state for the whole engine." \
    "The container engine is shared with other agents and with the user's own containers, images and volumes. Stop only the GitHub MCP container with './scripts/github-mcp-podman.sh down'. If a reset or prune is really needed, ask the user to run it."
fi
if echo "$SCAN" | grep -qE "${CMDPOS}${ENGINE}[[:space:]]+(container[[:space:]]+|image[[:space:]]+)?(rm|rmi|stop|kill|restart|pause)([[:space:]][^;&|]*)?([[:space:]]-[a-zA-Z]*a[a-zA-Z]*([[:space:]]|\$)|--all|\\\$\(|\`)" \
  || echo "$SCAN" | grep -qE "${ENGINE}[[:space:]][^;&|]*\|[[:space:]]*xargs([[:space:]]|\$)"; then
  block "do not remove, stop or kill containers in bulk." \
    "'--all', command substitution and 'xargs' act on containers that belong to other agents or the user. Name the single container you started, or use './scripts/github-mcp-podman.sh down'."
fi

# --- 3. Risky container options (any run/create, not just the MCP image). ---
if echo "$SCAN" | grep -qE "$RUN"; then
  if echo "$SCAN" | grep -qE '(^|[[:space:]])--privileged([[:space:]=]|$)'; then
    block "--privileged is blocked." "A privileged container has the host's full device and kernel access. Ask the user."
  fi
  if echo "$SCAN" | grep -qE '(^|[[:space:]])--(network|net|pid|ipc|uts|userns)([[:space:]]+|=)host([[:space:]]|$)'; then
    block "host namespaces are blocked (--network host, --pid host, ...)." \
      "They expose host networking or processes to the container. Publish a loopback port instead: -p 127.0.0.1:<host>:<container>."
  fi
  if echo "$SCAN" | grep -qE '(docker|podman|containerd)\.sock'; then
    block "mounting a container-engine socket is blocked." "It gives the container control of every other container on the host."
  fi
  if echo "$SCAN" | grep -qE '(^|[[:space:]])(-v|--volume|--mount)([[:space:]]+|=)(type=bind,)?(source=|src=)?(/|~|\$HOME|\$\{HOME\})(:|,|[[:space:]]|$)'; then
    block "mounting the host root or the home directory is blocked." "Mount only the specific directory the container needs."
  fi
  if echo "$SCAN" | grep -qE '(^|[[:space:]])(-P|--publish-all)([[:space:]]|$)'; then
    block "--publish-all is blocked." "It publishes every exposed port on all interfaces. Publish one loopback port: -p 127.0.0.1:<host>:<container>."
  fi
  # Every published port must name a loopback host address; a bare 8082:8082 listens on every interface.
  while IFS= read -r pub; do
    [ -n "$pub" ] || continue
    value="$(printf '%s' "$pub" | sed -E 's/^[[:space:]]*(-p|--publish)[[:space:]=]*//')"
    case "$value" in
      127.0.0.1:*|\[::1\]:*|localhost:*) ;;
      *)
        block "port '$value' would listen on every network interface." \
          "A published port without a loopback address is reachable from the LAN. Use -p 127.0.0.1:<host>:<container>."
        ;;
    esac
  done <<EOF
$(echo "$SCAN" | grep -oE '(^|[[:space:]])(-p|--publish)([[:space:]]+|=)[^[:space:]]+' | sed -E 's/^[[:space:]]+//')
EOF
fi

exit 0
