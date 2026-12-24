import { landmassOf, nearestOnLandmass } from './ai-nearest-on-landmass';
import { requireIndex } from '@/systems/record-entry';
import type { HexCoord } from '@/kernel/hex';
import { getVisibility } from '@/systems/fog-of-war';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { EXPANSION_SEARCH_RADIUS } from './ai-expansion-sites';
import type { AIObjectiveCandidate } from './ai-objective-scoring';
import type { KnownMap, MajorCivView } from '@/systems/actor-perception';
import type { buildMajorCivPerception } from './ai-perception';
import { getAIStrategicRoles } from '@/systems/unit-strategic-roles';

type GameState = Parameters<typeof buildMajorCivPerception>[0];
type UnitType = Parameters<typeof getAIStrategicRoles>[0];

/** Worth of clearing a camp beside the civ's own land, before distance and loss penalties. */
export const CAMP_CLEARING_STRATEGIC_VALUE = 50;

/**
 * #1693: a barbarian camp a few tiles from a city kept that city under threat for a whole campaign, because the only
 * camp objective an AI formed was a crisis hunt. This offers the nearest camp the civ has explored within
 * `EXPANSION_SEARCH_RADIUS` (the region it settles and works) of one of its own cities, as a `repel` plan with the same
 * camp target the hunt uses, so tactics and completion are shared. At most one per turn (`assertLegalChoices`).
 *
 * #1922: a camp on the landmass of the city nearest it ranks before a camp across water. Only one camp is offered, so a
 * nearer camp on an island the civ cannot reach hid a camp beside its city that it could clear.
 *
 * The camp must be one the civ has explored, and its garrison is judged only from units the civ perceives there. The
 * plan is offered only when the civ owns, or can train, a land combat unit (#1704 B7): with one to train but none
 * owned, the candidate is ineligible and its missing `frontline` becomes an objective-readiness demand.
 */
export function campClearingCandidate(
  state: Readonly<GameState>,
  actor: Readonly<GameState['civilizations'][string]>,
  perception: MajorCivView,
  trainableTypes: readonly UnitType[],
  knownMap: KnownMap,
): { candidate: AIObjectiveCandidate; anchor: HexCoord } | null {
  if (perception.ownCities.length === 0) return null;
  const canClear = (type: UnitType) => getAIStrategicRoles(type).includes('frontline')
    && (UNIT_DEFINITIONS[type].domain ?? 'land') === 'land';
  const ownedClearers = perception.ownUnits.filter(unit => !unit.transportId && canClear(unit.type));
  const trainableClearers = trainableTypes.filter(canClear);
  if (ownedClearers.length === 0 && trainableClearers.length === 0) return null;
  const cityPositions = perception.ownCities.map(city => city.position);
  const nearest = Object.values(state.barbarianCamps)
    .filter(camp => getVisibility(actor.visibility, camp.position) !== 'unexplored')
    .map(camp => {
      const anchor = nearestOnLandmass(knownMap, cityPositions, camp.position) ?? requireIndex(cityPositions, 0);
      const campDistance = mapDistance(state.map, anchor, camp.position);
      const [campLandmass, anchorLandmass] = [camp.position, anchor].map(coord => landmassOf(knownMap, coord));
      const acrossWater = campLandmass !== undefined && anchorLandmass !== undefined
        && campLandmass !== anchorLandmass ? 1 : 0;
      return { camp, anchor, campDistance, acrossWater };
    })
    .filter(entry => entry.campDistance <= EXPANSION_SEARCH_RADIUS)
    // straight-line: a camp across water ranks last, and the route to the one chosen is checked with the other targets
    .sort((left, right) => left.acrossWater - right.acrossWater
      || left.campDistance - right.campDistance || left.camp.id.localeCompare(right.camp.id)).at(0);
  if (!nearest) return null;
  const { camp, anchor, campDistance } = nearest;
  const garrisonStrength = perception.units
    .filter(unit => unit.position && unit.type && unit.confidence !== 'rumored'
      && hexKey(unit.position) === hexKey(camp.position))
    .reduce((sum, unit) => sum + UNIT_DEFINITIONS[unit.type!].strength, 0);
  const bestStrength = Math.max(1, ...(ownedClearers.length > 0
    ? ownedClearers.map(unit => UNIT_DEFINITIONS[unit.type].strength)
    : trainableClearers.map(type => UNIT_DEFINITIONS[type].strength)));
  const travelTurns = Math.ceil(campDistance / 2);
  return {
    anchor,
    candidate: {
      objective: 'repel',
      target: { kind: 'camp', id: camp.id, lastKnownPosition: { ...camp.position } },
      theaterId: `local:${camp.position.q},${camp.position.r}`,
      travelTurns,
      strategicValue: CAMP_CLEARING_STRATEGIC_VALUE,
      expectedLossRatio: Math.min(2, garrisonStrength / bestStrength),
      supplyDistance: travelTurns,
      explicitDistantReasons: [],
      requiredRoles: { frontline: garrisonStrength > 0 ? 2 : 1 },
    },
  };
}
