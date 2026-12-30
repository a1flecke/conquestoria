import { publish, published } from '@/kernel/event-bus';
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
// `advanceRouteRunners` walks each step through the canonical `executeUnitMove`, so a route step obeys
// the same occupancy, hostility, territorial and zone-of-control rules as any other move.
import type { GameState, HexCoord, TradeRoute, Unit } from '@/core/types';
import type { TradeGoodDefinition } from '@/domain/resources';
import type { EventBus } from '@/kernel/event-bus';
import type { TradeRouteNonOperatingReason } from './trade-route-economy.queries';
import { getTradeRouteQuote } from './trade-route-economy.queries';
import { removeRouteById } from './trade-route-lifecycle.commands';
import { deliverRouteManifest, loadRouteManifest } from './resource-shipment.commands';
import {
  MAX_ROUTE_DETOUR_ROUNDS,
  canServeFromCityTile,
  getForeignOccupiedHexKeys,
  getRouteLegPath,
  getRouteLegRounds,
  isAtRouteServicePoint,
} from './trade-route-travel.queries';
import { hexKey } from '@/kernel/hex-utils';
import { clamp } from '@/kernel/compare';
import { withUnit } from '@/domain/civs';
import { fallbackMovementCommandPort, type MovementCommandPort } from '@/domain/units';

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

/**
 * #1502 MR05: one round of automated trade travel. The decision (walk, hold, or complete the leg)
 * is `planRouteRunnerRound`; this public entry executes the chosen step through the
 * canonical movement executor, so a route step obeys the same occupancy, hostility,
 * territorial-access and zone-of-control rules — and spends the same real movement allowance — as
 * any other move. A trader that reaches home simply departs again: ordinary routes run indefinitely.
 */
export function advanceRouteRunners(
  state: GameState,
  bus?: EventBus,
  movementPort: MovementCommandPort = fallbackMovementCommandPort,
): GameState {
  if (!state.marketplace?.tradeRoutes.length) return state;
  let newState = state;

  /**
   * #1501 MR04: record that this route's trader made validated progress (or completed endpoint
   * service) in the current round. Settlement pays only for rounds with a progress record, so a
   * blocked or waiting trader is never paid for standing still.
   */
  const markProgress = (s: GameState, routeId: string): GameState => {
    if (!s.marketplace) return s;
    return {
      ...s,
      marketplace: {
        ...s.marketplace,
        tradeRoutes: s.marketplace.tradeRoutes.map(route =>
          route.id === routeId ? { ...route, lastProgressTurn: s.turn } : route),
      },
    };
  };

  /** Write back the facts this round discovered (endpoint loss, detour accounting, leg start). */
  const setRoute = (s: GameState, updated: typeof state.marketplace.tradeRoutes[number]): GameState => {
    if (!s.marketplace) return s;
    return {
      ...s,
      marketplace: {
        ...s.marketplace,
        tradeRoutes: s.marketplace.tradeRoutes.map(route => route.id === updated.id ? updated : route),
      },
    };
  };

  for (const routeId of state.marketplace.tradeRoutes.map(candidate => candidate.id)) {
    // Walk as far as this round's allowance allows, one validated step at a time. Re-planning per
    // step is what lets the runner hand the executor the exact tile it chose to walk to.
    let detourChargedThisRound = false;
    for (let step = 0; step < 8; step++) {
      const route = newState.marketplace?.tradeRoutes.find(candidate => candidate.id === routeId);
      if (!route) break;
      const caravan = getRouteRunner(newState, route.id);
      if (!caravan) break;

      const plan = planRouteRunnerRound(newState, route);
      // A detour is charged once per round, however many steps of it the trader walks.
      const plannedRoute = plan.detoured && !detourChargedThisRound
        ? { ...plan.route, detourRoundsUsed: (route.detourRoundsUsed ?? 0) + 1 }
        : plan.route;
      if (plan.detoured) detourChargedThisRound = true;
      newState = setRoute(newState, plannedRoute);

      if (plan.action === 'hold') {
        break;
      }

      const legTarget = plan.legTargetCityId ? newState.cities[plan.legTargetCityId] : undefined;
      if (!legTarget || !plan.target) break;
      // Already at the leg target's service point (its tile, or beside a city the trader may not
      // stand on): endpoint service with no walk needed.
      if (isAtRouteServicePoint(newState, caravan, legTarget.id)) {
        newState = markProgress(completeRouteLeg(newState, route.id, caravan.id, bus), route.id);
        break;
      }

      const move = movementPort.dispatchMove(newState, {
        actor: { kind: 'automation', civId: caravan.owner },
        unitId: caravan.id,
        to: plan.target,
      });
      if (!move.ok) {
        // #1502 MR05: the canonical executor is the authority on whether a step is legal. A rejected
        // step simply ends this round's walk; the settlement phase judges and announces interruption.
        break;
      }
      publish(bus, move.events);
      newState = markProgress(move.state, route.id);

      const moved = newState.units[caravan.id];
      if (moved && isAtRouteServicePoint(newState, moved, legTarget.id)) {
        newState = completeRouteLeg(newState, route.id, caravan.id, bus);
        break;
      }
      if ((newState.units[caravan.id]?.movementPointsLeft ?? 0) < 1) break;
    }
  }

  return newState;
}
