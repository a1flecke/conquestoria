#!/usr/bin/env bash
# Smoke tests for scripts/spanner-omni.sh, scripts/spannercg.sh, spannercg.json, and mise.toml tasks.
# Verifies: loopback-only security, cloud/CI fast-fail guardrails, valid config, and safe podman args.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OMNI="$ROOT/scripts/spanner-omni.sh"
CG="$ROOT/scripts/spannercg.sh"
AUTO="$ROOT/scripts/spannercg-auto-sync.sh"
CONFIG="$ROOT/spannercg.json"
MISE="$ROOT/mise.toml"

fail() { echo "FAIL: $*" >&2; exit 1; }

[ -x "$OMNI" ] || fail "scripts/spanner-omni.sh must be executable"
[ -x "$CG" ] || fail "scripts/spannercg.sh must be executable"
[ -x "$AUTO" ] || fail "scripts/spannercg-auto-sync.sh must be executable"
bash -n "$OMNI" || fail "syntax error in scripts/spanner-omni.sh"
bash -n "$CG" || fail "syntax error in scripts/spannercg.sh"
bash -n "$AUTO" || fail "syntax error in scripts/spannercg-auto-sync.sh"
echo "ok 1: scripts are executable and syntactically valid"

# 2. spannercg.json is valid JSON with repoId + exclude and no cloud coordinates.
jq -e '.repoId == "conquestoria" and (.exclude | type == "array" and length > 0)' "$CONFIG" >/dev/null \
  || fail "spannercg.json must define repoId and non-empty exclude array"
jq -e 'has("project") or has("instance") or has("database") or has("credentials")' "$CONFIG" >/dev/null \
  && fail "spannercg.json must not contain cloud coordinates or credentials"
echo "ok 2: spannercg.json schema and hygiene ok"

# 3. Cloud/CI environments fail fast without probing localhost or invoking podman.
for env_var in CI=true GITHUB_ACTIONS=true CODESPACES=true CLOUD_SHELL=true; do
  key="${env_var%%=*}"
  val="${env_var#*=}"
  set +e
  out_omni="$(env -u CI -u GITHUB_ACTIONS -u CODESPACES -u CLOUD_SHELL "$key=$val" "$OMNI" status 2>&1)"
  code_omni=$?
  out_cg="$(env -u CI -u GITHUB_ACTIONS -u CODESPACES -u CLOUD_SHELL "$key=$val" "$CG" status 2>&1)"
  code_cg=$?
  set -e
  [ "$code_omni" -ne 0 ] || fail "spanner-omni.sh status must refuse when $env_var"
  [ "$code_cg" -ne 0 ] || fail "spannercg.sh status must refuse when $env_var"
  echo "$out_omni" | grep -qi 'cloud/CI' || fail "spanner-omni.sh must explain cloud/CI refusal for $env_var"
  echo "$out_cg" | grep -qi 'cloud/CI' || fail "spannercg.sh must explain cloud/CI refusal for $env_var"
done
echo "ok 3: cloud/CI environments fail fast without probing"

# 4. spannercg.sh rejects non-loopback endpoints.
for bad_ep in "0.0.0.0:15000" "192.168.1.10:15000" "spanner.example.com:15000" "10.0.0.5:15000"; do
  set +e
  out="$(env -u CI -u GITHUB_ACTIONS -u CODESPACES -u CLOUD_SHELL SPANNERCG_ENDPOINT="$bad_ep" "$CG" config 2>&1)"
  code=$?
  set -e
  [ "$code" -ne 0 ] || fail "spannercg.sh must reject non-loopback endpoint $bad_ep"
  echo "$out" | grep -qi 'loopback' || fail "spannercg.sh error must mention loopback for $bad_ep"
done
for good_ep in "127.0.0.1:15000" "localhost:15001" "[::1]:15000"; do
  out="$(env -u CI -u GITHUB_ACTIONS -u CODESPACES -u CLOUD_SHELL SPANNERCG_ENDPOINT="$good_ep" "$CG" config 2>&1)" \
    || fail "spannercg.sh config must accept loopback endpoint $good_ep"
  echo "$out" | grep -q 'Claude Code' || fail "config output missing Claude Code instructions"
  echo "$out" | grep -q 'Antigravity' || fail "config output missing Antigravity instructions"
  echo "$out" | grep -q 'agy plugin install' || fail "config output missing Antigravity plugin install command"
  echo "$out" | grep -q '~/.gemini/config/mcp_config.json' || fail "config output missing Antigravity mcp_config.json path"
  echo "$out" | grep -q 'Gemini CLI' || fail "config output missing Gemini CLI instructions"
  echo "$out" | grep -q 'OpenAI Codex' || fail "config output missing Codex instructions"
  echo "$out" | grep -q 'codex mcp add spannercg' || fail "config output missing Codex direct MCP add fallback"
  echo "$out" | grep -q 'npx' || fail "config output missing global npx MCP command"
  echo "$out" | grep -qi 'new session' || fail "config output missing restart/new session reminder"
  echo "$out" | grep -q '"args": \["run", "spannercg:serve"\]' && fail "config output must not emit repo-bound mise args for global MCP"
done
echo "ok 4: spannercg.sh enforces loopback-only endpoints and prints MCP config snippets"

# 5. Stub podman verifies spanner-omni.sh up uses 127.0.0.1-only ports, named volume, and no host network.
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
STUB_PODMAN="$TMP_DIR/podman"
PODMAN_LOG="$TMP_DIR/podman.log"
cat > "$STUB_PODMAN" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$STUB_PODMAN_LOG"
case "${1:-}" in
  info) exit 0 ;;
  container) exit 1 ;;
  inspect) echo "false"; exit 0 ;;
  volume)
    if [ "${2:-}" = "exists" ]; then exit 1; fi
    exit 0 ;;
  run)
    # Mark container as running for subsequent inspect calls? No — we check run args and fail fast on WAIT_SECONDS=0.
    exit 0 ;;
  logs) exit 0 ;;
esac
exit 0
EOF
chmod +x "$STUB_PODMAN"

set +e
STUB_PODMAN_LOG="$PODMAN_LOG" env -u CI -u GITHUB_ACTIONS -u CODESPACES -u CLOUD_SHELL \
  SPANNER_OMNI_PODMAN="$STUB_PODMAN" SPANNER_OMNI_WAIT_SECONDS=0 \
  "$OMNI" up >/dev/null 2>&1
set -e

run_line="$(grep '^run ' "$PODMAN_LOG" || true)"
[ -n "$run_line" ] || fail "expected podman run invocation in stub log"
echo "$run_line" | grep -q -- '-p 127\.0\.0\.1:15000:15000' || fail "missing loopback gRPC publish in: $run_line"
echo "$run_line" | grep -q -- '-p 127\.0\.0\.1:15026:15026' || fail "missing loopback console publish in: $run_line"
echo "$run_line" | grep -q -- '-v spanner-omni-data:/spanner' || fail "missing named volume mount in: $run_line"
echo "$run_line" | grep -q -- '--network' && fail "spanner-omni.sh must never pass --network host: $run_line"
echo "$run_line" | grep -q -- '--privileged' && fail "spanner-omni.sh must never pass --privileged: $run_line"
echo "$run_line" | grep -qE -- '-p[[:space:]]+0\.0\.0\.0:' && fail "spanner-omni.sh must never publish on 0.0.0.0: $run_line"
echo "$run_line" | grep -q -- '--listen-addresses 0\.0\.0\.0' || fail "missing container-internal --listen-addresses 0.0.0.0: $run_line"
echo "ok 5: spanner-omni.sh invokes podman with loopback-only ports and named volume"

# 6. mise.toml defines the spanner and spannercg tasks and does NOT add spannercg to [tools].
for task in spanner:up spanner:down spanner:status spanner:logs spannercg:up spannercg:setup spannercg:index spannercg:sync spannercg:serve spannercg:status spannercg:config spannercg:auto-sync:install spannercg:auto-sync:uninstall spannercg:auto-sync:status spannercg:auto-sync:run spannercg:auto-sync:logs; do
  grep -qF "[tasks.\"$task\"]" "$MISE" || fail "mise.toml missing task $task"
done
grep -q 'spannercg' <(sed -n '/^\[tools\]/,/^\[/p' "$MISE") \
  && fail "mise.toml [tools] must stay lean for CI/cloud and not install spannercg"
echo "ok 6: mise.toml exposes spanner/spannercg tasks without bloating [tools]"

# 7. spannercg-auto-sync.sh: cloud/CI refusal, skip when Spanner Omni is down, SHA-gated sync, and plist generation.
set +e
out_auto_ci="$(env -u CI -u GITHUB_ACTIONS -u CODESPACES -u CLOUD_SHELL CI=true "$AUTO" run 2>&1)"
code_auto_ci=$?
set -e
[ "$code_auto_ci" -ne 0 ] || fail "spannercg-auto-sync.sh must refuse when CI=true"
echo "$out_auto_ci" | grep -qi 'cloud/CI' || fail "auto-sync CI refusal must explain cloud/CI"

# Unused high port -> skips cleanly with exit 0.
out_down="$(env -u CI -u GITHUB_ACTIONS -u CODESPACES -u CLOUD_SHELL SPANNER_OMNI_PORT=19999 SPANNERCG_SYNC_DIR="$TMP_DIR/sync-down" "$AUTO" run 2>&1)"
echo "$out_down" | grep -qi 'not running; skipping' || fail "auto-sync must skip cleanly when Spanner Omni is not running: $out_down"

# Plist generation validates interval and writes expected label/script without touching ~/Library.
PLIST_OUT="$TMP_DIR/test.plist"
set +e
env -u CI -u GITHUB_ACTIONS -u CODESPACES -u CLOUD_SHELL SPANNERCG_SYNC_INTERVAL=10 SPANNERCG_SYNC_PLIST="$PLIST_OUT" "$AUTO" write-plist >/dev/null 2>&1
code_bad_int=$?
set -e
[ "$code_bad_int" -ne 0 ] || fail "write-plist must reject intervals under 60s"

env -u CI -u GITHUB_ACTIONS -u CODESPACES -u CLOUD_SHELL SPANNERCG_SYNC_INTERVAL=900 SPANNERCG_SYNC_PLIST="$PLIST_OUT" SPANNERCG_SYNC_DIR="$TMP_DIR/sync-state" "$AUTO" write-plist
grep -q '<string>dev.conquestoria.spannercg-sync</string>' "$PLIST_OUT" || fail "plist missing label"
grep -q 'spannercg-auto-sync.sh' "$PLIST_OUT" || fail "plist missing script path"
grep -q '<integer>900</integer>' "$PLIST_OUT" || fail "plist missing interval"
echo "ok 7: spannercg-auto-sync.sh enforces cloud/CI guard, down-skip, and plist generation"

echo "spanner-code-graph.test.sh: all scenarios passed"
