#!/usr/bin/env bash
# block-unsafe-podman.sh: guardrails for the local GitHub MCP container and for container engines on a shared host.
# Blocks (exit 2): starting the MCP image by hand, bulk/whole-engine destruction, privileged/host-namespace/socket/
# root-mount/non-loopback-published containers, and GitHub tokens on a command line. Allows the managed script, the
# narrow single-container commands, loopback publishing and mere mentions in git/gh messages.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOOK="$ROOT/.claude/hooks/block-unsafe-podman.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }

run_hook() {
  jq -n --arg command "$1" '{tool_name: "Bash", tool_input: {command: $command}}' | bash "$HOOK" >/dev/null 2>&1
}

expect_block() {
  set +e; run_hook "$1"; code=$?; set -e
  [ "$code" -eq 2 ] || fail "expected block (exit 2), got $code for: $1"
}

expect_allow() {
  set +e; run_hook "$1"; code=$?; set -e
  [ "$code" -eq 0 ] || fail "expected allow (exit 0), got $code for: $1"
}

# Build token-shaped strings at runtime so no token-looking literal is committed (secret scanners).
FAKE_PAT="ghp_$(printf 'a%.0s' $(seq 1 30))"
FAKE_FINE="github_pat_$(printf 'b%.0s' $(seq 1 30))"

# 1. Managed container images are started only by their managed scripts.
expect_block 'podman run -d --rm -p 127.0.0.1:8082:8082 ghcr.io/github/github-mcp-server http'
expect_block 'podman run -i --rm ghcr.io/github/github-mcp-server'
expect_block 'docker run -i --rm ghcr.io/github/github-mcp-server'
expect_block '/opt/podman/bin/podman run --rm ghcr.io/github/github-mcp-server http --port 8082'
expect_block 'podman container run ghcr.io/github/github-mcp-server'
expect_block 'cd /tmp && podman create ghcr.io/github/github-mcp-server'
expect_block 'podman run -d -p 127.0.0.1:15000:15000 us-docker.pkg.dev/spanner-omni/images/spanner-omni:latest start-single-server'
expect_block 'docker run -d --network host us-docker.pkg.dev/spanner-omni/images/spanner-omni:latest start-single-server'
expect_block '/opt/podman/bin/podman create us-docker.pkg.dev/spanner-omni/images/spanner-omni:latest'
echo "ok 1: starting managed container images (github-mcp-server, spanner-omni) by hand is blocked"

# 2. Bulk or whole-engine destruction.
expect_block 'podman system reset'
expect_block 'podman system reset --force'
expect_block 'podman system prune -a'
expect_block 'podman machine rm'
expect_block 'podman machine reset'
expect_block 'podman image prune -a'
expect_block 'podman volume prune'
expect_block 'podman container prune'
expect_block 'podman rm -af'
expect_block 'podman rm --all --force'
expect_block 'podman stop --all'
expect_block 'podman kill -a'
expect_block 'podman rmi -a'
expect_block 'podman rm -f $(podman ps -aq)'
expect_block 'podman rm -f `podman ps -aq`'
expect_block 'podman ps -aq | xargs podman rm -f'
expect_block 'sudo podman system reset'
echo "ok 2: bulk and whole-engine destruction is blocked"

# 3. Risky container options, for any image.
expect_block 'podman run --privileged alpine sh'
expect_block 'podman run --network host alpine'
expect_block 'podman run --network=host alpine'
expect_block 'podman run --net=host alpine'
expect_block 'podman run --pid=host alpine'
expect_block 'podman run -v /run/podman/podman.sock:/var/run/docker.sock alpine'
expect_block 'podman run -v /:/host alpine'
expect_block 'podman run -v $HOME:/home alpine'
expect_block 'podman run -v ~:/home alpine'
expect_block 'podman run -P alpine'
expect_block 'podman run -p 8080:80 nginx'
expect_block 'podman run -p 0.0.0.0:8080:80 nginx'
expect_block 'podman run --publish 8080:80 nginx'
expect_block 'podman run -p 127.0.0.1:8080:80 -p 9090:90 nginx'
echo "ok 3: privileged, host-namespace, socket, root-mount and non-loopback containers are blocked"

# 4. Tokens.
expect_block "curl -H 'Authorization: Bearer $FAKE_PAT' http://127.0.0.1:8082/"
expect_block "export GITHUB_PERSONAL_ACCESS_TOKEN=$FAKE_FINE"
expect_block "git commit -m 'oops $FAKE_PAT'"
expect_block 'podman run -e GITHUB_PERSONAL_ACCESS_TOKEN=abc alpine'
expect_block 'podman run --env=GITHUB_PERSONAL_ACCESS_TOKEN=abc alpine'
expect_block 'gh auth token'
expect_block 'export GITHUB_PERSONAL_ACCESS_TOKEN=$(gh auth token)'
echo "ok 4: tokens on a command line and 'gh auth token' are blocked"

# Allowed: the managed scripts and every narrow, single-container command.
expect_allow './scripts/github-mcp-podman.sh up'
expect_allow './scripts/github-mcp-podman.sh down'
expect_allow './scripts/github-mcp-podman.sh status'
expect_allow './scripts/github-mcp-podman.sh logs -f'
expect_allow './scripts/github-mcp-podman.sh gemini-config'
expect_allow 'GITHUB_MCP_PORT=9191 GITHUB_MCP_READ_ONLY=1 ./scripts/github-mcp-podman.sh up'
expect_allow './scripts/spanner-omni.sh up'
expect_allow './scripts/spanner-omni.sh down'
expect_allow './scripts/spanner-omni.sh status'
expect_allow './scripts/spannercg.sh setup'
expect_allow 'mise run spanner:up'
expect_allow 'mise run spannercg:up'
expect_allow 'podman ps'
expect_allow 'podman ps -a'
expect_allow 'podman logs github-mcp-server'
expect_allow 'podman port github-mcp-server'
expect_allow 'podman inspect github-mcp-server'
expect_allow 'podman info'
expect_allow 'podman machine list'
expect_allow 'podman machine start'
expect_allow 'podman rm -f github-mcp-server'
expect_allow 'podman stop github-mcp-server'
expect_allow 'podman run --rm alpine echo hi'
expect_allow 'podman run -p 127.0.0.1:8080:80 nginx'
expect_allow 'podman run -p [::1]:8080:80 nginx'
expect_allow 'podman run --publish=localhost:8080:80 nginx'
expect_allow 'podman run -v /tmp/work:/work alpine ls'
expect_allow 'podman run -e GITHUB_PERSONAL_ACCESS_TOKEN alpine env'
expect_allow 'curl -H "Authorization: Bearer $GITHUB_PERSONAL_ACCESS_TOKEN" http://127.0.0.1:8082/readonly'
expect_allow 'gh auth status'
expect_allow './scripts/run-with-mise.sh yarn build'
echo "ok 5: the managed script and narrow single-container commands are allowed"

# Mere mentions in text are not commands.
expect_allow 'rg "podman system reset" docs'
expect_allow 'grep -rn "podman rm --all" .claude'
expect_allow 'echo podman'
expect_allow 'git commit -m "docs: never run podman system reset or gh auth token"'
expect_allow 'gh pr create --title "x" --body "agents must not podman run --privileged"'
expect_allow './scripts/pr-body.sh write x'
echo "ok 6: mentions inside search patterns and git/gh messages are allowed"

# The block message teaches the safe path and names the rule.
msg="$(jq -n --arg c 'podman run ghcr.io/github/github-mcp-server' '{tool_name:"Bash",tool_input:{command:$c}}' | bash "$HOOK" 2>&1 >/dev/null || true)"
echo "$msg" | grep -q 'scripts/github-mcp-podman.sh up' || fail "the block message does not name the managed script"
echo "$msg" | grep -q '.claude/rules/github-mcp-podman.md' || fail "the block message does not name the rule file"
msg="$(jq -n --arg c 'podman run us-docker.pkg.dev/spanner-omni/images/spanner-omni:latest' '{tool_name:"Bash",tool_input:{command:$c}}' | bash "$HOOK" 2>&1 >/dev/null || true)"
echo "$msg" | grep -q 'mise run spanner:up' || fail "the spanner-omni block message does not name mise run spanner:up"
echo "$msg" | grep -q '.claude/rules/spanner-code-graph.md' || fail "the spanner-omni block message does not name the spanner rule file"
msg="$(jq -n --arg c "export T=$FAKE_PAT" '{tool_name:"Bash",tool_input:{command:$c}}' | bash "$HOOK" 2>&1 >/dev/null || true)"
echo "$msg" | grep -q "$FAKE_PAT" && fail "the token block message echoes the token"
echo "ok 7: block messages name the safe path and never echo a token"

# Empty or non-Bash input is a no-op.
printf '{"tool_name":"Read","tool_input":{"file_path":"x"}}' | bash "$HOOK" >/dev/null 2>&1 || fail "a non-Bash payload must exit 0"
printf '' | bash "$HOOK" >/dev/null 2>&1 || fail "empty stdin must exit 0"
echo "ok 8: non-Bash and empty input pass"

echo "block-unsafe-podman.test.sh: all scenarios passed"
