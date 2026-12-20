#!/usr/bin/env bash
# tests/hooks/run.sh runs every hook test without the enclosing run's
# verification knobs, agent identity or host lease, so a hook test passes or
# fails the same way under an agent, inside the push gate and in CI.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/scripts/host-verification-lease.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

agent_vars="$(sh -c '. "$1"; hvl_agent_env_table' _ "$LIB" | cut -d' ' -f2- | tr ' ' '\n')"
[ "$(printf '%s\n' "$agent_vars" | grep -c .)" -ge 4 ] || fail "the agent environment table is empty"

# --- 1. Agent detection reads no harness variable outside the shared table ---
detect_body="$(sed -n '/^hvl_detect_agent() {/,/^}/p' "$LIB")"
[ -n "$detect_body" ] || fail "1: hvl_detect_agent not found"
stray="$(printf '%s\n' "$detect_body" | grep -oE '\$\{[A-Z][A-Z0-9_]*' | tr -d '${' | sort -u | grep -vx 'CONQUESTORIA_AGENT' || true)"
[ -z "$stray" ] || fail "1: hvl_detect_agent reads $stray directly; add it to hvl_agent_env_table instead"
echo "ok 1: agent detection reads harness variables only through hvl_agent_env_table"

# --- 2. The runner clears every knob and agent variable and gives each test a private TMPDIR ---
iso="$tmp/iso"
mkdir -p "$iso/tests/hooks/lib" "$iso/scripts" "$tmp/bin"
cp "$ROOT/tests/hooks/run.sh" "$iso/tests/hooks/run.sh"
cp "$ROOT/tests/hooks/lib/hermetic-env.sh" "$iso/tests/hooks/lib/hermetic-env.sh"
cp "$ROOT/tests/hooks/lib/leftover-processes.sh" "$iso/tests/hooks/lib/leftover-processes.sh"
cp "$ROOT/tests/hooks/lib/hook-test-shards.sh" "$iso/tests/hooks/lib/hook-test-shards.sh"
cp "$LIB" "$iso/scripts/host-verification-lease.sh"
printf '#!/bin/sh\nexit 0\n' > "$tmp/bin/yarn"
chmod +x "$tmp/bin/yarn"
cat > "$iso/tests/hooks/probe.test.sh" <<'EOF'
#!/usr/bin/env bash
leaked="$(env | cut -d= -f1 | grep -E '^(CI$|VERIFY_|HVL_|HOST_VERIFICATION_|DURABLE_|CONQUESTORIA_)' | grep -vx HVL_RECORD_AUDIT_FILE || true)"
[ "$(env | grep '^VERIFICATION_' || true)" = 'VERIFICATION_PARENT_TICKET=fixture' ] ||
  { echo 'expected only the fixture ticket, never the outer scheduler environment' >&2; exit 1; }
[ "${HVL_RECORD_AUDIT_FILE:-}" = "$TMPDIR.record-audit" ] || { echo "HVL_RECORD_AUDIT_FILE is not this test's own audit file: ${HVL_RECORD_AUDIT_FILE:-unset}" >&2; exit 1; }
[ "${HOOK_TEST_HOST_IS_CI:-}" = 1 ] || { echo "HOOK_TEST_HOST_IS_CI does not report the caller's CI" >&2; exit 1; }
for name in $PROBE_AGENT_VARS; do
  eval "value=\${$name:-}"
  [ -z "$value" ] || leaked="$leaked $name"
done
[ -z "$leaked" ] || { echo "leaked: $leaked" >&2; exit 1; }
[ "$TMPDIR" != "$PROBE_OUTER_TMPDIR" ] && [ -d "$TMPDIR" ] || { echo "TMPDIR is not private" >&2; exit 1; }
printf '%s\n' "$TMPDIR" >> "$PROBE_TMPDIR_LOG"
EOF
cp "$iso/tests/hooks/probe.test.sh" "$iso/tests/hooks/probe-two.test.sh"
outer_env=""
for name in $agent_vars; do outer_env="$outer_env $name=set-by-caller"; done
# shellcheck disable=SC2086
env $outer_env \
  PATH="$tmp/bin:$PATH" \
  PROBE_AGENT_VARS="$(printf '%s ' $agent_vars)" \
  PROBE_OUTER_TMPDIR="${TMPDIR:-/tmp}" \
  PROBE_TMPDIR_LOG="$tmp/tmpdirs.log" \
  CI=true \
  VERIFICATION_PARENT_TICKET=outer \
  VERIFICATION_SUITE_OWNER=123 \
  VERIFICATION_ADMISSION_REFUSED_FILE=/caller/admission \
  VERIFY_TEST_TIMEOUT_SECONDS=2700 \
  HVL_RUNAWAY_TIMER=caller \
  HVL_BUDGET_DEPTH_0123=1 \
  HVL_RECORD_AUDIT_FILE=/caller/audit \
  HOST_VERIFICATION_LEASE_ROOT=/real/host/lease \
  DURABLE_FAILURE_KIND_FILE="$tmp/kind" \
  CONQUESTORIA_AGENT=claude \
  bash "$iso/tests/hooks/run.sh" > "$tmp/run.out" 2>&1 || { cat "$tmp/run.out" >&2; fail "2: a hook test saw the caller's environment"; }
[ "$(sort -u "$tmp/tmpdirs.log" | wc -l | tr -d ' ')" = 2 ] || fail "2: hook tests shared a TMPDIR"
echo "ok 2: every hook test runs without the caller's CI flag, knobs, agent identity or lease, in its own TMPDIR, with its own record audit"

# GitHub runs a shard directly with no local supervisor. It must get the same fixture route.
env -u VERIFICATION_PARENT_TICKET CI=true PATH="$tmp/bin:$PATH" PROBE_AGENT_VARS="" \
  PROBE_OUTER_TMPDIR="${TMPDIR:-/tmp}" PROBE_TMPDIR_LOG="$tmp/tmpdirs.log" \
  bash "$iso/tests/hooks/run.sh" > "$tmp/run.out" 2>&1 || { cat "$tmp/run.out" >&2; fail "2: unsupervised shard used a different route"; }

# --- 3. No hook test reads CI directly: it is always cleared, so the read would be dead ---
direct="$(grep -lE '\$\{?CI([^A-Za-z0-9_]|$)' "$ROOT"/tests/hooks/*.test.sh | grep -v '/hook-test-hermetic-env.test.sh$' || true)"
[ -z "$direct" ] || fail "3: these hook tests read CI directly; read HOOK_TEST_HOST_IS_CI instead: $direct"
echo "ok 3: hook tests learn about CI only through HOOK_TEST_HOST_IS_CI"

# --- 4. Mise shims go last on PATH: a shim re-resolves mise on every call (~200 ms loaded, against 7 ms) ---
reordered="$(env HOOK_TEST_LEASE_LIBRARY="$LIB" MISE_DATA_DIR=/data sh -c '
  . "$1"
  PATH="/home/u/.local/share/mise/shims:/usr/bin:/data/shims:/bin:/opt/tool/bin"
  hook_test_hermetic_env "$2"
  printf "%s" "$PATH"
' _ "$ROOT/tests/hooks/lib/hermetic-env.sh" "$tmp/shims")"
[ "$reordered" = "/usr/bin:/bin:/opt/tool/bin:/home/u/.local/share/mise/shims:/data/shims" ] \
  || fail "4: mise shim directories are not last on a hook test's PATH: $reordered"
untouched="$(sh -c '. "$1"; hook_test_path_shims_last "/usr/bin:/bin"' _ "$ROOT/tests/hooks/lib/hermetic-env.sh")"
[ "$untouched" = "/usr/bin:/bin" ] || fail "4: a PATH without shims changed: $untouched"
echo "ok 4: mise shim directories run last, after every real binary on PATH"

echo "all hook-test hermetic-environment scenarios passed"
