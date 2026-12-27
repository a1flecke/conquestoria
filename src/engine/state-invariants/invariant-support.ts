import type { GameState } from '@/core/types';

/**
 * #1995 — the error every `GameState` invariant throws. `invariant` is the registry name and `problems` lists each
 * violation, so `collectGameStateViolations` can report them without parsing the message.
 */
export class GameStateInvariantError extends Error {
  readonly invariant: string;
  readonly problems: readonly string[];

  constructor(message: string, invariant = 'game-state', problems: readonly string[] = [message]) {
    super(message);
    this.name = 'GameStateInvariantError';
    this.invariant = invariant;
    this.problems = problems;
  }
}

/** The one failure shape: `<name> invariant violated:` then one `  - ` line per problem. */
export function invariantViolated(invariant: string, problems: readonly string[]): GameStateInvariantError {
  return new GameStateInvariantError(`${invariant} invariant violated:\n  - ${problems.join('\n  - ')}`, invariant, problems);
}

export function majorCivIds(state: GameState): string[] {
  return Object.keys(state.civilizations);
}

/**
 * A city or unit is owned by a major civ (`state.civilizations`), a minor civ
 * (`state.minorCivs`, id like `mc-sparta`), or a non-roster actor
 * (`barbarian` / `pirate` / `beasts` / a crisis-force owner). Roster checks
 * apply to the first two; the third has no roster to be consistent with.
 */
export type OwnerKind = 'civ' | 'minor' | 'other';
export function ownerKind(state: GameState, ownerId: string): OwnerKind {
  if (state.civilizations[ownerId]) return 'civ';
  if (state.minorCivs?.[ownerId]) return 'minor';
  return 'other';
}
