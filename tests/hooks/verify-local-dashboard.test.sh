#!/usr/bin/env bash
# End-to-end test for scripts/verify-local-dashboard.py (#2166).
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
python3 -B "$ROOT/tests/hooks/lib/verify-local-dashboard.py"
