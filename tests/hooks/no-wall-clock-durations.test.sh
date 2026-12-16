#!/usr/bin/env bash
# A hook test never measures how long something took on the real clock (#1934 follow-up).
#
# run-durable-test-suite-no-lease.test.sh proved "a --no-lease run never waits for the lease" by requiring it to finish
# in under 2 wall-clock seconds. It takes 0.6 s on a quiet host; while the push gate ran the hook suite in parallel it
# read 2 and failed a push that had touched no script. A duration on the real clock stretches with host load, so it is
# not evidence of what a script did. Prove the behaviour instead: hold the lease until a release file and require the
# run to finish while it is still held, read a clock the test controls (a `date` shim reading FAKE_CLOCK_FILE), or check
# what the slow path would have left behind (a marker, a log line, a live pid).
#
# The guard flags, in every hook test shell file: bash's SECONDS duration counter, and a `$(( ))` that subtracts one
# real-clock reading from another (`$(date +%s)`, or a variable assigned from it). A deadline (`now + 3`) or a past
# timestamp (`now - 1`) is not a duration and passes. A measurement that is the point of the code (run.sh's budget
# report) says so on the line: `# wall-clock-ok: <reason>`.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# violations <file>...: prints file:line for each wall-clock duration.
violations() {
  perl -e '
    for my $file (@ARGV) {
      open(my $fh, "<", $file) or die "$file: $!";
      my @lines = <$fh>;
      close $fh;
      my %clock;
      for (@lines) {
        $clock{$1} = 1 while /\b([A-Za-z_][A-Za-z0-9_]*)=["\x27]?\$\(\s*date \+%s\s*\)/g;
      }
      my $n = 0;
      for my $line (@lines) {
        $n++;
        next if $line =~ /^\s*#/;
        next if $line =~ /#\s*wall-clock-ok:\s*\S/;
        if ($line =~ /(?:\$\{?|(?:^|[\s;(])(?=SECONDS=))SECONDS\b/) { print "$file:$n\n"; next; }
        my $hit = 0;
        while ($line =~ /\$\(\(/g) {
          my $i = pos($line); my $depth = 2; my $start = $i;
          while ($i < length($line) && $depth > 0) {
            my $c = substr($line, $i, 1);
            $depth++ if $c eq "(";
            $depth-- if $c eq ")";
            $i++;
          }
          my $body = substr($line, $start, $i - $start);
          $body =~ s/\$\(\s*date \+%s\s*\)/CLOCK/g;
          $body =~ s/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/exists $clock{$1} ? "CLOCK" : "VALUE"/ge;
          $body =~ s/\$?\b([A-Za-z_][A-Za-z0-9_]*)\b/exists $clock{$1} ? "CLOCK" : $1/ge;
          if ($body =~ /CLOCK\s*-\s*CLOCK/) { $hit = 1; last; }
        }
        print "$file:$n\n" if $hit;
      }
    }
  ' "$@"
}

# --- the guard catches what it must, and nothing else -----------------------------------------------------------------
cat > "$tmpdir/bad.sh" <<'EOF'
started="$(date +%s)"
elapsed=$(( $(date +%s) - started ))
finished=$(date +%s); took=$(( ${finished:-0} - ${started:-0} ))
SECONDS=0
[ "$SECONDS" -lt 5 ] || exit 1
EOF
cat > "$tmpdir/good.sh" <<'EOF'
# a comment may show the forbidden shape: elapsed=$(( $(date +%s) - started ))
now="$(date +%s)"; deadline=$(( ${now:-0} + 3 )); expired=$(( $(date +%s) - 1 ))
DEV_SERVER_TTL_SECONDS=2 HOOK_TEST_BUDGET_SLACK_SECONDS=0 run
count=$(( total - done ))
spent=$(( $(date +%s) - now ))  # wall-clock-ok: the fixture reports it, never judges by it
EOF
[ "$(violations "$tmpdir/bad.sh" | wc -l | tr -d ' ')" = 4 ] \
  || fail "the guard missed a wall-clock duration: $(violations "$tmpdir/bad.sh" | tr '\n' ' ')"
[ -z "$(violations "$tmpdir/good.sh")" ] || fail "the guard flagged a clean script: $(violations "$tmpdir/good.sh")"

# --- every hook test shell file ---------------------------------------------------------------------------------------
files="$(cd "$ROOT" && find tests/hooks -type f -name '*.sh' ! -name no-wall-clock-durations.test.sh | LC_ALL=C sort)"
[ -n "$files" ] || fail "found no hook test shell files to check"
found="$(cd "$ROOT" && violations $files || true)"
[ -z "$found" ] || fail "a hook test measures a duration on the real clock; prove the behaviour instead (a release file
the test controls, a FAKE_CLOCK_FILE date shim, or what the slow path leaves behind), or mark a deliberate measurement
'# wall-clock-ok: <reason>':
$found"

echo "no hook test measures a duration on the real clock"
