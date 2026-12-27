import type { GameState } from '@/core/types';
import { isAlwaysHostilePair } from '@/kernel/owner-kind';

export function isMinorCivAtWar(
  state: Readonly<Pick<GameState, 'civilizations' | 'minorCivs'>>,
  majorCivId: string,
  minorCivId: string,
): boolean {
  const majorCiv = state.civilizations[majorCivId];
  const minorCiv = state.minorCivs[minorCivId];
  if (majorCiv?.isEliminated || minorCiv?.isDestroyed) return false;
  return Boolean(
    majorCiv?.diplomacy.atWarWith.includes(minorCivId)
    || minorCiv?.diplomacy.atWarWith.includes(majorCivId),
  );
}

export function isMinorCivHostileToOwner(
  state: Readonly<Pick<GameState, 'civilizations' | 'minorCivs'>>,
  minorCivId: string,
  ownerId: string,
): boolean {
  if (minorCivId === ownerId) return false;
  const minor = state.minorCivs[minorCivId];
  if (minor?.isDestroyed || state.civilizations[ownerId]?.isEliminated || state.minorCivs[ownerId]?.isDestroyed) return false;
  if (isAlwaysHostilePair(minorCivId, ownerId)) return true;
  if (state.civilizations[ownerId] && isMinorCivAtWar(state, ownerId, minorCivId)) {
    return true;
  }

  if (!minor) return false;
  const ownerCiv = state.civilizations[ownerId];
  return Object.entries(minor.chainStatusByCiv).some(([allyId, status]) => {
    if (status.status !== 'allied') return false;
    const ally = state.civilizations[allyId];
    if (!ally || ally.isEliminated) return false;
    return ally.diplomacy.atWarWith.includes(ownerId)
      || Boolean(ownerCiv?.diplomacy.atWarWith.includes(allyId));
  });
}
