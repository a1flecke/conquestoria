import type { GameState, ResourceYield, TradeRoute } from '@/core/types';
import { getNetworkPlanDefinition } from './network-plan-definitions.catalog';

function hasLiveCitySource(state: GameState, plan: { ownerCivId: string; definitionId: Parameters<typeof getNetworkPlanDefinition>[0]; source?: { kind: 'unit'; unitId: string } | { kind: 'city'; cityId: string } }): boolean {
  const definition = getNetworkPlanDefinition(plan.definitionId);
  if (definition.sourceKind !== 'city' || plan.source?.kind !== 'city') return false;
  const sourceCity = state.cities[plan.source.cityId];
  return sourceCity?.owner === plan.ownerCivId
    && Boolean(definition.sourceBuildings?.some(building => sourceCity.buildings.includes(building)));
}

function isActiveOwnedPlanForCity(state: GameState, ownerCivId: string, cityId: string, definitionId?: string): boolean {
  return Object.values(state.autonomyByCiv?.[ownerCivId]?.plans ?? {}).some(plan =>
    plan.status === 'active'
      && hasLiveCitySource(state, plan)
      && ((plan.target.kind === 'city' && plan.target.cityId === cityId) || plan.linkedCityIds?.includes(cityId))
      && (!definitionId || plan.definitionId === definitionId),
  );
}

function isPlanSurgedThisTurn(state: GameState, plan: { surgeResolutionTurn?: number | null }): boolean {
  return plan.surgeResolutionTurn === state.turn;
}

function isEliminatedCiv(state: Partial<Pick<GameState, 'civilizations'>>, civId: string): boolean {
  return state.civilizations?.[civId]?.isEliminated === true;
}

export function getNetworkCityYieldBonus(
  state: GameState,
  cityId: string,
  base: Pick<ResourceYield, 'production' | 'science'>,
): Pick<ResourceYield, 'production' | 'science'> {
  let production = 0;
  let science = 0;
  const city = state.cities[cityId];
  if (!city || isEliminatedCiv(state, city.owner)) return { production, science };
  const safeBaseProduction = Number.isFinite(base.production) ? Math.max(0, base.production) : 0;
  const safeBaseScience = Number.isFinite(base.science) ? Math.max(0, base.science) : 0;
  for (const autonomy of Object.values(state.autonomyByCiv ?? {})) {
    for (const plan of Object.values(autonomy.plans)) {
      if (plan.ownerCivId !== city.owner || plan.status !== 'active' || !hasLiveCitySource(state, plan)
        || (plan.target.kind !== 'city' || (plan.target.cityId !== cityId && !plan.linkedCityIds?.includes(cityId)))) continue;
      const effect = getNetworkPlanDefinition(plan.definitionId).effect;
      if (effect.kind === 'city-production-percent') {
        const percent = isPlanSurgedThisTurn(state, plan) ? effect.surgedPercent : effect.normalPercent;
        const cap = isPlanSurgedThisTurn(state, plan) ? effect.surgedCap : effect.normalCap;
        production = Math.max(production, Math.min(cap, Math.floor(safeBaseProduction * percent / 100)));
      }
      if (effect.kind === 'city-science-percent') {
        const percent = isPlanSurgedThisTurn(state, plan) ? effect.surgedPercent : effect.normalPercent;
        const cap = isPlanSurgedThisTurn(state, plan) ? effect.surgedCap : effect.normalCap;
        science = Math.max(science, Math.min(cap, Math.floor(safeBaseScience * percent / 100)));
      }
    }
  }
  return { production, science };
}

/** The plan's two earliest route ids are deliberately stable across reloads and hot-seat turns. */
export function getNetworkRouteGoldBonus(state: GameState, route: TradeRoute): number {
  const city = state.cities[route.fromCityId];
  if (!city || isEliminatedCiv(state, city.owner) || !isActiveOwnedPlanForCity(state, city.owner, city.id, 'logistics-routing')) return 0;
  const eligibleRoutes = (state.marketplace?.tradeRoutes ?? [])
    .filter(candidate => candidate.fromCityId === city.id)
    .sort((a, b) => a.id.localeCompare(b.id));
  // shortlist-cut: membership: only the first two routes earn the bonus
  if (!eligibleRoutes.slice(0, 2).some(candidate => candidate.id === route.id)) return 0;
  const plans = Object.values(state.autonomyByCiv?.[city.owner]?.plans ?? {})
    .filter(plan => plan.status === 'active' && hasLiveCitySource(state, plan) && plan.definitionId === 'logistics-routing'
      && plan.target.kind === 'city' && plan.target.cityId === city.id);
  return Math.max(0, ...plans.map(plan => {
    const effect = getNetworkPlanDefinition(plan.definitionId).effect;
    return effect.kind === 'route-gold' ? (isPlanSurgedThisTurn(state, plan) ? effect.surgedAmount : effect.normalAmount) : 0;
  }));
}

export function getNetworkUnitVisionBonus(state: GameState, unitId: string): number {
  const unit = state.units[unitId];
  if (!unit || !Number.isFinite(unit.health) || unit.health <= 0 || unit.transportId || unit.airBase || isEliminatedCiv(state, unit.owner)) return 0;
  let bonus = state.completedLegendaryWonders?.['lunar-gateway']?.ownerId === unit.owner
    && unit.type === 'combat_drone' ? 1 : 0;
  for (const plan of Object.values(state.autonomyByCiv?.[unit.owner]?.plans ?? {})) {
    if (plan.status !== 'active' || !hasLiveCitySource(state, plan) || plan.definitionId !== 'survey-grid' || !plan.linkedUnitIds?.includes(unitId)) continue;
    const effect = getNetworkPlanDefinition(plan.definitionId).effect;
    if (effect.kind === 'unit-vision') bonus = Math.max(bonus, isPlanSurgedThisTurn(state, plan) ? effect.surgedAmount : effect.normalAmount);
  }
  return bonus;
}
