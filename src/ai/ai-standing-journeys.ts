import type { HexCoord } from '@/core/types/hex';
import { advanceJourney } from '@/systems/unit-journey';
import { planHomeGuardStations } from './ai-home-guard';
import { entryOf } from '@/systems/record-entry';
import { findPath } from '@/systems/unit-pathfinding';
import { getDeniedTerritoryOwners } from '@/systems/territorial-access';
import { buildKnownPathMap } from './ai-path-knowledge';
import { knownStructureBlockedHexKeys } from './ai-operational-routing';

type GameState = Parameters<typeof advanceJourney>[0];
type EventBus = Parameters<typeof advanceJourney>[5];

/**
 * The AI's own units sent somewhere with the `journey` standing order, the order the player's move-to command uses.
 * The standing-orders round phase walks them on later rounds; on arrival the unit is idle again.
 */
function withJourney(state: GameState, unitId: string, destination: HexCoord): GameState {
  const unit = entryOf(state.units, unitId);
  if (!unit) return state;
  return {
    ...state,
    units: { ...state.units, [unitId]: { ...unit, automation: { mode: 'journey', destination: { ...destination } } } },
  };
}

/**
 * #1704 (A2): before anything explores, station the home guard. A city with no unit in it gets the nearest free land
 * combat unit (an exploring unit is recalled); a unit standing guard does not explore. Returns every unit that stands
 * or walks guard.
 */
export function stationHomeGuards(
  state: GameState,
  civId: string,
  claimedUnitIds: ReadonlySet<string>,
): { state: GameState; guardUnitIds: Set<string> } {
  // #1934: a guard is sent only where it has a way: over this civ's known map, around the territory it may not enter
  // and the cities and camps it knows it may not walk through. Fog-safe; the known map is built once, if needed.
  let knownMap: ReturnType<typeof buildKnownPathMap> | undefined;
  const completedTechs = entryOf(state.civilizations, civId)?.techState.completed ?? [];
  const canReach = (unitId: string, destination: HexCoord): boolean => {
    const unit = entryOf(state.units, unitId);
    if (!unit) return false;
    knownMap ??= buildKnownPathMap(state, civId);
    return findPath(unit.position, destination, knownMap, 'land', {
      unit,
      completedTechs,
      deniedOwnerIds: getDeniedTerritoryOwners({ ...state, map: knownMap }, unit),
      blockedHexKeys: knownStructureBlockedHexKeys(state, unit),
    }) !== null;
  };
  const homeGuard = planHomeGuardStations(state, civId, claimedUnitIds, canReach);
  let next = state;
  for (const order of homeGuard.orders) {
    const city = entryOf(next.cities, order.cityId);
    if (!entryOf(next.units, order.unitId) || !city) continue;
    next = withJourney(next, order.unitId, city.position);
  }
  return {
    state: next,
    guardUnitIds: new Set([...homeGuard.stationedUnitIds, ...homeGuard.orders.map(order => order.unitId)]),
  };
}

/**
 * #1866: a scout whose nearest unexplored land is beyond auto-explore's search walks there. #1934: it sets off now
 * with the movement it has left, as a player's move-to order does, not a round later. Returns the scouts sent.
 */
export function startPathfinderJourneys(
  state: GameState,
  civId: string,
  journeys: ReadonlyArray<{ unitId: string; destination: HexCoord }>,
  claimedUnitIds: ReadonlySet<string>,
  bus: EventBus,
): { state: GameState; journeyingUnitIds: Set<string> } {
  let next = state;
  const journeyingUnitIds = new Set<string>();
  for (const { unitId, destination } of journeys) {
    const scout = entryOf(next.units, unitId);
    if (!scout || scout.owner !== civId || claimedUnitIds.has(unitId)) continue;
    next = withJourney(next, unitId, destination);
    if (scout.movementPointsLeft > 0 && !scout.hasActed) {
      next = advanceJourney(next, unitId, destination, civId, next.civilizations[civId]!.techState.completed, bus);
    }
    journeyingUnitIds.add(unitId);
  }
  return { state: next, journeyingUnitIds };
}
