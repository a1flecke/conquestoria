#!/usr/bin/env bash
# #2306 / #2446 — the AI inner loop: Layer 1 invariants (tests/engine/ai/invariants) and Layer 2 MicroBoard puzzles
# (tests/engine/ai/puzzles). Two Vitest processes of one worker each run side by side, because a single process spends
# most of the time importing the game. Files share that import (--no-isolate) and transforms are cached between runs.
#
# Full check (default, required by verify:impact and ./scripts/dev.sh ai-fast):
#   ./scripts/run-ai-fast-probes.sh
#
# Selective affected-probe rerun (explicit opt-in; falls back automatically to full ai-fast on shared-helper,
# config/setup, broad-module, or ambiguous edits; never satisfies the full ai-fast gate when partial):
#   ./scripts/run-ai-fast-probes.sh --affected
#   ./scripts/run-ai-fast-probes.sh --affected --changed tests/engine/ai/puzzles/major-tactics.puzzles.test.ts
#   ./scripts/run-ai-fast-probes.sh --affected --order reverse --list
#
# Worktree-local warm worker (bounded TTL/max-runs, strict invalidation, automatic fallback):
#   ./scripts/run-ai-fast-probes.sh --warm-serve [--idle-ttl-ms 120000] [--max-runs 20]
#   ./scripts/run-ai-fast-probes.sh --warm [--changed <paths...>] [--order normal|reverse]
#   ./scripts/run-ai-fast-probes.sh --warm-status
#   ./scripts/run-ai-fast-probes.sh --warm-stop
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

case "${1:-}" in
  --warm-serve)
    shift
    exec ./scripts/run-with-mise.sh yarn node ./scripts/ai-fast-warm-runner.mjs serve "$@"
    ;;
  --warm)
    shift
    exec ./scripts/run-with-mise.sh yarn node ./scripts/ai-fast-warm-runner.mjs run "$@"
    ;;
  --warm-status)
    shift
    exec ./scripts/run-with-mise.sh yarn node ./scripts/ai-fast-warm-runner.mjs status "$@"
    ;;
  --warm-stop)
    shift
    exec ./scripts/run-with-mise.sh yarn node ./scripts/ai-fast-warm-runner.mjs stop "$@"
    ;;
esac

AFFECTED=0
LIST_ONLY=0
ORDER="normal"
JSON_OUT=""
CHANGED_ARGS=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --affected)
      AFFECTED=1
      shift
      ;;
    --full)
      AFFECTED=0
      shift
      ;;
    --list)
      LIST_ONLY=1
      shift
      ;;
    --order)
      ORDER="${2:-normal}"
      shift 2
      ;;
    --json)
      JSON_OUT="${2:-}"
      shift 2
      ;;
    --changed)
      shift
      while [ "$#" -gt 0 ]; do
        case "$1" in
          --*) break ;;
          *)
            CHANGED_ARGS+=("$1")
            shift
            ;;
        esac
      done
      ;;
    -h|--help)
      sed -n '2,19p' "$0"
      exit 0
      ;;
    *)
      echo "run-ai-fast-probes.sh: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

now_ms() {
  python3 -c 'import time; print(int(time.time() * 1000))'
}

run_group() {
  local log_file="$1"
  local time_file="$2"
  shift 2
  local t0
  t0="$(now_ms)"
  local rc=0
  VITEST_MAX_WORKERS=1 ./scripts/run-with-mise.sh yarn vitest run "$@" --no-isolate --experimental.fsModuleCache >"$log_file" 2>&1 || rc=$?
  local t1
  t1="$(now_ms)"
  local elapsed=$((t1 - t0))
  printf '%s\n' "$elapsed" >"$time_file"
  return "$rc"
}

logs="$(mktemp -d)"
trap 'rm -rf "$logs"' EXIT

INVARIANT_FILES=()
PUZZLE_FILES=()
SELECTION_MODE="full"
FALLBACK_REASON=""
PARTIAL_SELECTION="false"

parse_selector_lines() {
  local file="$1"
  while IFS=$'\t' read -r tag value; do
    case "$tag" in
      MODE) SELECTION_MODE="$value" ;;
      FALLBACK) FALLBACK_REASON="$value" ;;
      PARTIAL) PARTIAL_SELECTION="$value" ;;
      INVARIANT) [ -n "$value" ] && INVARIANT_FILES+=("$value") ;;
      PUZZLE) [ -n "$value" ] && PUZZLE_FILES+=("$value") ;;
    esac
  done <"$file"
}

if [ "$AFFECTED" -eq 1 ]; then
  SELECTOR_CMD=(./scripts/run-with-mise.sh node ./scripts/ai-fast-probe-selector.mjs --order "$ORDER")
  if [ "${#CHANGED_ARGS[@]}" -gt 0 ]; then
    SELECTOR_CMD+=(--changed "${CHANGED_ARGS[@]}")
  fi
  if [ "$LIST_ONLY" -eq 1 ]; then
    "${SELECTOR_CMD[@]}"
    exit 0
  fi
  "${SELECTOR_CMD[@]}" --format lines >"$logs/selection.lines"
  parse_selector_lines "$logs/selection.lines"
else
  if [ "$LIST_ONLY" -eq 1 ]; then
    ./scripts/run-with-mise.sh node ./scripts/ai-fast-probe-selector.mjs --full --order "$ORDER"
    exit 0
  fi
  if [ "$ORDER" = "reverse" ]; then
    ./scripts/run-with-mise.sh node ./scripts/ai-fast-probe-selector.mjs --full --order reverse --format lines >"$logs/selection.lines"
    parse_selector_lines "$logs/selection.lines"
  else
    INVARIANT_FILES=(tests/engine/ai/invariants)
    PUZZLE_FILES=(tests/engine/ai/puzzles)
  fi
fi

wall_start="$(now_ms)"
status=0
invariants_pid=""
printf '0\n' >"$logs/invariants.ms"
printf '0\n' >"$logs/puzzles.ms"
: >"$logs/invariants"
: >"$logs/puzzles"

if [ "${#INVARIANT_FILES[@]}" -gt 0 ]; then
  run_group "$logs/invariants" "$logs/invariants.ms" "${INVARIANT_FILES[@]}" &
  invariants_pid=$!
fi

if [ "${#PUZZLE_FILES[@]}" -gt 0 ]; then
  run_group "$logs/puzzles" "$logs/puzzles.ms" "${PUZZLE_FILES[@]}" || status=1
fi

if [ -n "$invariants_pid" ]; then
  wait "$invariants_pid" || status=1
fi

wall_end="$(now_ms)"
wall_ms=$((wall_end - wall_start))
invariants_ms="$(cat "$logs/invariants.ms")"
puzzles_ms="$(cat "$logs/puzzles.ms")"

if [ -s "$logs/invariants" ]; then
  cat "$logs/invariants"
fi
if [ -s "$logs/puzzles" ]; then
  cat "$logs/puzzles"
fi

if [ "$PARTIAL_SELECTION" = "true" ]; then
  echo "[PARTIAL SELECTION — DOES NOT SATISFY FULL ai-fast GATE] mode=$SELECTION_MODE invariants=${#INVARIANT_FILES[@]} (${invariants_ms}ms) puzzles=${#PUZZLE_FILES[@]} (${puzzles_ms}ms) wall=${wall_ms}ms"
else
  echo "ai-fast summary: mode=$SELECTION_MODE fallback=${FALLBACK_REASON:-none} invariantsMs=${invariants_ms} puzzlesMs=${puzzles_ms} wallMs=${wall_ms}"
fi

if [ -n "$JSON_OUT" ]; then
  mkdir -p "$(dirname "$JSON_OUT")"
  satisfies_gate="false"
  if [ "$PARTIAL_SELECTION" = "false" ] && [ "$status" -eq 0 ]; then
    satisfies_gate="true"
  fi
  printf '{"mode":"%s","fallbackReason":"%s","partialSelection":%s,"satisfiesFullAiFastGate":%s,"invariantsMs":%s,"puzzlesMs":%s,"wallMs":%s,"exitCode":%s}\n' \
    "$SELECTION_MODE" \
    "$FALLBACK_REASON" \
    "$PARTIAL_SELECTION" \
    "$satisfies_gate" \
    "$invariants_ms" \
    "$puzzles_ms" \
    "$wall_ms" \
    "$status" >"$JSON_OUT"
fi

exit "$status"
