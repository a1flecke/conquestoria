import type { AutonomyCivState } from '@/core/autonomy-state';
import type { GameState } from '@/core/types';
import type { ActiveGrandContest, GrandContestState } from '@/core/types/grand-contests';
import { draftOf, type Draft } from '@/core/types/immutability';
import { fixtureValue } from './fixture-value';

/**
 * Fixture edits of readonly state (#1976). Each helper copies one slice, installs the copy in `state` and returns it as
 * a `Draft`, so a test finishes a value it owns and never writes to one that something else still holds. Take it again
 * after passing the state to a system or to another of these helpers: each call installs a new copy.
 */

/** `civId`'s autonomy network, owned by the caller. */
export function ownedAutonomy(state: GameState, civId: string): Draft<AutonomyCivState> {
  const owned = draftOf(fixtureValue(state.autonomyByCiv?.[civId]));
  state.autonomyByCiv = { ...state.autonomyByCiv, [civId]: owned };
  return owned;
}

/** The Grand Contest state, owned by the caller. */
export function ownedGrandContests(state: GameState): Draft<GrandContestState> {
  const owned = draftOf(fixtureValue(state.grandContests));
  state.grandContests = owned;
  return owned;
}

/** The one open Grand Contest, owned by the caller. */
export function ownedContest(state: GameState): Draft<ActiveGrandContest> {
  return fixtureValue(Object.values(ownedGrandContests(state).active)[0]);
}
