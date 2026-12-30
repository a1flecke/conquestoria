/**
 * #1002 — structural viewer-safety boundary for player-facing source.
 *
 * The differential harness (`viewer-safety.ts`) proves a surface is safe once it is tested. These
 * rules stop the bypass that makes a surface unsafe *before* anyone writes that test: a
 * player-facing module reaching past the viewer projection into omniscient state.
 *
 * Deliberately narrow — each rule names one realistic regression and carries an explicit,
 * reasoned allowlist, so it has zero false positives on the current tree:
 *
 * - `ai-internals`: `state.opponentAI` is the AI's private strategic state (national intent,
 *   plans, pressure ledgers for every civ). A #989 rival panel or #991 war banner that reads
 *   `opponentAI.nationalIntentByCiv[rival]` directly skips the contact gate #1090's
 *   `derivePostureWarnings` applies. Presentation must consume a viewer-scoped derivation.
 * - `ai-modules`: `src/engine/ai/**` reasons over omniscient state; UI/renderer/input must not import it.
 * - `raw-movement-resolver`: `resolveUnitMoveIntent` / `validateUnitMove` messages are
 *   omniscient. Player copy must come from `unit-movement-explainer` (path-aware redaction).
 * - `raw-battle-forecast` (#1135): the omniscient forecast carries every applied modifier fact,
 *   including the enemy's hidden ones. Player surfaces must use `battle-forecast-projection`.
 */

export type ViewerBoundaryRule = 'ai-internals' | 'ai-modules' | 'raw-movement-resolver' | 'raw-battle-forecast';

export interface ViewerBoundaryViolation {
  rule: ViewerBoundaryRule;
  file: string;
  line: number;
  text: string;
}

interface RuleSpec {
  rule: ViewerBoundaryRule;
  /** Repo-relative path prefixes the rule governs. */
  scope: readonly string[];
  pattern: RegExp;
  /** Repo-relative file → reason. Every entry must still match something (checked by the test). */
  allow: Readonly<Record<string, string>>;
}

const PLAYER_FACING = ['src/adapters/ui/', 'src/application/', 'src/adapters/renderer/', 'src/adapters/input/', 'src/main.ts'];

export const VIEWER_BOUNDARY_RULES: readonly RuleSpec[] = [
  {
    rule: 'ai-internals',
    scope: PLAYER_FACING,
    pattern: /\bopponentAI\b/,
    // The handoff's own-ledger read (strategic-audio dedup) is `acknowledgeTurnHandoffSummary` in the engine layer.
    allow: {},
  },
  {
    rule: 'ai-modules',
    // src/application orchestrates the simulation (it legitimately runs the AI round); it is not a
    // rendering surface, so this rule governs only the modules that draw or interpret input.
    scope: ['src/adapters/ui/', 'src/application/notification-routes/', 'src/application/presentation/', 'src/adapters/renderer/', 'src/adapters/input/'],
    pattern: /from\s+['"]@\/engine\/ai\//,
    allow: {},
  },
  {
    rule: 'raw-movement-resolver',
    scope: PLAYER_FACING,
    pattern: /\b(resolveUnitMoveIntent|validateUnitMove)\b/,
    allow: {
      'src/application/view-models/unit-movement-explainer.ts': 'the viewer projection itself: it asks the resolver and re-words every refusal from what the viewer knows',
    },
  },
  {
    rule: 'raw-battle-forecast',
    scope: PLAYER_FACING,
    pattern: /\b(forecastCombat|forecastAirStrike)\b|@\/domain\/combat\/(battle-forecast|air-strike-forecast)\.queries['"]/,
    allow: {
      'src/application/view-models/battle-forecast-projection.ts': 'the viewer projection itself: the only place the omniscient forecast is read',
      'src/application/view-models/air-strike-forecast-projection.ts': 'the viewer projection of the air-strike forecast (#1213): redacts every context before the chain is evaluated',
    },
  },
];

function stripComments(source: string): string {
  // Keep line structure so reported line numbers stay accurate.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\n]/g, ' '))
    .replace(/\/\/.*$/gm, '');
}

function inScope(file: string, scope: readonly string[]): boolean {
  return scope.some(prefix => (prefix.endsWith('/') ? file.startsWith(prefix) : file === prefix));
}

/** Pure matcher: the violations `source` (at repo-relative `file`) would introduce. */
export function findViewerBoundaryViolations(file: string, source: string): ViewerBoundaryViolation[] {
  const lines = stripComments(source).split('\n');
  const violations: ViewerBoundaryViolation[] = [];
  for (const spec of VIEWER_BOUNDARY_RULES) {
    if (!inScope(file, spec.scope) || spec.allow[file]) continue;
    lines.forEach((line, index) => {
      if (spec.pattern.test(line)) {
        violations.push({ rule: spec.rule, file, line: index + 1, text: line.trim() });
      }
    });
  }
  return violations;
}
