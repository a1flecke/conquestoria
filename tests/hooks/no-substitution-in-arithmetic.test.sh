#!/usr/bin/env bash
# No command substitution inside an arithmetic expansion in a production shell script (#1627 follow-up).
#
# On macOS's /bin/sh (bash 3.2) a signal that arrives during a command substitution stays pending; the next forked
# child runs the trap (its substitution comes back empty) and the shell itself runs it only at its next command
# boundary. `$(( $(hvl_now) - $(hvl_mtime_epoch f) ))` has no boundary inside it, so the empty operand is a fatal
# syntax error that ends the shell with 1 or 127 instead of the trap's 143. It failed host-verification-lease.test.sh
# ("cancelled waiter did not exit via SIGTERM convention: 1") inside verify-pr. Assign the substitution to a variable
# first and default an empty value (hvl_file_age does both); host-verification-lease-interrupt-every-step.test.sh
# reproduces the failure deterministically.

set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# violations <file>...: prints file:line for each `$(( ... ))` that contains `$(` or a backtick. Comment lines are
# skipped; the expansion's parentheses are matched, so a separate substitution later on the same line is not flagged.
violations() {
  perl -ne '
    next if /^\s*#/;
    my $line = $_;
    while ($line =~ /\$\(\(/g) {
      my $i = pos($line); my $depth = 2; my $start = $i;
      while ($i < length($line) && $depth > 0) {
        my $c = substr($line, $i, 1);
        $depth++ if $c eq "(";
        $depth-- if $c eq ")";
        $i++;
      }
      my $body = substr($line, $start, $i - $start);
      if ($body =~ /\$\(|`/) { print "$ARGV:$.\n"; last; }
    }
    close ARGV if eof;
  ' "$@"
}

# --- the guard catches what it must, and nothing else -----------------------------------------------------------------
cat > "$tmpdir/bad.sh" <<'EOF'
age=$(( $(date +%s) - start ))
x=$((a + `date +%s`))
EOF
cat > "$tmpdir/good.sh" <<'EOF'
# a comment may show the forbidden shape: $(( $(date +%s) - start ))
now="$(date +%s)"; age=$(( ${now:-0} - start ))
n=$((n + 1)); label="$(printf '%s' "$n")"
EOF
[ "$(violations "$tmpdir/bad.sh" | wc -l | tr -d ' ')" = 2 ] || fail "the guard missed a substitution inside arithmetic: $(violations "$tmpdir/bad.sh")"
[ -z "$(violations "$tmpdir/good.sh")" ] || fail "the guard flagged a clean script: $(violations "$tmpdir/good.sh")"

# --- every production shell script ---------------------------------------------------------------------------------
files="$(cd "$ROOT" && { find scripts .claude/hooks -type f -name '*.sh'; find .githooks -type f; } | LC_ALL=C sort)"
[ -n "$files" ] || fail "found no shell scripts to check"
found="$(cd "$ROOT" && violations $files || true)"
[ -z "$found" ] || fail "a command substitution inside \$(( )) (assign it to a variable first, and default it if empty):
$found"

echo "no production shell script substitutes a command inside an arithmetic expansion"
