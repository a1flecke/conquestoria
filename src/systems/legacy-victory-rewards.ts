// Dependency-free leaf queries for Legacy Victory Stage 1 & Stage 2 empire rewards (#1125).
// Kept separate from legacy-victory-system.ts so trade, city, diplomacy, and combat modules
// can read earned milestone bonuses without creating circular imports.
import type { LegacyPathId, LegacyStage, LegacyVictoryState } from '@/core/types/legacy-victory';
import { isMajorCivOwner } from '@/kernel/owner-kind';

type LegacyStateSlice = { readonly legacyVictory?: LegacyVictoryState };
type TradeRouteSlice = {
  readonly fromCityId: string;
  readonly toCityId: string;
  readonly paused?: boolean;
  readonly cancelPending?: boolean;
  readonly endpointLost?: boolean;
};

/** A victory needs a rival: at least two major civilizations that are not breakaways. */
export function hasCompetitiveFoundingRecords(
  state: { readonly civilizations: Readonly<Record<string, { readonly breakaway?: unknown }>> },
): boolean {
  return Object.entries(state.civilizations)
    .filter(([civId, civ]) => isMajorCivOwner(civId) && !civ.breakaway)
    .length >= 2;
}

export function getRecordedStage(
  state: LegacyStateSlice,
  civId: string,
  pathId: LegacyPathId,
): LegacyStage {
  return state.legacyVictory?.milestonesByCiv?.[civId]?.[pathId]?.highestStage ?? 0;
}

/** Economic Stage 1 (Merchant Charter): +20% gold from active commerce trade routes. */
export function getLegacyTradeGoldMultiplier(
  state: LegacyStateSlice,
  civId: string,
): number {
  return getRecordedStage(state, civId, 'economic') >= 1 ? 1.2 : 1;
}

/** Economic Stage 2 (Guild Credit): +1 trade route capacity per city. */
export function getLegacyExtraTradeRouteCap(
  state: LegacyStateSlice,
  civId: string,
): number {
  return getRecordedStage(state, civId, 'economic') >= 2 ? 1 : 0;
}

/** Economic Stage 2 (Guild Credit): +10% production in cities hosting an active trade route. */
export function getLegacyTradeCityProductionMultiplier(
  state: LegacyStateSlice & { readonly marketplace?: { readonly tradeRoutes?: readonly TradeRouteSlice[] } },
  civId: string,
  cityId: string,
): number {
  if (getRecordedStage(state, civId, 'economic') < 2) return 1;
  const hostsActiveRoute = (state.marketplace?.tradeRoutes ?? []).some(route => {
    if (route.paused || route.cancelPending || route.endpointLost) return false;
    return route.fromCityId === cityId || route.toCityId === cityId;
  });
  return hostsActiveRoute ? 1.1 : 1;
}

/** Cultural Stage 1 (Patronage): +15% production when building a Legendary Wonder. */
export function getLegacyWonderProductionMultiplier(
  state: LegacyStateSlice,
  civId: string,
): number {
  return getRecordedStage(state, civId, 'cultural') >= 1 ? 1.15 : 1;
}

/** Cultural Stage 2 (Golden Aura): +15% food/growth in stable cities. */
export function getLegacyCityGrowthMultiplier(
  state: LegacyStateSlice,
  civId: string,
  city: { readonly unrestLevel: number },
): number {
  return getRecordedStage(state, civId, 'cultural') >= 2 && city.unrestLevel === 0 ? 1.15 : 1;
}

/** Diplomatic Stage 1 (Diplomatic Prestige): +20% positive relationship gain. */
export function getLegacyDiplomaticGainMultiplier(
  state: LegacyStateSlice,
  civId: string,
): number {
  return getRecordedStage(state, civId, 'diplomatic') >= 1 ? 1.2 : 1;
}

/** Diplomatic Stage 2 (Accord Shield): +10% defensive strength in friendly territory. */
export function getLegacyAccordDefenseMultiplier(
  state: LegacyStateSlice,
  civId: string,
): number {
  return getRecordedStage(state, civId, 'diplomatic') >= 2 ? 1.1 : 1;
}
