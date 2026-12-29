#!/usr/bin/env bash
# #2445 — Explicit local diagnostic for early/mid/late campaign window replays (rounds 46-50, 146-150, 296-300).
#
# PARTIAL EVIDENCE ONLY: a window replay can never satisfy a full campaign gate or prove that
# intervening rounds behaved correctly. Keeps the long-horizon suite isolated and respects
# shared-host capacity via run-with-capacity-slot.sh.
#
# Usage:
#   ./scripts/run-ai-window-replay.sh --capture                                # generate baseline pack once
#   ./scripts/run-ai-window-replay.sh                                          # replay warm pack (reproduce-baseline)
#   ./scripts/run-ai-window-replay.sh --mode compare-changed-code              # replay frozen pack against changed code
#   ./scripts/run-ai-window-replay.sh --windows late,mid,early                 # custom subset or order
#   ./scripts/run-ai-window-replay.sh --seed lh-explorer-small --generate-if-missing
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SEED="${CAMPAIGN_WINDOW_SEED:-lh-explorer-small}"
MODE="${CAMPAIGN_WINDOW_MODE:-reproduce-baseline}"
CAPTURE="${CAMPAIGN_WINDOW_CAPTURE:-0}"
GENERATE_IF_MISSING="${CAMPAIGN_WINDOW_GENERATE_IF_MISSING:-0}"
WINDOWS="${CAMPAIGN_WINDOW_IDS:-}"
CACHE_DIR="${CAMPAIGN_WINDOW_DIR:-.vite/campaign-windows}"
REPORT="${CAMPAIGN_WINDOW_REPORT:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --seed)
      SEED="${2:-}"
      shift 2
      ;;
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --capture)
      CAPTURE=1
      shift
      ;;
    --generate-if-missing)
      GENERATE_IF_MISSING=1
      shift
      ;;
    --windows)
      WINDOWS="${2:-}"
      shift 2
      ;;
    --cache-dir)
      CACHE_DIR="${2:-}"
      shift 2
      ;;
    --report)
      REPORT="${2:-}"
      shift 2
      ;;
    -h|--help)
      sed -n '2,13p' "$0"
      exit 0
      ;;
    *)
      echo "run-ai-window-replay.sh: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

export CAMPAIGN_WINDOW_REPLAY=1
export CAMPAIGN_WINDOW_SEED="$SEED"
export CAMPAIGN_WINDOW_MODE="$MODE"
export CAMPAIGN_WINDOW_CAPTURE="$CAPTURE"
export CAMPAIGN_WINDOW_GENERATE_IF_MISSING="$GENERATE_IF_MISSING"
export CAMPAIGN_WINDOW_IDS="$WINDOWS"
export CAMPAIGN_WINDOW_DIR="$CACHE_DIR"
if [ -n "$REPORT" ]; then
  export CAMPAIGN_WINDOW_REPORT="$REPORT"
fi

exec sh "$ROOT/scripts/run-with-capacity-slot.sh" ai-window-replay -- \
  ./scripts/run-with-mise.sh yarn vitest run \
  --config vitest.long-horizon.config.ts \
  --experimental.fsModuleCache \
  --no-isolate \
  --maxWorkers=1 \
  --disableConsoleIntercept \
  simulation/long-horizon/campaign-window-replay-diagnostic.test.ts
