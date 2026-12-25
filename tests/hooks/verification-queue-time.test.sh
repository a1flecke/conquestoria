#!/usr/bin/env bash
# A runaway ceiling measures a run, never the queue in front of it: the push gate asks the scheduler for admission
# first and starts its timer only as the admitted job. The scheduler's own half (it refuses to queue inside a timer and
# logs each wait for verify-pr to subtract) is tested in tests/hooks/lib/verification-supervisor.py.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

gate="$tmp/gate"
mkdir -p "$gate/scripts" "$gate/bin"
cp "$ROOT/scripts/verify-before-push.sh" "$ROOT/scripts/host-verification-lease.sh" "$gate/scripts/"
printf 'export default {};\n' > "$gate/scripts/run-with-timeout.mjs"
# A stand-in scheduler: it admits the job at once, or, with REFUSE_ADMISSION, never does.
cat > "$gate/scripts/verification-supervisor.py" <<'EOF'
import os, sys
assert not os.getenv('HVL_RUNAWAY_TIMER')
assert os.environ['VERIFICATION_PRIORITY'] == '0'
assert os.environ['VERIFICATION_CALLER'] == 'pre-push'
with open(os.environ['ADMISSION_LOG'], 'a') as log:
    print(sys.argv[1], 'deadline=' + os.environ['VERIFICATION_WAIT_DEADLINE_EPOCH'], file=log)
if os.getenv('REFUSE_ADMISSION'):
    sys.exit(75)
os.environ['VERIFICATION_PARENT_TICKET'] = sys.argv[1]
os.execvp(sys.argv[2], sys.argv[2:])
EOF
cat > "$gate/bin/node" <<'EOF'
#!/bin/sh
printf '%s|admitted as %s\n' "$3" "${VERIFICATION_PARENT_TICKET:-nothing}" >> "$TIMER_LOG"
shift 3
[ "$1" = "--" ] || exit 98
shift
exec "$@"
EOF
printf '#!/bin/sh\nexit 0\n' > "$gate/bin/yarn"
chmod +x "$gate/bin/node" "$gate/bin/yarn"

run_gate() {
  : > "$tmp/timer.log"
  : > "$tmp/admission.log"
  gate_status=0
  (
    cd "$gate"
    unset CI VERIFICATION_PARENT_TICKET
    env "$@" PATH="$gate/bin:$PATH" TIMER_LOG="$tmp/timer.log" ADMISSION_LOG="$tmp/admission.log" \
      HOST_VERIFICATION_LEASE_ROOT="$tmp/scope/root" sh scripts/verify-before-push.sh --no-mise
  ) > "$tmp/gate.out" 2>&1 || gate_status=$?
}

# --- 1. Each phase's timer starts inside its own admission ---
run_gate
[ "$gate_status" = 0 ] || { cat "$tmp/gate.out" >&2; fail "1: the push gate exited $gate_status"; }
printf '%s\n' 'test suite|admitted as heavy' 'production build|admitted as build' > "$tmp/expected"
cmp "$tmp/expected" "$tmp/timer.log" || { cat "$tmp/timer.log" >&2; fail "1: a timer started without its phase's admission"; }
echo "ok 1: the push gate starts each timer only once the scheduler admitted the phase"

# --- 2. The caller's deadline bounds the queue wait, and a refused gate fails closed with nothing run ---
now="$(date +%s)"
deadline=$(( ${now:-0} + 3600 ))
run_gate REFUSE_ADMISSION=1 VERIFY_DEADLINE_EPOCH="$deadline"
[ "$gate_status" = 75 ] || { cat "$tmp/gate.out" >&2; fail "2: a gate the scheduler never admitted exited $gate_status, not 75"; }
[ "$(cat "$tmp/admission.log")" = "heavy deadline=$deadline" ] || fail "2: wrong admission requests: $(cat "$tmp/admission.log")"
[ ! -s "$tmp/timer.log" ] || fail "2: a phase ran without admission: $(cat "$tmp/timer.log")"
echo "ok 2: the scheduler gets the caller's deadline, and a refused gate runs nothing"

echo "all verification queue-time scenarios passed"
