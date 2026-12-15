# shellcheck shell=sh
# Sourced by tests/hooks/run.sh and tests/hooks/hook-test-budgets.test.sh: which CI shard runs each hook test.
#
# hook_test_shards <budgets file> <shard count> <test name>...
# Prints "<shard> <name>" for every named test. Tests go longest budget first (equal budgets in name order) onto the
# shard with the least budget so far (ties: the lower shard), so the split is a pure function of time-budgets.txt and
# the shards stay balanced as budgets change. A test without a budget goes to shard 1 (hook-test-budgets.test.sh fails
# until it has one).
hook_test_shards() {
  hook_test_shards_budgets="$1"
  hook_test_shards_count="$2"
  shift 2
  [ "$#" -gt 0 ] || return 0
  printf '%s\n' "$@" | awk -v count="$hook_test_shards_count" -v budgets="$hook_test_shards_budgets" '
    function cost(i) { return (names[i] in budget) ? budget[names[i]] : -1 }
    function before(x, y) { return cost(x) > cost(y) || (cost(x) == cost(y) && names[x] < names[y]) }
    BEGIN {
      while ((getline line < budgets) > 0)
        if (line ~ /^[0-9]+ [^ ]+$/) { split(line, field, " "); budget[field[2]] = field[1] + 0 }
    }
    { names[++n] = $0 }
    END {
      for (i = 1; i <= n; i++) order[i] = i
      for (i = 2; i <= n; i++)
        for (j = i; j > 1 && before(order[j], order[j - 1]); j--) { t = order[j]; order[j] = order[j - 1]; order[j - 1] = t }
      for (s = 1; s <= count; s++) load[s] = 0
      for (k = 1; k <= n; k++) {
        i = order[k]
        if (cost(i) < 0) { print 1, names[i]; continue }
        best = 1
        for (s = 2; s <= count; s++) if (load[s] < load[best]) best = s
        load[best] += cost(i)
        print best, names[i]
      }
    }'
}
