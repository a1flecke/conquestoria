#!/usr/bin/env bash
# #2444 — reproducible local timing baseline runner for ai-fast, playability, and single-seed campaigns.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

exec ./scripts/run-with-mise.sh node ./scripts/measure-ai-timings.mjs "$@"
