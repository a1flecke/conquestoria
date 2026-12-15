# shellcheck shell=sh
# Sourced by tests/hooks/run.sh before each hook test. A hook test must never
# see the enclosing run's CI flag, verification knobs, agent identity or host
# lease; a test that must know it runs on CI reads HOOK_TEST_HOST_IS_CI. The one variable it sets is
# HVL_RECORD_AUDIT_FILE, the lease library's record audit (see hvl_audit_record).

HOOK_TEST_ENV_PREFIXES='VERIFY_ HVL_ HOST_VERIFICATION_ DURABLE_ CONQUESTORIA_'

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
  TMPDIR="$1"
  export TMPDIR
  # The lease library's record audit (hvl_audit_record); run.sh fails the test when this file is not empty.
  HVL_RECORD_AUDIT_FILE="$(hook_test_record_audit_file "$1")"
  export HVL_RECORD_AUDIT_FILE
}

# hook_test_record_audit_file <private tmpdir>: beside the test's TMPDIR, never in it, so no test sees it in a listing.
hook_test_record_audit_file() {
  printf '%s.record-audit\n' "$1"
}
