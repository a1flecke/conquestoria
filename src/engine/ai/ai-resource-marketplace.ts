import { requireIndex } from '@/kernel/record-entry';
import type { GameState, ResourceType } from '@/core/types';
import { getAvailableBuildings, getTrainableUnitsForCity, cityFollowsOwnFaith } from '@/systems/city-system';
import { BUILDINGS, TRAINABLE_UNITS } from '@/domain/production';
import { getCapitalCityId } from '@/domain/civs';
import { resolveCivilizationEra } from '@/domain/research';
import { getReservedNationalProjectKeys } from '@/systems/national-project-system';
import { findTradeGood, getCivAvailableResources, resourceGoodId } from '@/domain/resources';
import { getMarketOfferForBuyer, getMarketProcurementPolicy, setMarketProcurementPolicy } from '@/systems/resource-market-offers';
import type { ResourceProcurementTerms } from '@/core/types/commerce';
import { clamp } from '@/kernel/compare';
import { openGoldBudget } from './ai-gold-budget';


function getRequiredResources(itemId: string): readonly ResourceType[] {
  return BUILDINGS[itemId]?.resourceRequired
    ?? TRAINABLE_UNITS.find(unit => unit.type === itemId)?.resourceRequired
    ?? [];
}

function getResourcePurchaseCandidates(state: GameState, civId: string, cityId: string): string[] {
  const civ = state.civilizations[civId];
  const city = state.cities[cityId];
  if (!civ || !city) return [];
  if (city.productionQueue.length > 0) return [requireIndex(city.productionQueue, 0)];

  const reservedNationalProjects = getReservedNationalProjectKeys(state, civId);
  return [
    ...getAvailableBuildings(
      city,
      civ.techState.completed,
      state.map,
      undefined,
      resolveCivilizationEra(civ.techState.completed),
      reservedNationalProjects,
      civId,
      undefined,
      getCapitalCityId(state, civId),
    ).map(building => building.id),
    ...getTrainableUnitsForCity(
      city,
      civ.techState.completed,
      state.map,
      civ.civType,
      undefined,
      cityFollowsOwnFaith(state, city),
    ).map(unit => unit.type),
  ].sort();
}

/** The first hard resource the AI is short of in its current production plans. */
export function getAIMissingResource(state: GameState, civId: string): ResourceType | null {
  const civ = state.civilizations[civId];
  if (!civ) return null;
  const available = getCivAvailableResources(state, civId);
  for (const cityId of [...civ.cities].sort()) {
    for (const itemId of getResourcePurchaseCandidates(state, civId, cityId)) {
      const missing = getRequiredResources(itemId).filter(resource => !available.has(resource));
      if (missing.length === 1) return requireIndex(missing, 0);
    }
  }
  return null;
}

/** The most it pays for one unit of a good. */
const AI_MAX_UNIT_PRICE = 50;

/**
 * #1509 MR12: the old AI ten-turn access purchase is retired. The AI only writes a conservative
 * standing policy; the route loader performs the actual posted-price purchase when a real trader
 * reaches a permitted supplier. No free stock and no instant buy.
 */
export function processAIResourceMarketplace(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ || !state.marketplace) return state;
  const existing = getMarketProcurementPolicy(state, civId);
  // #2310: imports draw on the same budget as every other payment, so the limits follow the treasury. They used to be
  // written once, from the gold of the first turn, and stayed at that for the whole game.
  const spare = Math.max(0, openGoldBudget(civId).spare(state, 'imports'));
  const roundBudget = clamp(Math.floor(Math.min(civ.gold / 3, spare)), 0, 100);
  const treasuryFloor = Math.max(0, Math.floor(civ.gold / 2), Math.ceil(civ.gold - spare));
  if (existing.maxUnitPrice === AI_MAX_UNIT_PRICE && existing.roundBudget === roundBudget && existing.treasuryFloor === treasuryFloor) {
    return state;
  }
  return setMarketProcurementPolicy(state, civId, {
    maxUnitPrice: AI_MAX_UNIT_PRICE, treasuryFloor, roundBudget, spentThisTurn: existing.spentThisTurn ?? 0,
  });
}

/**
 * Conservative terms for a foreign route the AI is about to establish. The target is one standard
 * recipe, the max price is the currently visible offer, and the shared policy supplies budget/floor.
 */
export function getAIProcurementTerms(
  state: GameState,
  civId: string,
  destinationCityId: string,
): ResourceProcurementTerms | null {
  const destination = state.cities[destinationCityId];
  if (!destination || destination.owner === civId) return null;
  const resource = getAIMissingResource(state, civId);
  if (!resource) return null;
  const goodId = resourceGoodId(resource);
  const offer = getMarketOfferForBuyer(state, civId, destination.owner, goodId);
  if (!offer || offer.available <= 0) return null;
  const targetQuantity = findTradeGood(goodId)?.quantity?.standardRecipeQuantity ?? 10;
  return {
    orders: [{
      goodId,
      targetQuantity,
      maxUnitPrice: offer.unitPrice + offer.tariffPerUnit,
    }],
  };
}

// Kept for the existing AI test seam: no instant access is purchased.
