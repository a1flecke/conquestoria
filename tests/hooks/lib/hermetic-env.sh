# shellcheck shell=sh
# Sourced by tests/hooks/run.sh before each hook test. A hook test must never
# see the enclosing run's CI flag, verification knobs, agent identity or host
# lease; a test that must know it runs on CI reads HOOK_TEST_HOST_IS_CI. It sets a fixture ticket and
# HVL_RECORD_AUDIT_FILE, the lease library's record audit (see hvl_audit_record). It also moves mise's shim directories
# to the end of PATH (hook_test_path_shims_last).

HOOK_TEST_ENV_PREFIXES='VERIFY_ VERIFICATION_ HVL_ HOST_VERIFICATION_ DURABLE_ CONQUESTORIA_'

# A hook fixture is already owned by run.sh. Never submit fake commands to the
# host scheduler or let its process-tree drain compete with the marker under test.
# Admission tests explicitly unset the ticket and supply their own supervisor.
hook_test_fixture_scheduler() {
  export VERIFICATION_PARENT_TICKET=fixture
}

hook_test_env_prefixed_names() {
  env | awk -F= -v prefixes="$HOOK_TEST_ENV_PREFIXES" '
    BEGIN { n = split(prefixes, p, " ") }
    /^[A-Za-z_][A-Za-z0-9_]*=/ { for (i = 1; i <= n; i++) if (index($1, p[i]) == 1) { print $1; break } }
  '
}

hook_test_agent_env_names() {
  sh -c '. "$1"; hvl_agent_env_table' _ "$HOOK_TEST_LEASE_LIBRARY" | cut -d' ' -f2- | tr ' ' '\n'
}

hook_test_hermetic_env() {
  HOOK_TEST_HOST_IS_CI=''
  [ -z "${CI:-}" ] || HOOK_TEST_HOST_IS_CI=1
  export HOOK_TEST_HOST_IS_CI
  for hook_test_name in CI $(hook_test_env_prefixed_names) $(hook_test_agent_env_names); do
    unset "$hook_test_name"
  done
  hook_test_fixture_scheduler
  PATH="$(hook_test_path_shims_last "$PATH")"
  export PATH
  TMPDIR="$1"
  export TMPDIR
  # The lease library's record audit (hvl_audit_record); run.sh fails the test when this file is not empty.
  HVL_RECORD_AUDIT_FILE="$(hook_test_record_audit_file "$1")"
  export HVL_RECORD_AUDIT_FILE
  hook_test_live_tree_audit "$1"
}

# hook_test_live_tree_audit <private tmpdir>: puts the auditing git (lib/live-tree-bin) first on PATH. run.sh fails the
# test when a `git status` of the live worktree was recorded. Without a runner (HOOKS_DIR) there is nothing to audit.
hook_test_live_tree_audit() {
  [ -x "${HOOKS_DIR:-}/lib/live-tree-bin/git" ] || return 0
  # A runner started inside a hook test finds the outer runner's shim as `git`: keep the real one it already named.
  HOOK_TEST_REAL_GIT="${HOOK_TEST_REAL_GIT:-$(command -v git)}"
  HOOK_TEST_LIVE_ROOT="$(git -C "$HOOKS_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
  HOOK_TEST_LIVE_TREE_AUDIT_FILE="$(hook_test_live_tree_audit_file "$1")"
  export HOOK_TEST_REAL_GIT HOOK_TEST_LIVE_ROOT HOOK_TEST_LIVE_TREE_AUDIT_FILE
  PATH="$HOOKS_DIR/lib/live-tree-bin:$PATH"
  export PATH
}

# hook_test_path_shims_last <PATH>: the same directories, with mise's shim directories moved to the end. A shim
# resolves the whole mise configuration on every call before it runs the real binary: about 200 ms a call on a
# loaded host against 7 ms for the binary itself. jq is the worst case, because it falls through every shim to
# /usr/bin. The hook tests call jq and other tools hundreds of times, so this made antigravity-hooks.test.sh run 20x
# its budget inside the push gate. `mise exec` already puts the project's own tools ahead of the shims, so a shim is
# still found for a tool that nothing else provides.
hook_test_path_shims_last() {
  hook_test_rest=''
  hook_test_shims=''
  hook_test_ifs="$IFS"
  IFS=:
  set -f
  for hook_test_dir in $1; do
    case "$hook_test_dir" in
      */mise/shims | */mise/shims/ | "${MISE_DATA_DIR:-/nonexistent-mise-data-dir}/shims")
        hook_test_shims="${hook_test_shims:+$hook_test_shims:}$hook_test_dir" ;;
      *) hook_test_rest="${hook_test_rest:+$hook_test_rest:}$hook_test_dir" ;;
    esac
  done
  set +f
  IFS="$hook_test_ifs"
  if [ -n "$hook_test_rest" ] && [ -n "$hook_test_shims" ]; then
    printf '%s:%s\n' "$hook_test_rest" "$hook_test_shims"
  else
    printf '%s\n' "$hook_test_rest$hook_test_shims"
  fi
}

# hook_test_record_audit_file <private tmpdir>: beside the test's TMPDIR, never in it, so no test sees it in a listing.
hook_test_record_audit_file() {
  printf '%s.record-audit\n' "$1"
}

hook_test_live_tree_audit_file() {
  printf '%s.live-tree-audit\n' "$1"
}
