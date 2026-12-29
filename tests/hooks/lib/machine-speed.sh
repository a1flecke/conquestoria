# shellcheck shell=bash
# Sourced by tests/hooks/run.sh. How fast is this machine right now, and how long may a test take on it?
#
# Why: on 2026-12-28 dev-server.test.sh passed every scenario but took 42 s against its 40 s limit (budget 15, usually
# 14-16 s). The runner was slow for a while: the tests beside it took 2 to 5 times as long too. The run failed on main
# and nothing was deployed. A budget compares a test with itself on an ordinary runner, so a slow spell must not count
# against it, and a test that really grew must still fail.
#
# How: run.sh times one small fixed job before the first test and after each one, and judges the budgets when all have
# run. The fastest sample is what this runner can do; the average of the two around a test is how it did meanwhile. A
# test gets that much more time, never less than its limit and never more than HOOK_TEST_MAX_SLOWDOWN times it.

HOOK_TEST_MAX_SLOWDOWN=3

# Mostly process start-up, like the hook tests themselves.
hook_test_speed_job() {
  local i
  for ((i = 0; i < 60; i++)); do sh -c : ; done
}

# hook_test_speed_sample: milliseconds the job takes, the better of two so that one hiccup is not a slow machine.
hook_test_speed_sample() {
  local LC_ALL=C TIMEFORMAT=%3R best="" taken i
  for ((i = 0; i < 2; i++)); do
    taken="$( { time hook_test_speed_job >/dev/null 2>&1; } 2>&1 )"
    taken="$(printf '%s' "$taken" | tr -d .)"
    case "$taken" in ''|*[!0-9]*) continue ;; esac
    taken=$((10#$taken))
    if [ -z "$best" ] || [ "$taken" -lt "$best" ]; then best="$taken"; fi
  done
  [ -z "$best" ] || echo $(( best > 0 ? best : 1 ))
}

# hook_test_over_budget <slack seconds>: reads "<name> <seconds> <budget> <before ms> <after ms>" lines and prints one
# line per test that took too long. Without speed samples a test gets its plain limit.
hook_test_over_budget() {
  awk -v slack="$1" -v most="$HOOK_TEST_MAX_SLOWDOWN" '
    NF == 5 { n++; line[n] = $0; for (i = 4; i <= 5; i++) if ($i > 0 && (!fastest || $i < fastest)) fastest = $i }
    END {
      for (k = 1; k <= n; k++) {
        split(line[k], f, " ")
        slow = (f[4] > 0 && f[5] > 0) ? (f[4] + f[5]) / (2 * fastest) : 1
        if (slow > most) slow = most
        if (f[2] <= (f[3] * 2 + slack) * slow) continue
        printf "%s: took %ds, more than twice its %ds budget plus %ds", f[1], f[2], f[3], slack
        if (slow >= 1.05) printf ", also after allowing for a machine %.1f times slower than its best", slow
        print " (tests/hooks/time-budgets.txt)"
      }
    }'
}
