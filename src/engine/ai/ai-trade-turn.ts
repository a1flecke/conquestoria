import { establishQuestAwareRoute } from '@/systems/quest-aware-trade-system';
import { emitMinorCivQuestTransitions } from '@/systems/quest-chain-system';
import { resolveOutpostFounding } from '@/domain/resources';
import { dispatchEngineUnitAction } from '@/engine/commands';
import { refreshMarketOffers } from '@/systems/resource-market-offers';
import { setRouteProcurement } from '@/systems/resource-procurement';
import { getAIProcurementTerms } from './ai-resource-marketplace';
import { canAssignAITradeRoute, getAITradeDestination, getAITradeRouteDemand } from './ai-trade-strategy';
import { ownCiv, type AITurn, type City, type GameState, type Unit } from './ai-turn-agenda';

/** Sends every idle trader (caravan or Naval Trader line) on a route, while routes are wanted. */
export function establishTradeRoutes(state: GameState, { civId, bus, prepared, units }: AITurn): GameState {
  let next = state;
  const civ = ownCiv(next, civId);
  const idleCaravans = (civ.units)
    .map(id => next.units[id])
    .filter((u): u is Unit => !!u && units.holderOf(u.id) === 'trader' && !u.committedToRouteId);

  const routeDemand = getAITradeRouteDemand(next, civId);
  let establishedThisTurn = 0;
  for (const caravan of idleCaravans) {
    if (establishedThisTurn >= routeDemand) break;
    // Prefer a known, permitted supplier that actually has the missing resource offer.
    const preferredDestinationId = getAITradeDestination(next, civId, caravan.id);
    // Try domestic cities first (own city), then foreign
    const ownCities: City[] = civ.cities.map(id => next.cities[id]).filter((c): c is City => !!c);
    const knownForeignCityIds = new Set(
      prepared.perception.knownCities
        .filter(city => city.owner !== civId && city.position !== null)
        .map(city => city.id),
    );
    const foreignCities = Object.values(next.cities).filter(city =>
      city.owner !== civId
      && knownForeignCityIds.has(city.id));
    const assignedDestinationIds = new Set(Object.values(next.minorCivs)
      .map(minorCiv => minorCiv.activeQuests[civId])
      .flatMap(quest => quest?.target.type === 'trade_route'
        ? [next.minorCivs[quest.target.minorCivId]?.cityId]
        : [])
      .filter((cityId): cityId is string => Boolean(cityId)));
    const candidates: City[] = [...ownCities, ...foreignCities].sort((left, right) => {
      const leftPreferred = left.id === preferredDestinationId ? 1 : 0;
      const rightPreferred = right.id === preferredDestinationId ? 1 : 0;
      if (leftPreferred !== rightPreferred) return rightPreferred - leftPreferred;
      return Number(assignedDestinationIds.has(right.id)) - Number(assignedDestinationIds.has(left.id));
    });
    for (const candidate of candidates) {
      if (!canAssignAITradeRoute(next, civId, caravan.id, candidate.id)) continue;
      const routeResult = establishQuestAwareRoute(next, caravan.id, candidate.id, { automated: true });
      if (!routeResult.ok) continue;
      next = routeResult.state;
      // #1509 MR12: a foreign AI route may carry the same conservative procurement terms a human
      // chooses. The shared loader buys only at the supplier, within the visible offer and budget.
      if (candidate.owner !== civId) {
        next = refreshMarketOffers(next);
        const terms = getAIProcurementTerms(next, civId, candidate.id);
        if (terms) next = setRouteProcurement(next, routeResult.route.id, terms);
      }
      emitMinorCivQuestTransitions(bus, routeResult.questTransitions);
      const currentRoute = next.marketplace?.tradeRoutes.find(route => route.id === routeResult.route.id)
        ?? routeResult.route;
      bus.emit('trade:route-created', { route: currentRoute });
      establishedThisTurn++;
      break;
    }
  }
  return next;
}

/** An expedition that stands where an outpost may be raised raises it, whoever sent it there. */
export function establishOutposts(state: GameState, { civId, units }: AITurn): GameState {
  let next = state;
  for (const expedition of ownCiv(next, civId).units
    .map(id => next.units[id])
    .filter((unit): unit is Unit =>
      unit?.type === 'expedition' && !unit.hasMoved)) {
    const intent = { civId, unitId: expedition.id };
    if (!resolveOutpostFounding(next, intent).ok) continue;
    const result = dispatchEngineUnitAction(next, {
      actor: { kind: 'ai', civId },
      action: { kind: 'establish-outpost', unitId: expedition.id },
    });
    if (result.ok) {
      units.claim([expedition.id], 'outpost');
      next = result.state;
    }
  }
  return next;
}
