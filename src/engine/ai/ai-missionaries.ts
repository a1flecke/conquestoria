import type { HexCoord } from '@/kernel/hex';
import { cityFollowsOwnFaith } from '@/systems/city-availability';
import { hasDiscoveredMinorCiv } from '@/domain/visibility';
import { mapDistance } from '@/kernel/hex-utils';
import { areTaggedLandmassesConnected } from '@/domain/world';
import { canPreachTarget, getPreachReadiness, isPreachTargetEligible } from '@/systems/religion-system';
import { takeFeasible } from './ai-feasible-shortlist';
import { createOperationalRouting, getOperationalRoute } from './ai-operational-routing';

type GameState = Parameters<typeof getOperationalRoute>[0];
type City = GameState['cities'][string];

/** Path searches one missionary may spend looking for a city it can walk to. */
const MAX_ROUTE_CHECKS = 4;

/**
 * The cities `civId`'s missionaries could still convert that a walker at `from` may reach, best first: its own cities
 * not yet of its faith, then friendly city-states, the nearest first in each group. A city on another landmass is left
 * out, since a missionary never boards a ship; an untagged tile counts as reachable. "Friendly" is not in `atWarWith`.
 * #592 MR5: a city-state is foreign-owned, so `cityFollowsOwnFaith` can never match it; its faith is compared with the
 * civ's own religion, and one that already follows it has no progress left to make.
 */
export function missionaryTargets(state: GameState, civId: string, from: HexCoord): City[] {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return [];
  const ownReligionId = Object.values(state.religions ?? {}).find(religion => religion.ownerCivId === civId)?.id;
  const open = (city: City | undefined): city is City => city !== undefined
    && isPreachTargetEligible(state, civId, city.id)
    && areTaggedLandmassesConnected(state.map, from, city.position) !== false;
  const nearestFirst = (cities: City[]) => cities
    .map(city => ({ city, distance: mapDistance(state.map, from, city.position) }))
    // straight-line: ranks for takeFeasible over routes in chooseMissionaryStep
    .sort((left, right) => left.distance - right.distance || left.city.id.localeCompare(right.city.id))
    .map(entry => entry.city);
  const own = civ.cities.map(id => state.cities[id]).filter(open).filter(city => !cityFollowsOwnFaith(state, city));
  const minors = Object.values(state.minorCivs)
    .filter(minor => !minor.isDestroyed
      && hasDiscoveredMinorCiv(state, civId, minor.id)
      && !civ.diplomacy.atWarWith.includes(minor.id)
      && !minor.diplomacy.atWarWith.includes(civId)
      && !(ownReligionId && state.cityFaith?.[minor.cityId]?.religionId === ownReligionId))
    .map(minor => state.cities[minor.cityId])
    .filter(open);
  return [...nearestFirst(own), ...nearestFirst(minors)];
}

export type MissionaryStep = { kind: 'preach'; cityId: string } | { kind: 'walk'; to: HexCoord };

/**
 * #1934: what a ready missionary does now: preach a city beside it, else walk toward the first target it has a route to.
 * It used to take the eligible city with the lowest id and stop there. Where that city could not be reached it stood
 * idle for good (157 of 172 missionaries sampled for three lh-late-era-medium civs, each with another city it could
 * walk to); where it could, it crossed the map past nearer ones.
 */
export function chooseMissionaryStep(state: GameState, civId: string, unitId: string): MissionaryStep | null {
  const readiness = getPreachReadiness(state, unitId);
  if (!readiness.ok || readiness.unit.owner !== civId) return null;
  const { unit } = readiness;
  const targets = missionaryTargets(state, civId, unit.position);
  const beside = targets.find(city => canPreachTarget(state, unitId, city.id));
  if (beside) return { kind: 'preach', cityId: beside.id };
  if (unit.movementPointsLeft <= 0) return null;
  const routing = createOperationalRouting();
  let step: HexCoord | undefined;
  takeFeasible(targets, {
    want: 1,
    maxChecks: MAX_ROUTE_CHECKS,
    isFeasible: city => {
      step = getOperationalRoute(state, unit, city.position, routing)?.[1];
      return step !== undefined;
    },
  });
  return step ? { kind: 'walk', to: step } : null;
}
