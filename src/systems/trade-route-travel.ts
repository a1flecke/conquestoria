import { requireIndex } from '@/systems/record-entry';
// src/systems/trade-route-travel.ts
// #1502 MR05: how long a trader's leg takes, from the *same* movement model the executor spends.
//
// This is a leaf: it owns travel timing (the allowance, the per-step cost walk, and the rounds a
// path needs) and imports nothing from the route economy or the runner, so both can depend on it
// without a cycle. The quote's ETA and the runner's actual walk call the same two functions, which
// is what stops "roads, terrain costs, and unit speed match ETA" from being a promise.
import type { GameState, HexCoord, Unit } from '@/core/types';
import { UNIT_DEFINITIONS } from './unit-definitions';
import { isTradeUnitType } from './trade-role-targeting';
import { findPathToCity } from './unit-pathfinding';
import { getMovementStepCost, isPassableForParams, movementStepCostParamsForType } from './unit-movement-cost';
import { getBlockingMapEntityAt } from './unit-movement-legality';
import { resetUnitTurn } from './unit-lifecycle';
import { hexKey, mapDistance } from '@/kernel/hex-utils';

/** Whether this route runner uses naval service points and travel. */
export function isNavalRouteRunner(unit: Unit): boolean {
  return UNIT_DEFINITIONS[unit.type].domain === 'naval';
}

/** Uncommitted trade units owned by `owner`, sorted deterministically by unit id. */
export function getUncommittedTradeUnits(state: GameState, owner: string): Unit[] {
  if (state.civilizations[owner]?.isEliminated) return [];
  return Object.values(state.units)
    .filter(unit =>
      unit.owner === owner
      && Number.isFinite(unit.health)
      && unit.health > 0
      && !unit.transportId
      && !unit.airBase
      && !unit.committedToRouteId
      && isTradeUnitType(unit.type),
    )
    .sort((left, right) => left.id.localeCompare(right.id));
}

/** Display name for a trade unit from canonical unit definitions. */
export function getTraderUnitDisplayName(unit: Unit): string {
  return UNIT_DEFINITIONS[unit.type].name;
}

/**
 * The one movement allowance a trader gets per round: exactly what the canonical per-owner-turn
 * reset grants (definition movement + bonuses − supply/endurance penalties). Assignment,
 * positioning and automatic travel must never each grant a separate allowance, so this is the
 * single number the ETA is computed from.
 */
function getRouteRunnerAllowance(unit: Unit): number {
  return Math.max(1, resetUnitTurn(unit).movementPointsLeft);
}

/**
 * Rounds a sequence of step costs needs, given `allowance` movement per round. Mirrors the
 * canonical executor for a mover that walks one adjacent step at a time (the trade runner): every
 * step the allowance covers is taken, and with any movement left one more adjacent step is
 * completed — the movement rule's forced march, which the executor allows for a single-step move.
 */
function countPathRounds(stepCosts: readonly number[], allowance: number): number {
  if (stepCosts.length === 0) return 0;
  const budget = Number.isFinite(allowance) ? Math.max(1, allowance) : 1;
  let rounds = 0;
  let index = 0;
  while (index < stepCosts.length) {
    rounds += 1;
    let remaining = budget;
    while (index < stepCosts.length) {
      const rawCost = requireIndex(stepCosts, index);
      const cost = Number.isFinite(rawCost) ? Math.max(0, rawCost) : budget;
      if (cost <= remaining) {
        remaining -= cost;
        index += 1;
        continue;
      }
      if (remaining >= 1) {
        remaining = 0;
        index += 1;
        continue;
      }
      break;
    }
  }
  return rounds;
}

/** Canonical per-step costs for a path, from the one movement cost model. */
function getRouteStepCosts(state: GameState, unit: Unit, path: readonly HexCoord[]): number[] {
  const civ = state.civilizations[unit.owner];
  const movementContext = {
    completedTechs: civ?.techState.completed ?? [],
    freightPassageVisibility: civ?.visibility,
  };
  const costs: number[] = [];
  for (let i = 1; i < path.length; i++) {
    costs.push(getMovementStepCost(unit, state.map, requireIndex(path, i - 1), requireIndex(path, i), movementContext));
  }
  return costs;
}

/**
 * #1502 MR05b: how many extra rounds a leg may spend re-routing around an obstruction before the
 * trader waits instead. A detour may delay a delivery; it may never mint extra rewards (the leg's
 * payable-round budget bounds the money independently) and it may not run forever.
 */
export const MAX_ROUTE_DETOUR_ROUNDS = 3;

/**
 * Map tiles held by a unit that is not the trader's — the tiles a detour must route around. Loaded
 * cargo is not an occupying map entity, so it is excluded exactly as the movement rules exclude it.
 */
export function getForeignOccupiedHexKeys(state: GameState, unit: Unit): Set<string> {
  const keys = new Set<string>();
  for (const candidate of Object.values(state.units)) {
    if (candidate.id === unit.id || candidate.owner === unit.owner) continue;
    if ((typeof candidate.health === 'number' && (!Number.isFinite(candidate.health) || candidate.health <= 0)) || candidate.transportId || candidate.airBase) continue;
    if (state.civilizations[candidate.owner]?.isEliminated) continue;
    keys.add(hexKey(candidate.position));
  }
  return keys;
}

/**
 * The path this trader would walk from `from` to `targetCityId`, in its own domain and with its own
 * techs — the same canonical pathfinder the executor validates against. `avoid` lets a detour skip
 * tiles a foreign unit holds; without it the path is the committed one.
 */
export function getRoutePathBetween(
  state: GameState,
  unit: Pick<Unit, 'type' | 'owner'>,
  from: HexCoord,
  targetCityId: string,
  avoid?: { blockedHexKeys?: ReadonlySet<string> },
): HexCoord[] | null {
  const target = state.cities[targetCityId];
  if (!target) return null;
  const domain = UNIT_DEFINITIONS[unit.type].domain ?? 'land';
  const civ = state.civilizations[unit.owner];
  return findPathToCity(from, target.position, state.map, domain, {
    unit,
    completedTechs: civ?.techState.completed ?? [],
    freightPassageVisibility: civ?.visibility,
    blockedHexKeys: avoid?.blockedHexKeys,
  });
}

/** The path the trader would walk from where it stands to `targetCityId`. */
export function getRouteLegPath(
  state: GameState,
  unit: Unit,
  targetCityId: string,
  avoid?: { blockedHexKeys?: ReadonlySet<string> },
): HexCoord[] | null {
  return getRoutePathBetween(state, unit, unit.position, targetCityId, avoid);
}

/**
 * Where a trader serves a route endpoint. It stands on the city's own tile when it may: its own or
 * an ally's land city. It may not stand on a foreign city (the movement rules block that tile, and
 * a foreign unit left there would lock the owner out of its own city), and a ship never sails onto
 * a city tile at all, so it serves such a city from an adjacent water tile. Before this, a route to a
 * non-allied foreign city and every sea route stopped one tile short, every round, and never
 * delivered. The runner, the executor and the travel quote all ask this one rule.
 */
export function canServeFromCityTile(state: GameState, trader: Unit, cityPosition: HexCoord): boolean {
  if (getBlockingMapEntityAt(state, trader, cityPosition)) return false;
  const terrain = state.map.tiles[hexKey(cityPosition)]?.terrain;
  return terrain !== undefined && isPassableForParams(movementStepCostParamsForType(trader.type), terrain);
}

/** Is the trader at a tile from which it serves `cityId` (see `canServeFromCityTile`)? */
export function isAtRouteServicePoint(state: GameState, trader: Unit, cityId: string): boolean {
  if ((typeof trader.health === 'number' && (!Number.isFinite(trader.health) || trader.health <= 0)) || trader.transportId || trader.airBase) return false;
  const city = state.cities[cityId];
  if (!city) return false;
  if (hexKey(trader.position) === hexKey(city.position)) return true;
  const params = movementStepCostParamsForType(trader.type);
  if (params.domain === 'naval' && !isPassableForParams(params, state.map.tiles[hexKey(trader.position)]?.terrain ?? '')) {
    return false;
  }
  return !canServeFromCityTile(state, trader, city.position)
    && mapDistance(state.map, trader.position, city.position) === 1;
}

/** Travel ends on the service tile, before the synthetic final step onto an unenterable city. */
function getRouteWalkPath(
  state: GameState,
  unit: Unit,
  from: HexCoord,
  targetCityId: string,
  avoid?: { blockedHexKeys?: ReadonlySet<string> },
): HexCoord[] | null {
  const path = getRoutePathBetween(state, unit, from, targetCityId, avoid);
  if (!path || path.length === 0) return null;
  // A trader serving from beside the city never walks the last step onto it.
  const target = requireIndex(state.cities, targetCityId);
  return path.length > 1 && !canServeFromCityTile(state, unit, target.position) ? path.slice(0, -1) : path;
}

/** Quote the two legs from the service points the runner will actually use. */
export function getNavalRouteTripRounds(
  state: GameState,
  unit: Unit,
  originCityId: string,
  destinationCityId: string,
): { outbound: number; inbound: number } | null {
  const origin = isAtRouteServicePoint(state, unit, originCityId)
    ? unit.position
    : getRouteWalkPath(state, unit, unit.position, originCityId)?.at(-1);
  if (!origin) return null;
  const outbound = getRouteWalkPath(state, unit, origin, destinationCityId);
  if (!outbound) return null;
  const inbound = getRouteWalkPath(state, unit, outbound.at(-1)!, originCityId);
  if (!inbound) return null;
  const allowance = getRouteRunnerAllowance(unit);
  return {
    outbound: Math.max(1, countPathRounds(getRouteStepCosts(state, unit, outbound), allowance)),
    inbound: Math.max(1, countPathRounds(getRouteStepCosts(state, unit, inbound), allowance)),
  };
}

/** Rounds this trader needs to walk from `from` to `targetCityId`, or null when no path exists. */
export function getRouteRoundsBetween(
  state: GameState,
  unit: Unit,
  from: HexCoord,
  targetCityId: string,
  avoid?: { blockedHexKeys?: ReadonlySet<string> },
): number | null {
  const path = getRouteWalkPath(state, unit, from, targetCityId, avoid);
  return path ? countPathRounds(getRouteStepCosts(state, unit, path), getRouteRunnerAllowance(unit)) : null;
}

/** Rounds this trader still needs to reach `targetCityId`, or null when no path exists. */
export function getRouteLegRounds(
  state: GameState,
  unit: Unit,
  targetCityId: string,
  avoid?: { blockedHexKeys?: ReadonlySet<string> },
): number | null {
  if (isAtRouteServicePoint(state, unit, targetCityId)) return 0;
  return getRouteRoundsBetween(state, unit, unit.position, targetCityId, avoid);
}
