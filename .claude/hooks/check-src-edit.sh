#!/usr/bin/env bash
# Claude Code PostToolUse hook — inspects the most recent Write/Edit target
# and returns exit 2 with stderr feedback if it contains known bug patterns.
#
# This script is fired by settings.json after every Write/Edit under src/.
# Exit 2 means "non-blocking error"; the tool already ran, stderr goes back
# to Claude as feedback for its next turn.

set -u

payload="$(cat)"
file_path="$(printf '%s' "$payload" | jq -r '.tool_input.file_path // empty')"
case "$file_path" in
  '') exit 0 ;;
  /*) ;;
  *)
    event_root="$(printf '%s' "$payload" | jq -r '.cwd // empty')"
    [ -n "$event_root" ] || exit 0
    file_path="$event_root/$file_path"
    ;;
esac

# Only police TypeScript source under src/
case "$file_path" in
  */src/*.ts|*/src/**/*.ts|*/src/*.tsx|*/src/**/*.tsx) : ;;
  *) exit 0 ;;
esac

[ -f "$file_path" ] || exit 0

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

target_root="$(git -C "$(dirname "$file_path")" rev-parse --show-toplevel 2>/dev/null)" || target_root=""
if [ -n "$target_root" ]; then
  hook_common="$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || exit 2
  target_common="$(git -C "$target_root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || exit 2
  [ "$hook_common" = "$target_common" ] || exit 0
  target_dir="$(cd "$(dirname "$file_path")" && pwd -P)" || exit 2
  file_path="$target_dir/$(basename "$file_path")"
  case "$file_path" in
    "$target_root"/src/*.ts|"$target_root"/src/*.tsx) ;;
    *) exit 0 ;;
  esac
fi

RNG_BASELINE_FILE="${target_root:-$REPO_ROOT}/.claude/rng-legacy-baseline.txt"
RNG_EXEMPT_FILES="src/systems/map-generator.ts src/systems/river-system.ts src/systems/seeded-lcg.ts src/systems/simulation-rng.ts src/systems/deterministic-hash.ts"

is_rng_exempt_file() {
  local f="$1" exempt
  for exempt in $RNG_EXEMPT_FILES; do
    [ "$f" = "$exempt" ] && return 0
  done
  return 1
}

is_rng_baselined() {
  local key="$1:$2" line
  [ -f "$RNG_BASELINE_FILE" ] || return 1
  while IFS= read -r line; do
    line="${line%%#*}"
    line="${line%"${line##*[![:space:]]}"}"
    [ "$line" = "$key" ] && return 0
  done < "$RNG_BASELINE_FILE"
  return 1
}

violations=""

append() {
  violations+="- $1
"
}

# --- cities[0] outside known-OK files ---
case "$file_path" in
  */src/ai/*|*/src/systems/faction-system.ts)
    : # allowed: capital heuristics
    ;;
  *)
    if grep -nE '\.cities\[0\]' "$file_path" >/dev/null; then
      lines="$(grep -nE '\.cities\[0\]' "$file_path" | head -5)"
      append "cities[0] used in a UI/recommendation path — cycle all cities (see .claude/rules/ui-panels.md):
$lines"
    fi
    ;;
esac

# --- direct mutation through session.getState() outside game-session.ts/ports.ts ---
case "$file_path" in
  */src/app/game-session.ts|*/src/app/ports.ts)
    : # allowed: game-session.ts is the one sanctioned mutation path; ports.ts is types-only
    ;;
  *)
    if grep -nE 'getState\(\)(\.[A-Za-z0-9_]+[!]?|\[[^]]+\])+\s*=[^=]' "$file_path" | grep -v '//' >/dev/null; then
      lines="$(grep -nE 'getState\(\)(\.[A-Za-z0-9_]+[!]?|\[[^]]+\])+\s*=[^=]' "$file_path" | grep -v '//' | head -5)"
      append "Direct mutation through session.getState() detected -- use session.commit()/session.update() instead (see docs/superpowers/specs/2026-08-15-gamesession-state-mutation-audit-design.md):
$lines"
    fi
    if grep -nE 'delete [A-Za-z0-9_.]*getState\(\)' "$file_path" >/dev/null; then
      lines="$(grep -nE 'delete [A-Za-z0-9_.]*getState\(\)' "$file_path" | head -5)"
      append "delete through session.getState() detected -- build a new object and use session.commit()/session.update() instead:
$lines"
    fi
    ;;
esac

# --- hand-rolled simulation RNG (#1021): new LCG constants and truncated-id
# charCodeAt() calls under src/systems, src/ai, src/core must use
# createSimulationRng() instead. Pre-existing occurrences are tracked in
# RNG_BASELINE_FILE by exact path:line and are not re-flagged; #982 shrinks
# that file as it converts each one.
if [ -n "$target_root" ]; then
  rel_path="${file_path#"$target_root/"}"
else
  rel_path="src/${file_path#*/src/}"
fi
case "$rel_path" in
  src/systems/*|src/ai/*|src/core/*)
    if ! is_rng_exempt_file "$rel_path"; then
      rng_pattern='([*]\s*(16807|48271|1664525|104729|92821|99991|73937|65599|7919|31337)\b)|(\.charCodeAt\([0-9]+\))'
      rng_lines=""
      rng_count=0
      while IFS=: read -r lineno content; do
        is_rng_baselined "$rel_path" "$lineno" && continue
        rng_count=$((rng_count + 1))
        [ "$rng_count" -le 5 ] && rng_lines="${rng_lines}${lineno}:${content}
"
      done < <(grep -nE "$rng_pattern" "$file_path" | grep -v '//' || true)
      if [ -n "$rng_lines" ]; then
        append "Hand-rolled simulation RNG constant or truncated-id charCodeAt() detected — use createSimulationRng() from src/systems/simulation-rng.ts instead (see .claude/rules/game-systems.md#deterministic-simulation-rng):
$rng_lines"
      fi
      turn_seed_lines="$(grep -nE 'createRng\(`[^`]*\.turn[^`]*`' "$file_path" \
        | grep -vE '^[0-9]+:[[:space:]]*(//|\*)|gameId' | head -5 || true)"
      if [ -n "$turn_seed_lines" ]; then
        append "createRng() template seed references .turn without gameId — use createSimulationRng(state, key) so campaigns diverge (see .claude/rules/game-systems.md#deterministic-simulation-rng, #1830):
$turn_seed_lines"
      fi
    fi
    ;;
  *) ;;
esac

# --- research progress is owned by tech-system or a versioned save migration ---
case "$file_path" in
  */src/systems/tech-system.ts|*/src/storage/save-migrations.ts|*/src/storage/research-cost-migration-v*.ts)
    : # explicit state authority / schema migration exception
    ;;
  *)
    if grep -nE 'researchProgress[[:space:]]*(\+?=)|researchProgress[[:space:]]*:[[:space:]]*([^,]*researchProgress[[:space:]]*[+\-]|0[,}]?)' "$file_path" | grep -v '//' >/dev/null; then
      lines="$(grep -nE 'researchProgress[[:space:]]*(\+?=)|researchProgress[[:space:]]*:[[:space:]]*([^,]*researchProgress[[:space:]]*[+\-]|0[,}]?)' "$file_path" | grep -v '//' | head -5)"
      append "Direct researchProgress mutation detected — use applyResearchBonus()/processResearch() in tech-system.ts (except versioned save migrations):
$lines"
    fi
    ;;
esac

# --- hardcoded 'player' ownership check ---
if grep -nE "=== ['\"]player['\"]|owner === ['\"]player['\"]" "$file_path" >/dev/null; then
  lines="$(grep -nE "=== ['\"]player['\"]|owner === ['\"]player['\"]" "$file_path" | head -5)"
  append "Hardcoded 'player' ownership check — use state.currentPlayer (see .claude/rules/ui-panels.md#hot-seat-multiplayer):
$lines"
fi

# --- catalog/runtime dependency boundary (#985/#1008/#1009): the city
# production modules own static catalogs and may consume the spy catalog leaf,
# but importing the espionage runtime (the barrel or any of its #1009 domain
# modules) closes a catalog-initialization cycle once espionage records
# Domination intelligence. Keep the classifier in spy-unit-types.ts so either
# system can depend on it safely.
case "$file_path" in
  */src/systems/city-*.ts)
    spy_runtime_lines="$(grep -nE "^[[:space:]]*import[[:space:]].*from[[:space:]]+['\"][^'\"]*espionage-" "$file_path" | head -5 || true)"
    if [ -n "$spy_runtime_lines" ]; then
      append "city production modules must import the spy classifier from spy-unit-types.ts, not an espionage runtime module (espionage-*) — that dependency closes a catalog-initialization cycle (see .claude/rules/game-systems.md#catalog-runtime-dependency-boundary):
$spy_runtime_lines"
    fi
    ;;
esac

# --- movement executor bypass (#1025) ---
# The low-level position movers must not be called outside the canonical movement
# system. New movement executors go through resolveUnitMoveIntent() +
# executeValidatedUnitMove() (see .claude/rules/movement-actions.md). A genuinely
# special world-actor path marks the call line 'movement-contract-exempt: <reason>'.
case "$file_path" in
  */src/systems/unit-low-level-move.ts|*/src/systems/unit-movement-system.ts)
    : # sanctioned
    ;;
  *)
    mv_lines="$(grep -nE 'moveUnitWithZoneOfControl\(|(^|[^.A-Za-z_])moveUnit\(' "$file_path" \
      | grep -vE 'movement-contract-exempt|^[0-9]+:[[:space:]]*(//|\*)|export function' | head -5 || true)"
    if [ -n "$mv_lines" ]; then
      append "Low-level unit mover called outside the movement system — route through resolveUnitMoveIntent()/executeValidatedUnitMove(), or mark the line 'movement-contract-exempt: <reason>' (see .claude/rules/movement-actions.md):
$mv_lines"
    fi
    ;;
esac

# --- Seize grant gate vocabulary (#1807) ---
# An attack/capture/bombard/assault executor must not read hasActed directly:
# canSpendUnitAction is the one action-points gate and the only one that honours an
# unspent same-turn Seize grant. Writes (`hasActed: true`) are fine; a positive fact
# check marks the line 'seize-grant-gate-exempt: <reason>'.
case "$file_path" in
  */src/systems/attack-targeting.ts|*/src/systems/city-bombardment-system.ts|*/src/systems/city-interaction.ts|*/src/systems/city-capture-system.ts|*/src/app/controllers/player-combat-actions.ts|*/src/systems/pirate-actions.ts)
    gate_lines="$(grep -nE '\.hasActed' "$file_path" \
      | grep -vE 'seize-grant-gate-exempt|^[0-9]+:[[:space:]]*(//|\*)|hasActed: ' | head -5 || true)"
    if [ -n "$gate_lines" ]; then
      append "Attack-family executor reads hasActed directly — route the action-points check through canSpendUnitAction (it honours an unspent Seize grant, #1807); a positive fact check marks the line 'seize-grant-gate-exempt: <reason>' (see .claude/rules/action-contracts.md):
$gate_lines"
    fi
    ;;
esac

# --- silent session writes (#1015) ---
# GameSession has no silent write. setStateWithoutRefresh was removed; the restricted
# unpublished.adopt() (closed set of named reasons, UnpublishedReason in
# src/app/ports.ts) may only be called from the controllers that own a reason.
sw_lines="$(grep -nE 'setStateWithoutRefresh' "$file_path" \
  | grep -vE '^[0-9]+:[[:space:]]*(//|\*|/\*)' | head -5 || true)"
if [ -n "$sw_lines" ]; then
  append "setStateWithoutRefresh was removed from GameSession (#1015) — publish with session.commit()/update()/batch(); a genuinely silent transition uses unpublished.adopt(state, reason) from a pinned owner (see .claude/rules/session-publication.md):
$sw_lines"
fi
case "$file_path" in
  */src/app/game-session.ts|*/src/app/controllers/campaign-entry-controller.ts|*/src/app/controllers/turn-flow-controller.ts|*/src/app/cross-cutting-helpers.ts)
    : # sanctioned owners of a named UnpublishedReason
    ;;
  *)
    adopt_lines="$(grep -nE 'unpublished\.adopt\(' "$file_path" \
      | grep -vE '^[0-9]+:[[:space:]]*(//|\*|/\*)' | head -5 || true)"
    if [ -n "$adopt_lines" ]; then
      append "unpublished.adopt() called outside a sanctioned owner (#1015) — use session.commit()/update()/batch(); adding an owner is a design decision pinned in tests/app/architecture-boundaries.test.ts (see .claude/rules/session-publication.md):
$adopt_lines"
    fi
    ;;
esac

# --- single-entry-point consequences (#1014) ---
# resolveStrategicStrike() is the primitive; executeStrategicLaunch() is the only entry point
# (reputation, witnesses, retaliation tracking). recordBeastSlain() is applied by
# applyCombatOutcomeToState() for every combat executor; nothing else calls it.
case "$file_path" in
  */src/systems/strategic-strike-system.ts|*/src/systems/strategic-launch-execution-system.ts)
    : # sanctioned
    ;;
  *)
    ss_lines="$(grep -nE 'resolveStrategicStrike\(' "$file_path" \
      | grep -vE '^[0-9]+:[[:space:]]*(//|\*|/\*)' | head -5 || true)"
    if [ -n "$ss_lines" ]; then
      append "resolveStrategicStrike() called outside strategic-launch-execution-system.ts — a strike must go through executeStrategicLaunch(), which applies the reputation, witness and retaliation-tracking consequences (see .claude/rules/caller-discipline.md):
$ss_lines"
    fi
    ;;
esac
case "$file_path" in
  */src/systems/beast-system.ts|*/src/systems/combat-reward-system.ts)
    : # sanctioned
    ;;
  *)
    bs_lines="$(grep -nE 'recordBeastSlain\(' "$file_path" \
      | grep -vE '^[0-9]+:[[:space:]]*(//|\*|/\*)' | head -5 || true)"
    if [ -n "$bs_lines" ]; then
      append "recordBeastSlain() called outside combat-reward-system.ts — the slay is a consequence of the kill and is applied by applyCombatOutcomeToState() for every executor; read its beastsSlain result instead (see .claude/rules/caller-discipline.md):
$bs_lines"
    fi
    ;;
esac

# --- unit removal is ONE transition (#1198) ---
# A unit leaves GameState through removeUnits() (src/systems/unit-removal-system.ts), which owns the
# whole cascade. Hand-rolled `delete units[...]`, rest-destructure or filter-rebuild forget some of it.
# Sanctioned: the module itself and src/storage (save normalizers/migrations repair persisted data).
case "$file_path" in
  */src/systems/unit-removal-system.ts|*/src/storage/*)
    : # sanctioned
    ;;
  */src/*.ts)
    ur_lines="$(grep -nE 'delete[[:space:]]+[A-Za-z_.!()]*[uU]nits\[|\]:[[:space:]]*_[A-Za-z]*,[[:space:]]*\.\.\.[A-Za-z]+[[:space:]]*\}[[:space:]]*=[[:space:]]*[A-Za-z_.()]*[uU]nits[[:space:]]*;?[[:space:]]*$|fromEntries\(Object\.entries\([A-Za-z_.()]*[uU]nits\)\.(filter|flatMap)' "$file_path" \
      | grep -vE '^[0-9]+:[[:space:]]*(//|\*|/\*)' | head -5 || true)"
    if [ -n "$ur_lines" ]; then
      append "Hand-rolled unit removal outside unit-removal-system.ts — call removeUnits() (or removeUnitsFromSlice() on working copies); it owns the roster, minor-roster, cargo-manifest, air-wing, spy-record and trade-route cascade (see .claude/rules/caller-discipline.md, #1198):
$ur_lines"
    fi
    ;;
esac

# --- single-side war/peace mutation (#995) ---
# declareWar() / makePeace() write ONE side of a war. Major↔major war state must
# stay bilateral by construction — use declareMajorWar() / makeMajorPeace().
# diplomacy-war.ts defines them; the minor-civ war paths update both sides
# themselves. declareMajorWar/makeMajorPeace do not match this pattern.
case "$file_path" in
  */src/systems/diplomacy-war.ts|*/src/systems/minor-civ-actions.ts|*/src/systems/minor-civ-coalition-system.ts)
    : # sanctioned
    ;;
  */src/*.ts)
    war_lines="$(grep -nE '(^|[^A-Za-z])(declareWar|makePeace)\(' "$file_path" | grep -v '//' | head -5 || true)"
    if [ -n "$war_lines" ]; then
      append "Single-side declareWar()/makePeace() outside diplomacy-war — use declareMajorWar()/makeMajorPeace() so major-war state stays bilateral (see .claude/rules/game-systems.md#bilateral-diplomacy):
$war_lines"
    fi
    ;;
esac

# --- single-side treaty mutation (#1003) ---
# signTreaty() writes ONE side's diplomacy.treaties array. A complete treaty
# requires both sides signed (see commitTreatyAgreement / the vassal-acceptance
# path in diplomacy-treaties.ts / diplomacy-vassal-rules.ts, the sole bilateral treaty mutation paths). The
# #846 scenario builder (diplomacy-step.ts) is also sanctioned — it
# deliberately bypasses commitTreatyAgreement's precondition guards to seed
# deterministic fixture state, same as buildScenario does elsewhere.
case "$file_path" in
  */src/systems/diplomacy-treaties.ts|*/src/testing/scenario-steps/diplomacy-step.ts)
    : # sanctioned
    ;;
  */src/*.ts)
    treaty_lines="$(grep -nE '(^|[^A-Za-z])signTreaty\(' "$file_path" | grep -v '//' | head -5 || true)"
    if [ -n "$treaty_lines" ]; then
      append "Single-side signTreaty() outside diplomacy-treaties — a treaty needs both sides signed so it stays bilateral (see .claude/rules/game-systems.md#bilateral-diplomacy):
$treaty_lines"
    fi
    ;;
esac

# --- domination authority boundary (#985): UI/AI consume observer-safe DTOs
# rather than the omniscient victory or sovereignty query. The victory adapter
# itself must use the canonical sovereignty facts rather than roster lengths.
case "$file_path" in
  */src/ui/*|*/src/ai/*)
    domination_lines="$(grep -nE "from ['\"][^'\"]*(domination-sovereignty|victory-system)['\"]" "$file_path" | head -5 || true)"
    if [ -n "$domination_lines" ]; then
      append "Authoritative domination queries are not available to UI or AI — consume observer-safe presentation/knowledge DTOs instead (see .claude/rules/game-systems.md#domination-authority):
$domination_lines"
    fi
    ;;
  */src/systems/victory-system.ts)
    roster_lines="$(grep -nE 'civilizations(\[[^]]+\]|\.[A-Za-z0-9_]+)\.(cities|units)' "$file_path" | head -5 || true)"
    if [ -n "$roster_lines" ]; then
      append "Victory may not use civilization roster lengths for liveness — consume canonical domination sovereignty facts instead (see .claude/rules/game-systems.md#domination-authority):
$roster_lines"
    fi
    ;;
esac

# --- raw state color interpolated into HTML/SVG markup (#1830) ---
raw_color_lines="$(grep -nE 'style="[^"]*\$\{[^}]*(\.color|defColor)\b|fill="[^"]*\$\{[^}]*(\.color|civColor|defColor)\b' "$file_path" \
  | grep -vE '^[0-9]+:[[:space:]]*(//|\*|/\*)' \
  | grep -vE 'sanitizeHexColor\(' | head -5 || true)"
if [ -n "$raw_color_lines" ]; then
  append "Raw color interpolated into HTML/SVG markup — validate through sanitizeHexColor() / isSafeHexColor() from src/core/html-safety.ts (see .claude/rules/ui-panels.md#unit-info-panels, #1830):
$raw_color_lines"
fi

# --- bare createElement('button') without style in src/ui/ ---
# Exceptions: ui-kit.ts (implementation) and primary-action-bar.ts (custom icon-bar design)
case "$file_path" in
  */src/ui/ui-kit.ts|*/src/ui/primary-action-bar.ts)
    : # exempt
    ;;
  */src/ui/*.ts)
    # For each line that contains createElement('button'), check lines N..N+8
    # for any style assignment (any .style. access, cssText, Object.assign with style,
    # or a createGameButton call). If none found, flag the button as bare/unstyled.
    bare_lines=""
    while IFS= read -r line_num; do
      block="$(sed -n "${line_num},$((line_num + 8))p" "$file_path" 2>/dev/null)"
      if ! printf '%s' "$block" | grep -qE '\.style\.|cssText|createGameButton|Object\.assign'; then
        src_line="$(sed -n "${line_num}p" "$file_path" 2>/dev/null)"
        bare_lines="${bare_lines}${line_num}: ${src_line}
"
      fi
    done < <(grep -nE "createElement\('button'\)" "$file_path" 2>/dev/null | cut -d: -f1)
    if [ -n "$bare_lines" ]; then
      append "Bare createElement('button') without adjacent style assignment in src/ui/ — use createGameButton() from src/ui/ui-kit.ts (see .claude/rules/ui-panels.md#no-bare-buttons):
${bare_lines}"
    fi
    ;;
esac

# --- dead return field (heuristic: literal 0/null followed by 'computed' comment) ---
if grep -nE ':\s*(0|null|\[\])\s*,\s*//\s*calculated' "$file_path" >/dev/null; then
  lines="$(grep -nE ':\s*(0|null|\[\])\s*,\s*//\s*calculated' "$file_path" | head -5)"
  append "Placeholder return field with 'calculated elsewhere' comment — populate it or remove the field (see .claude/rules/game-systems.md#no-dead-return-fields):
$lines"
fi

# --- hardcoded pixel size in sprite-overlay.ts (must derive from hexSize × SPRITE_OVERLAY_WORLD_SIZE_FACTOR) ---
case "$file_path" in
  */src/renderer/sprite-overlay.ts)
    if grep -nE 'width:[0-9]+px|height:[0-9]+px' "$file_path" | grep -v '//\|SPRITE_OVERLAY_WORLD_SIZE_FACTOR' >/dev/null; then
      lines="$(grep -nE 'width:[0-9]+px|height:[0-9]+px' "$file_path" | grep -v '//\|SPRITE_OVERLAY_WORLD_SIZE_FACTOR' | head -5)"
      append "Hardcoded px size in sprite-overlay.ts — wrapper size must derive from camera.hexSize × SPRITE_OVERLAY_WORLD_SIZE_FACTOR (see .claude/rules/sprites.md#sprite-overlay-sizing):
$lines"
    fi
    ;;
esac

# --- hardcoded numeric width/height SVG attribute in v2/index.ts's unit-sprite live fallback ---
# (different syntax from the sprite-overlay.ts check above: this is an SVG attribute, width="128",
# not a CSS style property, width:128px — the DOM overlay wrapper controls actual display size,
# so the inner <svg> must always be responsive: width="100%" height="100%".)
case "$file_path" in
  */src/renderer/sprites/v2/index.ts)
    if grep -nE 'width="[0-9]+"|height="[0-9]+"' "$file_path" | grep -v '//' >/dev/null; then
      lines="$(grep -nE 'width="[0-9]+"|height="[0-9]+"' "$file_path" | grep -v '//' | head -5)"
      append "Hardcoded numeric width/height SVG attribute in v2/index.ts — the DOM overlay wrapper controls display size; the inner <svg> must use width=\"100%\" height=\"100%\" (see .claude/rules/sprites.md#dom-overlay-live-fallback-for-uncovered-unit-sprites):
$lines"
    fi
    ;;
esac

# --- Object.assign(window or React import in sprite files ---
case "$file_path" in
  */src/renderer/sprites/*.tsx|*/src/renderer/sprites/*.ts)
    if grep -nE 'Object\.assign\(window' "$file_path" >/dev/null; then
      lines="$(grep -nE 'Object\.assign\(window' "$file_path" | head -5)"
      append "Object.assign(window,...) is banned in sprite files — use named exports (see .claude/rules/sprites.md):
$lines"
    fi
    if grep -nE "from ['\"]react['\"]|from ['\"]react-dom" "$file_path" >/dev/null; then
      lines="$(grep -nE "from ['\"]react['\"]|from ['\"]react-dom" "$file_path" | head -5)"
      append "React imports are banned in sprite files — use the custom jsx-runtime (see .claude/rules/sprites.md):
$lines"
    fi
    ;;
esac

lint_failed=0
if [ -n "$target_root" ]; then
  if ! lint_output="$("$target_root/scripts/run-with-mise.sh" yarn lint:src "$file_path" 2>&1)"; then
    printf 'check-src-edit: source lint failed in %s\n%s\n' "$target_root" "$lint_output" >&2
    lint_failed=1
  fi
fi

if [ -n "$violations" ]; then
  printf 'check-src-edit: possible rule violations in %s\n%s\n' "$file_path" "$violations" >&2
  exit 2
fi

[ "$lint_failed" -eq 0 ] || exit 2
exit 0
