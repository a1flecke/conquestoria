---
paths:
  - "scripts/**/*.sh"
  - ".claude/hooks/**"
  - ".githooks/**"
  - "tests/hooks/no-substitution-in-arithmetic.test.sh"
---

# Shell Script Rules

Why: `docs/rules-rationale/hooks-and-tooling.md` → "A signal at any lock step leaves nothing behind".

## Never substitute a command inside arithmetic (#1627 follow-up)
- Write `now="$(date +%s)"; age=$(( ${now:-0} - start ))`, never `$(( $(date +%s) - start ))`. On macOS's `/bin/sh`
  (bash 3.2) a signal during a substitution can run its trap in the next forked child, leaving the substitution empty;
  inside one `$(( ))` the empty operand is a fatal syntax error that replaces the trap's exit status.
- Default an empty value toward the safe answer: an age reads "too young to judge", a deadline reads "reached".
  The lease library's `hvl_file_age` does both. Enforced by `tests/hooks/no-substitution-in-arithmetic.test.sh`.
