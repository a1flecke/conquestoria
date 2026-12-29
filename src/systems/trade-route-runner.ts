import { published } from '@/kernel/event-bus';
import { requireIndex } from '@/kernel/record-entry';
// src/systems/trade-route-runner.ts
// #1502 MR05: what a committed trader does in one round, and what happens when it finishes a leg.
//
// Travel *timing* lives in `trade-route-travel.ts` (shared with the quote, so ETA and execution
// cannot drift). This module owns the round decision (walk, detour, hold, or complete the leg) and
// the leg transitions: arrival at the destination turns the trader around, and arrival home either
// ends a route that is returning — releasing its slot — or refreshes the terms for the next
// departure.
//
// MR05b adds the two recovery paths: a lost endpoint (the destination is razed, or captured by
// somebody other than the agreed partner) sends the trader home to end its route, and a lost origin
// sends it to the nearest *known* home city of its own civilization — physically, never teleported.
// An obstruction on the committed path may be routed around, but only within a bounded extra-delay
// allowance; otherwise the trader waits with a visible reason.
//
// It deliberately does not execute movement: the public entry (`advanceRouteRunners` in
// `unit-movement-system.ts`) runs the canonical `executeUnitMove`, so a route step obeys the same
// occupancy, hostility, territorial and zone-of-control rules as any other move.
import type { GameState, HexCoord, TradeRoute, Unit } from '@/core/types';
import type { TradeGoodDefinition } from '@/domain/resources';
import type { EventBus } from '@/kernel/event-bus';
import type { TradeRouteNonOperatingReason } from './trade-route-economy';
import { getTradeRouteQuote } from './trade-route-economy';
import { removeRouteById } from './trade-route-lifecycle';
import { deliverRouteManifest, loadRouteManifest } from './resource-shipment-system';
import {
  MAX_ROUTE_DETOUR_ROUNDS,
  canServeFromCityTile,
  getForeignOccupiedHexKeys,
  getRouteLegPath,
  getRouteLegRounds,
  isAtRouteServicePoint,
} from './trade-route-travel';
import { hexKey } from '@/kernel/hex-utils';
import { clamp } from '@/kernel/compare';
import { withUnit } from '@/domain/civs';

/** The trader committed to this route, if it still exists. */
export function getRouteRunner(state: GameState, routeId: string): Unit | null {
  return Object.values(state.units).find(
    unit => unit.committedToRouteId === routeId && Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase,
  ) ?? null;
}

/** A city of the trader's own civilization that may serve as its home. */
function isOwnHome(state: GameState, caravan: Unit, cityId: string): boolean {
  return state.cities[cityId]?.owner === caravan.owner;
}

function isDestroyedMinorPartner(state: Partial<Pick<GameState, 'minorCivs'>>, civId: string): boolean {
  return state.minorCivs?.[civId]?.isDestroyed === true;
}

/** The destination is still the city this route agreed to serve, under the agreed owner. */
function isLegitimateDestination(state: GameState, route: TradeRoute, caravan: Unit): boolean {
  const city = state.cities[route.toCityId];
  if (!city) return false;
  if (route.foreignCivId) {
    if (state.civilizations[route.foreignCivId]?.isEliminated || isDestroyedMinorPartner(state, route.foreignCivId)) {
      return false;
    }
    return city.owner === route.foreignCivId;
  }
  return city.owner === caravan.owner;
}

function isSupplierLeg(route: TradeRoute, caravan: Unit): boolean {
  return (caravan.routeDirection ?? 'outbound') === 'outbound' && !route.cancelPending && !route.endpointLost;
}

/**
 * The nearest *reachable* home city of the trader's own civilization other than its lost origin —
 * the alternative a stranded trader may recover to. Deterministic: fewest rounds, then city id.
 */
function chooseAlternativeHome(state: GameState, route: TradeRoute, caravan: Unit): string | null {
  const owned = state.civilizations[caravan.owner]?.cities ?? [];
  let best: { cityId: string; rounds: number } | null = null;
  for (const cityId of owned) {
    if (cityId === route.fromCityId) continue;
    if (!isOwnHome(state, caravan, cityId)) continue;
    const rounds = getRouteLegRounds(state, caravan, cityId);
    if (rounds === null) continue;
    if (!best || rounds < best.rounds || (rounds === best.rounds && cityId < best.cityId)) {
      best = { cityId, rounds };
    }
  }
  return best?.cityId ?? null;
}

function resolveHomeCityId(state: GameState, route: TradeRoute, caravan: Unit): string | null {
  const preferred = route.returnHomeCityId ?? route.fromCityId;
  if (isOwnHome(state, caravan, preferred)) return preferred;
  if (preferred !== route.fromCityId && isOwnHome(state, caravan, route.fromCityId)) return route.fromCityId;
  return chooseAlternativeHome(state, route, caravan);
}

export interface RouteRunnerPlan {
  /** The route with every fact this round discovered applied (endpoint loss, detour accounting). */
  route: TradeRoute;
  action: 'hold' | 'advance';
  reason?: TradeRouteNonOperatingReason;
  /** The city this leg walks to; null when no legitimate target remains. */
  legTargetCityId: string | null;
  /** Where the trader can get to this round. */
  target?: HexCoord;
  /** True when that step completes the leg. */
  completesLeg?: boolean;
  /** True when this step had to route around an obstruction (charged once per round by the entry). */
  detoured?: boolean;
}

function plan(
  route: TradeRoute,
  action: 'hold' | 'advance',
  legTargetCityId: string | null,
  extra: Partial<RouteRunnerPlan> = {},
): RouteRunnerPlan {
  return { route, action, legTargetCityId, ...extra };
}

/**
 * What this route's trader can do this round: walk to `target` (spending its real allowance along
 * the canonical path, detouring around an obstruction within the leg's allowance), or hold —
 * because the route is paused, the trader is gone, or no permitted path remains.
 */
export { isAtRouteServicePoint };

export function planRouteRunnerRound(state: GameState, route: TradeRoute): RouteRunnerPlan {
  const caravan = getRouteRunner(state, route.id);
  if (!caravan) return plan(route, 'hold', null, { reason: 'no-trader' });
  if (route.paused) return plan(route, 'hold', null, { reason: 'paused' });

  const endpointLost = isSupplierLeg(route, caravan) && !isLegitimateDestination(state, route, caravan);

  // Resolve the leg's target: commerce heads for the destination, every return heads home.
  const homeCityId = resolveHomeCityId(state, route, caravan);
  // Keep a recovery terminal if its route takes the trader back to a reclaimed origin.
  const recovering = route.returnHomeCityId !== undefined || homeCityId !== route.fromCityId;

  const discovered: TradeRoute = {
    ...route,
    ...(endpointLost ? { endpointLost: true } : {}),
    ...(homeCityId && recovering && homeCityId !== route.returnHomeCityId
      ? { returnHomeCityId: homeCityId }
      : {}),
    legStartedTurn: route.legStartedTurn ?? state.turn,
  };
  const legTargetCityId = isSupplierLeg(discovered, caravan) ? discovered.toCityId : homeCityId;

  if (!legTargetCityId) return plan(discovered, 'hold', null, { reason: 'blocked' });
  const target = state.cities[legTargetCityId];
  if (!target) return plan(discovered, 'hold', legTargetCityId, { reason: 'blocked' });

  // Already at the leg target's service point: endpoint service, no walk needed.
  if (isAtRouteServicePoint(state, caravan, legTargetCityId)) {
    return plan(discovered, 'advance', legTargetCityId, { target: { ...caravan.position }, completesLeg: true });
  }
  const path = getRouteLegPath(state, caravan, legTargetCityId);
  if (!path || path.length <= 1) return plan(discovered, 'hold', legTargetCityId, { reason: 'blocked' });
  // The final step onto a city the trader may not stand on is never walked; it serves from beside it.
  const servesFromBeside = !canServeFromCityTile(state, caravan, target.position);

  // A foreign unit on the committed next step may be routed around — within the leg's allowance.
  const foreign = getForeignOccupiedHexKeys(state, caravan);
  let walkPath = path;
  let detoured = false;
  if (foreign.has(hexKey(requireIndex(path, 1)))) {
    const rawDetourUsed = route.detourRoundsUsed ?? 0;
    const detourRoundsUsed = Number.isFinite(rawDetourUsed) ? Math.max(0, rawDetourUsed) : MAX_ROUTE_DETOUR_ROUNDS;
    const rawDetourAllowance = route.procurement?.detourRounds ?? MAX_ROUTE_DETOUR_ROUNDS;
    const detourAllowance = Number.isFinite(rawDetourAllowance)
      ? clamp(Math.floor(rawDetourAllowance), 0, MAX_ROUTE_DETOUR_ROUNDS)
      : MAX_ROUTE_DETOUR_ROUNDS;
    const avoided = detourRoundsUsed < detourAllowance
      ? getRouteLegPath(state, caravan, legTargetCityId, { blockedHexKeys: foreign })
      : null;
    if (!avoided || avoided.length === 0) return plan(discovered, 'hold', legTargetCityId, { reason: 'blocked' });
    walkPath = avoided;
    detoured = true;
  }

  const allowance = caravan.movementPointsLeft;
  if (!Number.isFinite(allowance) || allowance < 1) return plan(discovered, 'hold', legTargetCityId, { reason: 'blocked' });

  // One validated step at a time: the entry hands the executor exactly the tile this runner chose,
  // so the executor's own (unit-blind) pathfinding cannot pick a cheaper route straight through
  // the obstruction the detour exists to avoid.
  return plan(discovered, 'advance', legTargetCityId, {
    target: { ...requireIndex(walkPath, 1) },
    completesLeg: walkPath.length === (servesFromBeside ? 3 : 2),
    detoured,
  });
}

function patchTrader(state: GameState, unitId: string, patch: Partial<Unit>): GameState {
  const unit = state.units[unitId];
  if (!unit) return state;
  return withUnit(state, { ...unit, ...patch });
}

/**
 * The trader has reached the end of its current leg.
 *
 * Outbound arrival turns it around. Arrival home either ends a returning route — a cancellation, a
 * lost endpoint, or a stranded trader that recovered to an alternative home, which is where the
 * slot is finally released — or refreshes the route's terms for the next departure, resetting the
 * leg's detour accounting.
 */
export function completeRouteLeg(
  state: GameState,
  routeId: string,
  caravanId: string,
  bus?: EventBus,
  definitions?: readonly TradeGoodDefinition[],
): GameState {
  const route = state.marketplace?.tradeRoutes.find(candidate => candidate.id === routeId);
  const caravan = state.units[caravanId];
  if (!route || !caravan || !Number.isFinite(caravan.health) || caravan.health <= 0 || caravan.transportId || caravan.airBase || state.civilizations[caravan.owner]?.isEliminated) return state;

  if (isSupplierLeg(route, caravan)) {
    // One atomic load at the supplier. Goods become owned incoming claims, never usable stock yet.
    const loaded = loadRouteManifest(state, routeId, definitions);
    bus?.emit('trade:route-delivered', { unitId: caravanId, routeId, toCityId: route.toCityId });
    return patchTrader(loaded, caravanId, { routeDirection: 'inbound' });
  }

  // The only place a manifest becomes usable stock: arrival at the home endpoint. Cancellation and
  // endpoint loss still deliver owned cargo before the route ends.
  const recoveryHome = route.returnHomeCityId;
  if (recoveryHome && (!isOwnHome(state, caravan, recoveryHome) || !isAtRouteServicePoint(state, caravan, recoveryHome))) {
    return state;
  }
  const delivered = deliverRouteManifest(state, routeId);
  const stateAfterDelivery = delivered.state;

  if (route.cancelPending || route.endpointLost || route.returnHomeCityId) {
    // The return is complete: the route ends and its slot is released by the canonical removal.
    return published(bus, removeRouteById(stateAfterDelivery, routeId, route.endpointLost ? 'endpoint-lost' : 'cancelled'));
  }

  if (caravan.routeDirection === 'positioning') {
    // Reached its origin without having served yet: commerce starts on the next leg.
    return patchTrader(stateAfterDelivery, caravanId, { routeDirection: 'outbound' });
  }

  const currentRoute = stateAfterDelivery.marketplace?.tradeRoutes.find(candidate => candidate.id === routeId)
    ?? route;
  const quote = getTradeRouteQuote(stateAfterDelivery, {
    caravanUnitId: caravanId,
    originCityId: currentRoute.fromCityId,
    toCityId: currentRoute.toCityId,
  });
  const refreshed: TradeRoute = quote
    ? {
        ...currentRoute,
        goldPerTrip: quote.goldPerTrip,
        turnsPerTrip: quote.turnsPerTrip,
        serviceRoundsRemaining: quote.roundTripRounds,
        legStartedTurn: stateAfterDelivery.turn,
        detourRoundsUsed: 0,
      }
    : { ...currentRoute, legStartedTurn: stateAfterDelivery.turn, detourRoundsUsed: 0 };
  const nextState = {
    ...stateAfterDelivery,
    marketplace: {
      ...stateAfterDelivery.marketplace!,
      tradeRoutes: stateAfterDelivery.marketplace!.tradeRoutes.map(candidate => candidate.id === routeId ? refreshed : candidate),
    },
  };
  return patchTrader(nextState, caravanId, { routeDirection: 'outbound' });
}
