import { getMajorCiv, getOwnedCities, requireMajorCiv, withUnit } from '@/domain/civs';
import type { HexCoord } from '@/kernel/hex';
import { engineMovementCommandPort } from '@/engine/commands';
import { advanceJourney } from '@/systems/unit-journey';
import { planHomeGuardStations, planScoutWatch } from './ai-home-guard';
import { isStruckBy, knownWarStrikers } from './ai-founding-safety';
import { entryOf } from '@/kernel/record-entry';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { findPath } from '@/systems/unit-pathfinding';
import { getDeniedTerritoryOwners } from '@/systems/territorial-access';
import { buildKnownPathMap, findLandFrontier, lastStepInSight, visibleForeignUnitKeys } from './ai-path-knowledge';
import { getVisibility, type KnownMap } from '@/domain/visibility';
import { hexKey } from '@/kernel/hex-utils';
import { knownStructureBlockedHexKeys } from './ai-operational-routing';
import { getRestAvailability } from '@/systems/unit-healing';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { mapDistance } from '@/kernel/hex-utils';

type GameState = Parameters<typeof advanceJourney>[0];
type EventBus = Parameters<typeof advanceJourney>[5];

/**
 * The AI's own units sent somewhere with the `journey` standing order, the order the player's move-to command uses.
 * The standing-orders round phase walks them on later rounds; on arrival the unit is idle again. This module is the
 * only AI writer of that order (pinned by `ai-standing-journeys.test.ts`).
 */
function withJourney(state: GameState, unitId: string, destination: HexCoord): GameState {
  const unit = entryOf(state.units, unitId);
  if (!unit) return state;
  return withUnit(state, { ...unit, automation: { mode: 'journey', destination: { ...destination } } });
}

/**
 * #1934: the believed land route of `unitId` to `destination` over this civ's known map, around the territory it may
 * not enter and the cities and camps it knows it may not walk through. Fog-safe. Null when the civ knows no way.
 */
export function knownRoute(state: GameState, civId: string, unitId: string, destination: HexCoord, knownMap: KnownMap): HexCoord[] | null {
  const unit = entryOf(state.units, unitId);
  if (!unit) return null;
  return findPath(unit.position, destination, knownMap, 'land', {
    unit,
    completedTechs: getMajorCiv(state.civilizations, civId)?.techState.completed ?? [],
    deniedOwnerIds: getDeniedTerritoryOwners({ ...state, map: knownMap }, unit),
    blockedHexKeys: knownStructureBlockedHexKeys(state, unit),
  });
}

/**
 * #1934: a unit walks only the part of its believed route its civ can see (`lastStepInSight`). lh-standard-small: a home
 * guard and a settler were each sent across land remembered from fog that a camp or city had closed since; the journey
 * was refused before the unit moved, so it never saw why, and was ordered again every round.
 */
function legInSight(state: GameState, civId: string, route: HexCoord[] | null, heldHexKeys: ReadonlySet<string>): HexCoord | null {
  const visibility = getMajorCiv(state.civilizations, civId)?.visibility;
  return visibility
    ? lastStepInSight(route, coord => getVisibility(visibility, coord) === 'visible', coord => !heldHexKeys.has(hexKey(coord)))
    : null;
}

/** #1693: an idle settler walks toward the side site the planner named (`planSideSettlementOrder`). */
export function startSideSettlerJourney(
  state: GameState,
  civId: string,
  order: { unitId: string; destination: HexCoord } | null,
): GameState {
  if (!order) return state;
  const route = knownRoute(state, civId, order.unitId, order.destination, buildKnownPathMap(state, civId));
  const leg = legInSight(state, civId, route, visibleForeignUnitKeys(state, civId));
  return leg ? withJourney(state, order.unitId, leg) : state;
}

/**
 * #2577: when an idle settler has no expand plan and no known legal site on its landmass (e.g. after landing on a
 * crowded coast), send it along a visible leg toward the nearest safe unexplored land frontier on that landmass.
 */
export function startStrandedSettlerExploration(
  state: GameState,
  civId: string,
  unitId: string,
  isUnsafe: (coord: HexCoord) => boolean,
): { state: GameState; started: boolean } {
  const unit = entryOf(state.units, unitId);
  const visibility = getMajorCiv(state.civilizations, civId)?.visibility;
  if (!unit || !visibility || unit.transportId || unit.automation) return { state, started: false };
  const knownMap = buildKnownPathMap(state, civId);
  const heldHexKeys = visibleForeignUnitKeys(state, civId);
  const blocked = new Set([...knownStructureBlockedHexKeys(state, unit), ...heldHexKeys]);
  const frontier = findLandFrontier(
    knownMap,
    [unit.position],
    coord => getVisibility(visibility, coord) === 'unexplored',
    key => blocked.has(key),
  );
  if (!frontier || hexKey(frontier) === hexKey(unit.position) || isUnsafe(frontier)) {
    return { state, started: false };
  }
  const route = knownRoute(state, civId, unitId, frontier, knownMap);
  const leg = legInSight(state, civId, route, heldHexKeys);
  if (!leg || hexKey(leg) === hexKey(unit.position) || isUnsafe(leg)) return { state, started: false };
  return { state: withJourney(state, unitId, leg), started: true };
}

/**
 * #1934: a guard is sent only where it has a way: over this civ's known map, around the territory it may not enter and
 * the cities and camps it knows it may not walk through. Fog-safe; the known map is built once, if needed.
 */
function createKnownRoutes(state: GameState, civId: string): (unitId: string, destination: HexCoord) => HexCoord[] | null {
  let knownMap: KnownMap | undefined;
  const routes = new Map<string, HexCoord[] | null>();
  return (unitId, destination) => {
    const key = `${unitId}>${hexKey(destination)}`;
    if (!routes.has(key)) routes.set(key, knownRoute(state, civId, unitId, destination, knownMap ??= buildKnownPathMap(state, civId)));
    return routes.get(key) ?? null;
  };
}

function isAtMajorWar(state: GameState, civId: string): boolean {
  return majorCivWarOpponentIds(getMajorCiv(state.civilizations, civId)?.diplomacy.atWarWith ?? []).length > 0;
}

/**
 * #1704 (A2): before anything explores, station the home guard. A city with no unit in it gets the nearest free land
 * combat unit (an exploring unit is recalled); a unit standing guard does not explore. Returns every unit that stands
 * or walks guard. `orderedUnitIds` are the soldiers the army has already ordered this round (`planHomeGuardStations`).
 */
export function stationHomeGuards(
  state: GameState,
  civId: string,
  claimedUnitIds: ReadonlySet<string>,
  orderedUnitIds: ReadonlySet<string> = new Set(),
): { state: GameState; guardUnitIds: Set<string> } {
  const routeTo = createKnownRoutes(state, civId);
  const heldHexKeys = visibleForeignUnitKeys(state, civId);
  const warStrikers = knownWarStrikers(state, civId);
  const atWar = isAtMajorWar(state, civId);
  const homeGuard = planHomeGuardStations(state, civId, claimedUnitIds,
    (unitId, destination) => routeTo(unitId, destination) !== null, position => heldHexKeys.has(hexKey(position)),
    // #1934: at war with a major civ every city holds its guard; otherwise only one an enemy can strike (#2133).
    position => atWar || isStruckBy(state, warStrikers, position), orderedUnitIds);
  let next = state;
  for (const order of homeGuard.orders) {
    const city = entryOf(next.cities, order.cityId);
    if (!entryOf(next.units, order.unitId) || !city) continue;
    next = withJourney(next, order.unitId, legInSight(state, civId, routeTo(order.unitId, city.position), heldHexKeys) ?? city.position);
  }
  return {
    state: next,
    guardUnitIds: new Set([...homeGuard.stationedUnitIds, ...homeGuard.orders.map(order => order.unitId)]),
  };
}

/** Sends `unitId` to `destination` now, with the movement it has left, as a player's move-to order does (#1934). */
function setOff(state: GameState, civId: string, unitId: string, destination: HexCoord, bus: EventBus): GameState {
  const next = withJourney(state, unitId, destination);
  const unit = entryOf(next.units, unitId);
  if (!unit || unit.movementPointsLeft <= 0 || unit.hasActed) return next;
  return advanceJourney(
    next,
    unitId,
    destination,
    civId,
    requireMajorCiv(next.civilizations, civId, 'setOff').techState.completed,
    bus,
    engineMovementCommandPort,
  );
}

/**
 * #2570: at war with another civilization, sends a scout into each city no soldier stands in (`planScoutWatch`), and keeps
 * the one that is there from exploring on. Returns the scouts on watch.
 */
export function postScouts(
  state: GameState,
  civId: string,
  claimedUnitIds: ReadonlySet<string>,
  bus: EventBus,
): { state: GameState; watchingUnitIds: Set<string> } {
  const watchingUnitIds = new Set<string>();
  if (!isAtMajorWar(state, civId)) return { state, watchingUnitIds };
  const routeTo = createKnownRoutes(state, civId);
  const heldHexKeys = visibleForeignUnitKeys(state, civId);
  let next = state;
  for (const { unitId, cityId } of planScoutWatch(state, civId, claimedUnitIds,
    (id, destination) => routeTo(id, destination) !== null, position => heldHexKeys.has(hexKey(position)))) {
    const city = entryOf(next.cities, cityId);
    const scout = entryOf(next.units, unitId);
    if (!city || !scout) continue;
    watchingUnitIds.add(unitId);
    next = hexKey(scout.position) === hexKey(city.position)
      ? withUnit(next, { ...scout, automation: undefined })
      : setOff(next, civId, unitId, legInSight(state, civId, routeTo(unitId, city.position), heldHexKeys) ?? city.position, bus);
  }
  return { state: next, watchingUnitIds };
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
    next = setOff(next, civId, unitId, destination, bus);
    journeyingUnitIds.add(unitId);
  }
  return { state: next, journeyingUnitIds };
}

/** The leg in sight of the way to the civ's nearest city `unitId` knows a way to; null when there is none. */
function legHome(state: GameState, civId: string, unitId: string, knownMap: () => KnownMap): HexCoord | null {
  const unit = entryOf(state.units, unitId);
  if (!unit) return null;
  const nearestFirst = getOwnedCities(state, civId)
    .map(city => ({ city, distance: mapDistance(state.map, unit.position, city.position) }))
    // straight-line: pre-sort; the loop keeps the first city with a known route
    .sort((left, right) => left.distance - right.distance || left.city.id.localeCompare(right.city.id));
  for (const { city } of nearestFirst) {
    const route = knownRoute(state, civId, unitId, city.position, knownMap());
    if (route) return legInSight(state, civId, route, visibleForeignUnitKeys(state, civId));
  }
  return null;
}

/**
 * #1934: sends home a land unit that has no fight worth taking and no safe tile to explore; it stays where it is when it
 * knows no way. #2308: in a war dozens are asked one after another, so the known map is built again only once the ground
 * or what the civ sees of it has changed.
 */
export function createJourneysHome(civId: string): (state: GameState, unitId: string) => GameState {
  let last: { map: GameState['map']; visibility: unknown; known: KnownMap } | undefined;
  const knownMapOf = (state: GameState): KnownMap => {
    const { map } = state;
    const visibility = getMajorCiv(state.civilizations, civId)?.visibility;
    if (last?.map !== map || last.visibility !== visibility) last = { map, visibility, known: buildKnownPathMap(state, civId) };
    return last.known;
  };
  return (state, unitId) => {
    const leg = legHome(state, civId, unitId, () => knownMapOf(state));
    return leg ? withJourney(state, unitId, leg) : state;
  };
}

/**
 * #1934: a recovering unit (below the retreat line, so no plan takes it) that cannot heal where it stands walks home.
 * Healing needs full supply (`getRestAvailability`), and only the tactical planner withdrew a unit, for the units a plan
 * holds. lh-hotseat-medium: a warrior at 37 health in severe supply stood beside the city ai-2 was besieging, healing
 * nothing and moving never, on the only approach, for 150 rounds. The land twin of `chooseIdleDepletedShipReturn`.
 * Its own nearest city with a known way, the leg in sight; a journey under way is kept. Returns the units sent.
 */
export function startRecoveryJourneys(
  state: GameState,
  civId: string,
  recoveryUnitIds: ReadonlySet<string>,
): { state: GameState; journeyingUnitIds: Set<string> } {
  let knownMap: KnownMap | undefined;
  let next = state;
  const journeyingUnitIds = new Set<string>();
  for (const unitId of [...recoveryUnitIds].sort()) {
    const unit = entryOf(state.units, unitId);
    if (!unit || unit.owner !== civId || unit.hasActed || unit.transportId || unit.airBase
      || unit.automation?.mode === 'journey' || getRestAvailability(unit.landSupply).canRest
      || (UNIT_DEFINITIONS[unit.type].domain ?? 'land') !== 'land' || UNIT_DEFINITIONS[unit.type].strength <= 0) continue;
    const leg = legHome(state, civId, unitId, () => knownMap ??= buildKnownPathMap(state, civId));
    if (!leg) continue;
    next = withJourney(next, unitId, leg);
    journeyingUnitIds.add(unitId);
  }
  return { state: next, journeyingUnitIds };
}
