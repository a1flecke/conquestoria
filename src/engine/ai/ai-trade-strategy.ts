// src/engine/ai/ai-trade-strategy.ts
// #1514 MR17: strategic AI trade use under the same legality, knowledge and accounting rules as a
// human. This module only ranks known offers and derives standing policies; it never mutates stock,
// bypasses consent, or reads the human projection.
import { getOwnedCityCount } from '@/domain/civs';
import type { GameState, TradeRoute } from '@/core/types';
import type { TradeGoodId } from '@/core/types/commerce';
import {
  getCommerceResourcePolicy,
  getCommercialPassagePermission,
} from '@/domain/diplomacy';
import { dispatchEngineEmpireAction } from '@/engine/commands';
import {
  getCivFuelDemandByGood,
  getCivMaterialLedger,
  getFreeNativeQuantity,
  RESOURCE_DEFINITIONS,
  resourceGoodId,
} from '@/domain/resources';
import { getMarketOffersForBuyer } from '@/systems/resource-market-offers';
import { getCityMaterialProjection } from '@/domain/production';
import { getTradeRouteQuote } from '@/systems/trade-route-economy';
import { getTradeRouteEligibility, resolveTradeOrigin } from '@/systems/trade-route-contract';
import { getEntitledRouteDanger, getTradeDangerFacts } from '@/systems/trade-danger-adapters';
import { hasDiscoveredCity } from '@/domain/visibility';
import { isTradeUnitType } from '@/domain/roster';
import { getAIMissingResource } from './ai-resource-marketplace';

export interface AITradeSupplierCandidate {
  supplierCivId: string;
  cityId: string;
  goodId: TradeGoodId;
  unitPrice: number;
  tariffPerUnit: number;
  totalUnitCost: number;
  roundTripRounds: number;
  dangerPenalty: number;
  score: number;
}

/** Reserve targets derived from actual active recipes and scheduled fuel demand. */
export function getAIReserveTargets(
  state: GameState,
  civId: string,
): Record<TradeGoodId, number> {
  const targets: Record<TradeGoodId, number> = {};
  const civ = state.civilizations[civId];
  if (!civ) return targets;
  for (const cityId of civ.cities) {
    const city = state.cities[cityId];
    if (!city) continue;
    const projection = getCityMaterialProjection(state, cityId);
    if (projection.itemId && projection.known) {
      for (const row of projection.recipe) {
        targets[row.goodId] = Math.max(targets[row.goodId] ?? 0, row.quantity);
      }
    }
  }
  for (const [goodId, demand] of Object.entries(getCivFuelDemandByGood(state, civId))) {
    targets[goodId] = Math.max(targets[goodId] ?? 0, demand * 3);
  }
  return targets;
}

/**
 * Rank only offers this AI can actually see. The score is total unit cost first, then round-trip
 * delay, then known danger; a hidden supplier never enters the list.
 */
export function getAITradeSuppliers(
  state: GameState,
  civId: string,
  goodId: TradeGoodId,
  caravanUnitId: string,
): AITradeSupplierCandidate[] {
  const caravan = state.units[caravanUnitId];
  if (!caravan || !isTradeUnitType(caravan.type)) return [];
  // The automated route executor resolves the origin the same way; ranking against any other city
  // would name a destination the AI cannot actually reach from where this trader stands.
  const origin = resolveTradeOrigin(state, caravan);
  if (!origin) return [];
  const dangerFacts = getTradeDangerFacts(state);
  const offers = getMarketOffersForBuyer(state, civId).filter(offer => offer.goodId === goodId);
  const candidates: AITradeSupplierCandidate[] = [];

  for (const offer of offers) {
    // Offers are supplier-scoped, so try each discovered city of that supplier and keep the best
    // legal one. A blockaded capital must not hide a reachable second city.
    const cities = Object.values(state.cities)
      .filter(candidate => candidate.owner === offer.supplierCivId)
      .filter(candidate => hasDiscoveredCity(state, civId, candidate.id))
      .sort((left, right) => left.id.localeCompare(right.id));
    let best: AITradeSupplierCandidate | null = null;
    for (const city of cities) {
      const eligibility = getTradeRouteEligibility(state, {
        caravanUnitId,
        toCityId: city.id,
        actingCivId: civId,
        automated: true,
        originCityId: origin.id,
      });
      if (!eligibility.ok) continue;
      const quote = getTradeRouteQuote(state, {
        caravanUnitId,
        originCityId: origin.id,
        toCityId: city.id,
      });
      if (!quote) continue;
      const route: TradeRoute = {
        id: 'ai-procurement-preview',
        fromCityId: origin.id,
        toCityId: city.id,
        goldPerTrip: 0,
        turnsPerTrip: quote.turnsPerTrip,
        foreignCivId: city.owner,
      };
      const danger = getEntitledRouteDanger(state, civId, route, dangerFacts);
      const dangerPenalty = danger ? 20 : 0;
      const totalUnitCost = offer.unitPrice + offer.tariffPerUnit;
      const candidate: AITradeSupplierCandidate = {
        supplierCivId: offer.supplierCivId,
        cityId: city.id,
        goodId,
        unitPrice: offer.unitPrice,
        tariffPerUnit: offer.tariffPerUnit,
        totalUnitCost,
        roundTripRounds: quote.roundTripRounds,
        dangerPenalty,
        score: totalUnitCost * 10 + quote.roundTripRounds + dangerPenalty,
      };
      if (!best || candidate.score < best.score) best = candidate;
    }
    if (best) candidates.push(best);
  }
  return candidates.sort((left, right) => left.score - right.score
    || left.cityId.localeCompare(right.cityId));
}

/** Search with the same automatic origin selection used by establishQuestAwareRoute. */
export function canAssignAITradeRoute(state: GameState, actingCivId: string, caravanUnitId: string, toCityId: string): boolean {
  return getTradeRouteEligibility(state, { actingCivId, caravanUnitId, toCityId, automated: true }).ok;
}

/** Best known destination for the AI's current missing hard resource, or null. */
export function getAITradeDestination(
  state: GameState,
  civId: string,
  caravanUnitId: string,
): string | null {
  const resource = getAIMissingResource(state, civId);
  if (!resource) return null;
  return getAITradeSuppliers(state, civId, resourceGoodId(resource), caravanUnitId)[0]?.cityId ?? null;
}

/**
 * Bound new routes per turn: one per three cities minus routes already carrying procurement. This
 * prevents a loss from creating an unbounded replacement demand.
 */
export function getAITradeRouteDemand(state: GameState, civId: string): number {
  const civ = state.civilizations[civId];
  if (!civ) return 0;
  const idleTraders = (civ.units)
    .map(id => state.units[id])
    .filter(unit => unit && isTradeUnitType(unit.type) && !unit.committedToRouteId).length;
  const procurementRoutes = (state.marketplace?.tradeRoutes ?? [])
    .filter(route => state.cities[route.fromCityId]?.owner === civId && route.procurement).length;
  const targetRoutes = Math.max(1, Math.ceil(getOwnedCityCount(state, civId) / 3));
  return Math.max(0, Math.min(idleTraders, targetRoutes - procurementRoutes));
}

/**
 * #1480: does this civ have a *reason to own a trader*?
 *
 * The buyer half of the commerce pipeline only spends gold when a trader physically loads at a
 * permitted supplier, so a civ that owns no trader can never buy anything — measured on
 * `lh-late-era-medium`: zero AI civs owned a trade unit in 750 civ-round samples, while both
 * audited civs reported a missing hard material for 100+ consecutive rounds. This is the cheap
 * "should production ask for a trader" query behind that fix, and it lives here because this
 * module already owns the AI's commerce policy and its two system dependencies.
 *
 * Two facts, both from this civ's own view, and deliberately no offer snapshot: `market.offers` is
 * only rebuilt when a load happens (`refreshMarketOffers` is turn-stamped and has no round phase),
 * so requiring a visible offer here would deadlock the first purchase forever.
 *
 *  1. real work is blocked — an active production head whose recipe is not fully held; and
 *  2. at least one partner may legally trade with this civ — the same directional permission
 *     `getMarketOffersForBuyer` applies to a seller/buyer pair, so a war, embargo, or eliminated
 *     partner never asks for a trader it could not use.
 *
 * No hidden information is read: own queues, own ledger, and the public passage rule.
 */
export function hasAITradeProcurementNeed(state: GameState, civId: string): boolean {
  const civ = state.civilizations[civId];
  if (!civ) return false;
  const blocked = [...civ.cities].sort().some(cityId => {
    const city = state.cities[cityId];
    if (!city || city.owner !== civId || city.productionQueue.length === 0) return false;
    return getCityMaterialProjection(state, cityId).missing.length > 0;
  });
  if (!blocked) return false;
  return Object.keys(state.civilizations)
    .filter(partner => partner !== civId)
    .sort()
    .some(partner => getCommercialPassagePermission(state, partner, civId).allowed);
}

/**
 * Write native-surplus export policies through the same writer a human uses. Partners must pass the
 * actual commercial-passage permission, so war/embargo/elimination withholding is automatic; the
 * protected reserve keeps the AI's own planned target at home.
 */
export function applyAIExportPolicies(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ) return state;
  const partners = Object.keys(state.civilizations)
    .filter(partner => partner !== civId)
    .filter(partner => getCommercialPassagePermission(state, civId, partner).allowed)
    .sort();
  const targets = getAIReserveTargets(state, civId);
  const ledger = getCivMaterialLedger(state, civId);
  let next = state;

  for (const definition of RESOURCE_DEFINITIONS) {
    if ((definition.economicRoles?.length ?? 0) === 0) continue;
    const goodId = resourceGoodId(definition.id);
    const freeNative = getFreeNativeQuantity(ledger, goodId);
    if (freeNative <= 0) continue;
    const protectedReserve = Math.min(freeNative, Math.max(0, targets[goodId] ?? 0));
    // Replacing a policy must not silently drop an existing tariff or service allotment; only the
    // reserve and the permitted-partner list are this strategy's business.
    const existing = getCommerceResourcePolicy(next, civId, goodId);
    const nextPartnerCivIds = freeNative > protectedReserve ? partners : [];
    const samePartners = existing !== undefined
      && existing.protectedReserve === protectedReserve
      && existing.partnerCivIds.length === nextPartnerCivIds.length
      && existing.partnerCivIds.every((id, index) => id === nextPartnerCivIds[index]);
    if (samePartners) continue;
    const updated = dispatchEngineEmpireAction(next, {
      actor: { kind: next.civilizations[civId]?.isHuman ? 'automation' : 'ai', civId },
      action: {
        kind: 'set-commerce-policy',
        policy: {
          civId,
          goodId,
          protectedReserve,
          partnerCivIds: nextPartnerCivIds,
          ...(existing?.tariffPerUnit ? { tariffPerUnit: existing.tariffPerUnit } : {}),
          ...(existing?.tariffRecipientCivId ? { tariffRecipientCivId: existing.tariffRecipientCivId } : {}),
          ...(existing?.serviceAllotments ? { serviceAllotments: existing.serviceAllotments } : {}),
        },
      },
    });
    if (updated.ok) next = updated.state;
  }
  return next;
}
