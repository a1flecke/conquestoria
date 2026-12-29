import type { City, EspionageCivState, GameState, Unit } from '@/core/types';
import { mapDistance } from '@/kernel/hex-utils';
import { isSpyUnitType } from '@/domain/roster';
import { requireMajorCiv } from '@/domain/civs';

/**
 * The city a spy unit on the map can infiltrate from where it stands: a city of another major
 * civilization on an adjacent tile. A spy never enters a foreign city (`getBlockingMapEntitiesByHex`
 * blocks every city its owner does not hold), so infiltration is an adjacent action. City-states
 * have no espionage of their own and are not targets.
 *
 * The one answer for the selected-unit panel's Infiltrate button, the player's command and the AI.
 * Cities stand at least four tiles apart, so at most one city is ever adjacent; the id order only
 * makes the answer deterministic if that ever changed.
 */
/**
 * Whether a civilization already has a spy working inside `cityId` (stationed, on a mission, or cooling
 * down after one). A second infiltration is refused, so the AI neither walks a spy to such a city nor
 * leaves one idling beside it (#1723).
 */
export function hasSpyInsideCity(
  civEsp: Pick<EspionageCivState, 'spies'>,
  cityId: string,
): boolean {
  return Object.values(civEsp.spies).some(
    spy => spy.infiltrationCityId === cityId
      && (spy.status === 'stationed' || spy.status === 'on_mission' || spy.status === 'cooldown'),
  );
}

export function getInfiltrationTargetCity(
  state: GameState,
  spy: Pick<Unit, 'owner' | 'type' | 'position'>,
): City | null {
  if (!isSpyUnitType(spy.type)) return null;
  if (state.civilizations[spy.owner]?.isEliminated) return null;
  const candidates = Object.values(state.cities)
    .filter(city => city.owner !== spy.owner
      && state.civilizations[city.owner] !== undefined
      && !requireMajorCiv(state.civilizations, city.owner, 'getInfiltrationTargetCity').isEliminated
      && mapDistance(state.map, city.position, spy.position) === 1)
    .sort((left, right) => left.id.localeCompare(right.id));
  return candidates[0] ?? null;
}
