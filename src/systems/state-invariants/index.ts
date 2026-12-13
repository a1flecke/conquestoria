import type { GameState } from '@/core/types';
import { GameStateInvariantError } from './invariant-support';
import {
  assertDiplomacyRequestsAndVictoryIntegrity,
  assertEntityIdsAndNumericBounds,
  assertEspionageSpyIntegrity,
  assertJsonSerializableAndFinite,
  assertProductionQueueLegality,
  assertResearchQueueLegality,
} from './content-invariants';
import {
  assertAirBaseIntegrity,
  assertBeastLairIntegrity,
  assertBilateralWar,
  assertCargoReciprocity,
  assertCityRosters,
  assertUnitRosters,
} from './entity-invariants';
import {
  assertActiveWarHistoryIntegrity,
  assertGrandContestIntegrity,
  assertMarketplaceReferences,
  assertMaterialReserveIntegrity,
  assertMinorCivGraduationIntegrity,
  assertNationalProjectUniqueness,
  assertNoEliminatedCivEntities,
  assertNoIllegalBlockingOccupancy,
  assertOpponentAIPortfolioIntegrity,
  assertTreatyReciprocity,
  assertUnitsOnEnterableTerrain,
  assertVassalageReciprocity,
} from './relationship-invariants';

/**
 * #1995 — the `GameState` invariant oracle. Every check is a named `(state) => void` that throws a
 * `GameStateInvariantError` listing its problems. The registry is the list: never restate it in prose.
 */
export interface GameStateInvariant {
  readonly name: string;
  readonly check: (state: GameState) => void;
}

/** Cross-system structural invariants (#1006, #1003): the save-compatibility matrix runs exactly these. */
export const SAVE_STATE_INVARIANTS: readonly GameStateInvariant[] = [
  { name: 'bilateral-war', check: assertBilateralWar },
  { name: 'active-war-history', check: assertActiveWarHistoryIntegrity },
  { name: 'city-rosters', check: assertCityRosters },
  { name: 'unit-rosters', check: assertUnitRosters },
  { name: 'cargo-reciprocity', check: assertCargoReciprocity },
  { name: 'air-base-integrity', check: assertAirBaseIntegrity },
  { name: 'beast-lair-integrity', check: assertBeastLairIntegrity },
  { name: 'vassalage-reciprocity', check: assertVassalageReciprocity },
  { name: 'treaty-reciprocity', check: assertTreatyReciprocity },
  { name: 'national-project-uniqueness', check: assertNationalProjectUniqueness },
  { name: 'marketplace-references', check: assertMarketplaceReferences },
  { name: 'material-reserves', check: assertMaterialReserveIntegrity },
  { name: 'opponent-ai-portfolio-integrity', check: assertOpponentAIPortfolioIntegrity },
  { name: 'no-eliminated-civ-entities', check: assertNoEliminatedCivEntities },
  { name: 'no-illegal-blocking-occupancy', check: assertNoIllegalBlockingOccupancy },
  { name: 'units-on-enterable-terrain', check: assertUnitsOnEnterableTerrain },
  { name: 'minor-civ-graduation-integrity', check: assertMinorCivGraduationIntegrity },
  { name: 'grand-contest-integrity', check: assertGrandContestIntegrity },
];

/** Every invariant (#1957): content and shape checks, then the cross-system structural ones. */
export const GAME_STATE_INVARIANTS: readonly GameStateInvariant[] = [
  { name: 'json-serializable-and-finite', check: assertJsonSerializableAndFinite },
  { name: 'entity-id-and-numeric-bounds', check: assertEntityIdsAndNumericBounds },
  { name: 'production-queue-legality', check: assertProductionQueueLegality },
  { name: 'research-queue-legality', check: assertResearchQueueLegality },
  { name: 'espionage-spy-integrity', check: assertEspionageSpyIntegrity },
  { name: 'diplomacy-requests-and-victory', check: assertDiplomacyRequestsAndVictoryIntegrity },
  ...SAVE_STATE_INVARIANTS,
];

/** One failed invariant: its registry name and each problem it found. */
export interface GameStateViolation {
  readonly invariant: string;
  readonly problems: readonly string[];
}

/**
 * Run every invariant and return what failed; never throws. A check that crashes on a malformed state is itself
 * reported as a violation of that invariant, so a production caller can always continue.
 */
export function collectGameStateViolations(
  state: GameState,
  invariants: readonly GameStateInvariant[] = GAME_STATE_INVARIANTS,
): GameStateViolation[] {
  const violations: GameStateViolation[] = [];
  for (const invariant of invariants) {
    try {
      invariant.check(state);
    } catch (error) {
      const problems = error instanceof GameStateInvariantError
        ? error.problems
        : [`check threw ${error instanceof Error ? `${error.name}: ${error.message}` : typeof error}`];
      violations.push({ invariant: invariant.name, problems });
    }
  }
  return violations;
}

/** The violations as one readable message, or `null` when there are none. */
export function formatGameStateViolations(violations: readonly GameStateViolation[], context?: string): string | null {
  if (violations.length === 0) return null;
  const where = context ? ` (${context})` : '';
  const sections = violations.map(v => `${v.invariant} invariant violated:\n  - ${v.problems.join('\n  - ')}`);
  return `game-state invariants violated${where}:\n\n${sections.join('\n\n')}`;
}

export { GameStateInvariantError };
