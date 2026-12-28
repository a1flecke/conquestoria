import { requireIndex } from '@/kernel/record-entry';
import type { GameState, Unit } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { classifyOwner } from '@/kernel/owner-kind';
import { getCivilizationLiveness, requireMajorCiv } from '@/domain/civs';
import { resolveCivilizationEra } from './civilization-era.queries';
import { mapDistance } from '@/kernel/hex-utils';

const NEUTRAL_PRESSURE_LOCAL_RADIUS = 7;

function ownerEra(state: GameState, ownerId: string, opposingOwnerId: string): number {
  if (classifyOwner(ownerId) === 'major') {
    return resolveCivilizationEra(state.civilizations[ownerId]?.techState.completed ?? []);
  }
  if (classifyOwner(opposingOwnerId) === 'major') {
    return resolveCivilizationEra(state.civilizations[opposingOwnerId]?.techState.completed ?? []);
  }
  return state.era;
}

export function resolveCombatEra(state: GameState, attacker: Unit, defender: Unit): number {
  return Math.min(
    ownerEra(state, attacker.owner, defender.owner),
    ownerEra(state, defender.owner, attacker.owner),
  );
}

/** A participant can know its own era. Use the public world age to estimate a foreign major's era. */
export function estimateCombatEraForViewer(state: GameState, viewerId: string, opponentId: string): number {
  const ownEra = resolveCivilizationEra(state.civilizations[viewerId]?.techState.completed ?? []);
  return classifyOwner(opponentId) === 'major' ? Math.min(ownEra, state.era) : ownEra;
}

/**
 * Resolves a neutral actor's safe pressure tier without allowing a distant
 * civilization's research to upgrade a local threat. A known intended target
 * always wins; otherwise nearby major-civilization eras use the lower median
 * so even-sized groups cannot round a neutral upward.
 */
export function resolveNeutralPressureEra(
  state: GameState,
  position: HexCoord,
  intendedTargetId?: string | null,
): number | null {
  const target = intendedTargetId ? state.civilizations[intendedTargetId] : undefined;
  if (target && getCivilizationLiveness(state, intendedTargetId!).living) {
    return resolveCivilizationEra(target.techState.completed);
  }

  const nearbyOwnerIds = new Set(
    Object.values(state.cities)
      .filter(city => classifyOwner(city.owner) === 'major')
      .filter(city => getCivilizationLiveness(state, city.owner).living)
      .filter(city => mapDistance(state.map, position, city.position) <= NEUTRAL_PRESSURE_LOCAL_RADIUS)
      .map(city => city.owner),
  );
  const candidates = [...nearbyOwnerIds]
    .map(civId => ({ civId, era: resolveCivilizationEra(requireMajorCiv(state.civilizations, civId, 'resolveNeutralPressureEra').techState.completed) }))
    .sort((left, right) => left.era - right.era || left.civId.localeCompare(right.civId));
  if (candidates.length === 0) return null;
  return requireIndex(candidates, Math.floor((candidates.length - 1) / 2)).era;
}
