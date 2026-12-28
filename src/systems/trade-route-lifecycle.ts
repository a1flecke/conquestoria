// src/systems/trade-route-lifecycle.ts
// #1249: how a route ends and how it is kept valid — removal, the stale-foreign and embargo scrubs, and
// the route diplomacy read that both establishment and the scrub consult (one rule, one source). The
// scrubs and removals return a new GameState; they never mutate their input.
import type { PendingEvent, CommandOutcome } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import type { GameState, TradeRoute } from '@/core/types';
import { getRelationship, isAtWar, isMinorCivAtWar, withUnit } from '@/domain/civs';
import { getCommercialPassagePermission, hasRouteOnlyAllowance } from './commerce-permissions';

export function getRouteDiplomacy(state: GameState, ownerCivId: string, foreignCivId: string) {
  const minorCiv = state.minorCivs[foreignCivId];
  if (minorCiv) {
    return {
      atWar: isMinorCivAtWar(state, ownerCivId, foreignCivId),
      relationship: minorCiv.diplomacy.relationships[ownerCivId] ?? 0,
    };
  }
  const ownerCiv = state.civilizations[ownerCivId];
  const foreignCiv = state.civilizations[foreignCivId];
  const diplomacy = ownerCiv?.diplomacy;
  const foreignDiplomacy = foreignCiv?.diplomacy;
  const eitherEliminated = Boolean(ownerCiv?.isEliminated || foreignCiv?.isEliminated);
  return {
    atWar: !eitherEliminated && (
      (diplomacy ? isAtWar(diplomacy, foreignCivId) : false)
      || (foreignDiplomacy ? isAtWar(foreignDiplomacy, ownerCivId) : false)
    ),
    relationship: diplomacy ? getRelationship(diplomacy, foreignCivId) : 0,
  };
}

type RouteEndReason = 'war-declared' | 'hostile-relations' | 'embargo' | 'espionage' | 'permission-expired' | 'cancelled' | 'endpoint-lost';

type RouteClosure =
  | { routeId: string; reason: RouteEndReason }
  | { eliminatedPartnerId: string };

export function removeRouteById(
  state: GameState,
  routeId: string,
  reason: RouteEndReason,
): CommandOutcome<GameState> {
  return closeRoutes(state, { routeId, reason });
}

export function endTradeRoutesForEliminatedPartner(state: GameState, civId: string): CommandOutcome<GameState> {
  if (!state.civilizations[civId]?.isEliminated) return { state, events: [] };
  return closeRoutes(state, { eliminatedPartnerId: civId });
}

/** End service at a destroyed destination while the trader and any paid cargo return home. */
export function markTradeRoutesWithLostDestination(state: GameState, cityId: string): GameState {
  const marketplace = state.marketplace;
  if (!marketplace || state.cities[cityId]) return state;

  const lostDestination = (route: TradeRoute) =>
    route.toCityId === cityId && !route.endpointLost && !route.cancelPending;
  if (!marketplace.tradeRoutes.some(lostDestination)) return state;

  const tradeRoutes = marketplace.tradeRoutes.map(route =>
    lostDestination(route) ? { ...route, endpointLost: true } : route);
  return { ...state, marketplace: { ...marketplace, tradeRoutes } };
}

function closeRoutes(state: GameState, closure: RouteClosure): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  const marketplace = state.marketplace;
  if (!marketplace) return { state, events };
  const reason = 'reason' in closure ? closure.reason : 'endpoint-lost';
  const tradeRoutes: TradeRoute[] = [];
  const traderActions = new Map<string, 'return' | 'release'>();
  for (const route of marketplace.tradeRoutes) {
    const matches = 'routeId' in closure ? route.id === closure.routeId : route.foreignCivId === closure.eliminatedPartnerId;
    if (!matches) {
      tradeRoutes.push(route);
      continue;
    }

    // Paid cargo belongs to the buyer (#1509). The return keeps the cargo's purchase provenance.
    if (route.manifest) {
      const { foreignCivId: _partner, ...withoutPartner } = route;
      const returning = 'eliminatedPartnerId' in closure ? withoutPartner : route;
      tradeRoutes.push(reason === 'endpoint-lost'
        ? { ...returning, endpointLost: true }
        : { ...returning, cancelPending: true });
      traderActions.set(route.id, 'return');
      continue;
    }
    traderActions.set(route.id, 'release');
    events.push({ type: 'trade:route-ended', data: {
      routeId: route.id,
      fromCityId: route.fromCityId,
      toCityId: route.toCityId,
      reason,
    } });
  }
  if (traderActions.size === 0) return { state, events };

  // One scan for every affected route, even when a partner had several buyers.
  const units = { ...state.units };
  for (const [unitId, unit] of Object.entries(state.units)) {
    if (!unit.committedToRouteId) continue;
    const action = traderActions.get(unit.committedToRouteId);
    if (action === 'release') {
      units[unitId] = { ...unit, committedToRouteId: undefined, routeDirection: undefined };
    } else if (action === 'return' && !(typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))) {
      units[unitId] = { ...unit, routeDirection: 'inbound' };
    }
  }
  return { state: { ...state, marketplace: { ...marketplace, tradeRoutes }, units }, events };
}

export function scrubStaleForeignRoutes(state: GameState): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  if (!state.marketplace) return { state, events };

  let newState = state;
  const routes = state.marketplace.tradeRoutes; // snapshot — original array never mutated

  for (const route of routes) {
    if (!route.foreignCivId) continue;

    // Read from newState so any same-turn city/civ changes are visible
    const fromCity = newState.cities[route.fromCityId];
    if (!fromCity) continue;
    const ownerCiv = newState.civilizations[fromCity.owner];
    if (!ownerCiv) continue;

    const routeDiplomacy = getRouteDiplomacy(newState, fromCity.owner, route.foreignCivId);
    if (routeDiplomacy.atWar) {
      const removed = removeRouteById(newState, route.id, 'war-declared');
      events.push(...removed.events);
      newState = removed.state;
      continue;
    }

    if (routeDiplomacy.relationship < -25) {
      const removed = removeRouteById(newState, route.id, 'hostile-relations');
      events.push(...removed.events);
      newState = removed.state;
    }
  }

  return { state: newState, events };
}

export function scrubEmbargoedRoutes(state: GameState): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  if (state.embargoes.length === 0 || !state.marketplace) return { state, events };

  let newState = state;
  const routes = state.marketplace.tradeRoutes;

  for (const route of routes) {
    if (!route.foreignCivId) continue;

    const fromCity = newState.cities[route.fromCityId];
    if (!fromCity) continue;

    const fromOwner = fromCity.owner;
    const toOwner = route.foreignCivId; // stored at route creation — avoids missing-city lookup

    const embargoed = state.embargoes.some(embargo =>
      (embargo.targetCivId === toOwner && embargo.participants.includes(fromOwner)) ||
      (embargo.targetCivId === fromOwner && embargo.participants.includes(toOwner)),
    );

    if (embargoed) {
      const removed = removeRouteById(newState, route.id, 'embargo');
      events.push(...removed.events);
      newState = removed.state;
    }
  }

  return { state: newState, events };
}

/**
 * #1499 MR02: a foreign route needs commercial permission — a signed trade agreement with a major
 * partner, or a city-state's own contact/relationship model. Permission is derived (see
 * `commerce-permissions.ts`), so war, embargo, elimination and an explicit revocation of the
 * agreement all deny here without any mirrored record to keep in sync.
 *
 * A route that predates the permission model is covered by its recorded route-only transition
 * allowance until that allowance's boundary; after it, the route is terminated like any other route
 * whose permission is gone. Physical return/pause for a stranded trader is MR05's slice.
 */
export function scrubUnpermittedRoutes(state: GameState): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  if (!state.marketplace) return { state, events };

  let newState = state;
  const routes = state.marketplace.tradeRoutes;

  for (const route of routes) {
    if (!route.foreignCivId) continue;

    const fromCity = newState.cities[route.fromCityId];
    if (!fromCity) continue;
    const ownerCivId = fromCity.owner;
    const ownerCiv = newState.civilizations[ownerCivId];
    if (!ownerCiv) continue;

    if (getCommercialPassagePermission(newState, ownerCivId, route.foreignCivId).allowed) continue;
    const eitherEliminated = Boolean(
      ownerCiv.isEliminated
      || newState.civilizations[route.foreignCivId]?.isEliminated
      || isDestroyedMinorCiv(newState, route.foreignCivId),
    );
    if (!eitherEliminated && hasRouteOnlyAllowance(newState, route.id, ownerCivId)) continue;

    const removed = removeRouteById(newState, route.id, 'permission-expired');
    events.push(...removed.events);
    newState = removed.state;
  }

  return { state: newState, events };
}

function isDestroyedMinorCiv(
  state: Partial<Pick<GameState, 'minorCivs'>>,
  partyId: string,
): boolean {
  return state.minorCivs?.[partyId]?.isDestroyed === true;
}

export function removeRouteForUnit(
  state: GameState,
  unitId: string,
  reason: 'unit-died' | 'unit-disbanded' | 'trips-exhausted' | 'unit-captured' = 'unit-died',
  /** Pass explicit routeId when the unit may already be removed from state.units */
  explicitRouteId?: string,
): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  const unit = state.units[unitId];
  const routeId = explicitRouteId ?? unit?.committedToRouteId;
  if (!routeId) return { state, events };
  const route = state.marketplace?.tradeRoutes.find(r => r.id === routeId);

  const newRoutes = (state.marketplace?.tradeRoutes ?? []).filter(r => r.id !== routeId);
  const newMarketplace = state.marketplace
    ? { ...state.marketplace, tradeRoutes: newRoutes }
    : undefined;

  if (route) {
    events.push({ type: 'trade:route-ended', data: {
      routeId,
      fromCityId: route.fromCityId,
      toCityId: route.toCityId,
      reason,
    } });
  }

  // Only update the unit entry if it still exists in state (may already be removed on death)
  const updatedUnits = unit
    ? {
        ...state.units,
        [unitId]: { ...unit, committedToRouteId: undefined, routeDirection: undefined },
      }
    : state.units;

  return { state: {
    ...state,
    marketplace: newMarketplace,
    units: updatedUnits,
  }, events };
}

// --- #1502 MR05: owner controls (query + executor) ---

/**
 * What the owner can do to a route right now. A query/executor pair like the assignment contract
 * (#1500): the panel renders exactly these options, and the executor re-derives them before its
 * first write, so a stale button can never mutate a route it no longer describes.
 */
export type RouteControlAction = 'pause' | 'resume' | 'cancel-and-return';

export type RouteControlDenialReason =
  | 'route-missing'
  | 'not-owner'
  | 'not-your-turn'
  | 'already-paused'
  | 'not-paused'
  | 'already-cancelling';

export interface RouteControlOption {
  action: RouteControlAction;
  label: string;
  enabled: boolean;
  reason: RouteControlDenialReason | null;
}

export const ROUTE_CONTROL_DENIAL_MESSAGES: Record<RouteControlDenialReason, string> = {
  'route-missing': 'That trade route no longer exists.',
  'not-owner': "That trade route belongs to another civilization's city.",
  'not-your-turn': 'Trade policy can only be changed on your own turn.',
  'already-paused': 'That route is already paused.',
  'not-paused': 'That route is not paused.',
  'already-cancelling': 'That route is already returning home.',
};

const ROUTE_CONTROL_LABELS: Record<RouteControlAction, string> = {
  pause: 'Pause',
  resume: 'Resume',
  'cancel-and-return': 'Cancel and return',
};

/** What the player is told when a control succeeds (the refusal copy is above). */
export const ROUTE_CONTROL_NOTIFICATIONS: Record<RouteControlAction, string> = {
  pause: 'Trade route paused — the trader holds and earns nothing until you resume it.',
  resume: 'Trade route resumed.',
  'cancel-and-return': 'Trade route cancelled — the trader is returning home before the route ends.',
};

function routeControlDenial(
  state: GameState,
  routeId: string,
  actingCivId: string,
): RouteControlDenialReason | null {
  const route = state.marketplace?.tradeRoutes.find(candidate => candidate.id === routeId);
  if (!route) return 'route-missing';
  if (state.civilizations[actingCivId]?.isEliminated) return 'not-owner';
  if (state.cities[route.fromCityId]?.owner !== actingCivId) return 'not-owner';
  if (state.currentPlayer !== actingCivId) return 'not-your-turn';
  return null;
}

/** Every control the owner may use on this route, with a typed reason when it is refused. */
export function getRouteControlOptions(
  state: GameState,
  routeId: string,
  actingCivId: string,
): RouteControlOption[] {
  const route = state.marketplace?.tradeRoutes.find(candidate => candidate.id === routeId);
  const baseDenial = routeControlDenial(state, routeId, actingCivId);
  const options: RouteControlOption[] = [
    { action: 'pause', label: ROUTE_CONTROL_LABELS.pause, enabled: false, reason: baseDenial },
    { action: 'resume', label: ROUTE_CONTROL_LABELS.resume, enabled: false, reason: baseDenial },
    { action: 'cancel-and-return', label: ROUTE_CONTROL_LABELS['cancel-and-return'], enabled: false, reason: baseDenial },
  ];
  if (!route) return options;

  return options.map(option => {
    if (option.reason) return option;
    if (option.action === 'pause') {
      return route.paused ? { ...option, reason: 'already-paused' } : { ...option, enabled: true };
    }
    if (option.action === 'resume') {
      return route.paused ? { ...option, enabled: true } : { ...option, reason: 'not-paused' };
    }
    return route.cancelPending ? { ...option, reason: 'already-cancelling' } : { ...option, enabled: true };
  });
}

/**
 * Executor for an owner control. Re-derives the options first, so a direct call, a stale panel or
 * the AI all face the same answer.
 *
 * Cancelling does not end the route: it stops commerce immediately, turns the trader for home and
 * leaves the origin slot occupied until the return actually completes (MR05's "no cancel/reassign
 * duplication"). Pausing holds the trader and the slot, and pays nothing.
 */
export function applyRouteControl(
  state: GameState,
  routeId: string,
  action: RouteControlAction,
  actingCivId: string
): Result<{ state: GameState; events: readonly PendingEvent[] }, RouteControlDenialReason, { state: GameState; events: readonly PendingEvent[] }> {
  const events: PendingEvent[] = [];
  const option = getRouteControlOptions(state, routeId, actingCivId).find(candidate => candidate.action === action);
  if (!option || !option.enabled) {
    return { ok: false, state, reason: option?.reason ?? 'route-missing', events };
  }

  const route = state.marketplace!.tradeRoutes.find(candidate => candidate.id === routeId)!;
  const updated = action === 'pause'
    ? { ...route, paused: true }
    : action === 'resume'
      ? { ...route, paused: undefined }
      : { ...route, paused: undefined, cancelPending: true };
  let nextState: GameState = {
    ...state,
    marketplace: {
      ...state.marketplace!,
      tradeRoutes: state.marketplace!.tradeRoutes.map(candidate => candidate.id === routeId ? updated : candidate),
    },
  };

  if (action === 'cancel-and-return') {
    // Stop commerce now: an outbound trader turns for home on this round's remaining movement.
    // A positioning trader is already walking to the origin, which is also its home.
    for (const unit of Object.values(nextState.units)) {
      if (unit.committedToRouteId !== routeId) continue;
      if ((unit.routeDirection ?? 'outbound') === 'outbound') {
        nextState = withUnit(nextState, { ...unit, routeDirection: 'inbound' });
      }
    }
    events.push({ type: 'trade:route-cancelled', data: { routeId, fromCityId: route.fromCityId, toCityId: route.toCityId } });
  }

  return { ok: true, state: nextState, events };
}
