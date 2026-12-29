import type { GameState } from '@/core/types';
import type { ResourceYield } from '@/core/types/resources';
import { type CivBonusEffect, resolveCivDefinition } from '@/domain/civs';
import { getNetworkCityYieldBonus } from '@/domain/networks';
import { projectWorkedCity } from './city-work.queries';
import { calculateCityYields } from './city-yields.queries';
import { getCivWideCityYieldBonus } from './national-projects.queries';

/** Output before assigning production to a build or to idle conversion. Still a city-work estimate. */
function projectCityOutput(
  state: GameState,
  cityId: string,
  bonusEffect?: CivBonusEffect,
): ResourceYield {
  const city = state.cities[cityId];
  if (!city) return { food: 0, production: 0, gold: 0, science: 0 };
  // #1692: a caller that names no bonus gets the city owner's. The city panel, the city list, the city grid and
  // the HUD all called this without one, so they showed yields the turn did not apply (Shire food, Russian
  // tundra, German production...). An explicit argument still wins, for callers pricing a hypothetical owner.
  const ownerBonus = bonusEffect
    ?? resolveCivDefinition(state, state.civilizations[city.owner]?.civType ?? '')?.bonusEffect;

  const projectedCity = projectWorkedCity(state, cityId);
  const completedTechs = state.civilizations[projectedCity.owner]?.techState.completed ?? [];
  const hostsCompletedLegendaryWonder = Object.values(state.completedLegendaryWonders ?? {})
    .some(w => w.cityId === cityId);
  const baseYields = calculateCityYields(projectedCity, state.map, ownerBonus, completedTechs, { hostsCompletedLegendaryWonder }, state.turn);
  // Normalizing worked tiles changes nothing else, so the network bonus reads the state it was given.
  const networkBonus = getNetworkCityYieldBonus(state, cityId, baseYields);
  // Catastrophe-crisis recovery reward — must match turn-manager.ts's own +1/+1 so the
  // displayed projection never diverges from what processTurn actually applies.
  const resilienceBonus = (city.resilienceBonusUntilTurn ?? 0) > state.turn ? 1 : 0;
  // #2045: national projects and Grand Contest prizes, the same figure the turn adds to every city.
  const civWide = getCivWideCityYieldBonus(state, city.owner);
  return {
    ...baseYields,
    food: baseYields.food + resilienceBonus + civWide.food,
    production: baseYields.production + resilienceBonus + networkBonus.production + civWide.production,
    gold: baseYields.gold,
    science: baseYields.science + networkBonus.science,
  };
}

/** Project the current destinations of the city's output, including idle conversion. */
export function calculateProjectedCityYields(
  state: GameState,
  cityId: string,
  bonusEffect?: CivBonusEffect,
): ResourceYield {
  const city = state.cities[cityId];
  const yields = projectCityOutput(state, cityId, bonusEffect);
  if (city?.productionQueue.length === 0 && city.idleProduction) {
    if (city.idleProduction === 'gold') {
      return { ...yields, production: 0, gold: yields.gold + yields.production };
    }
    return { ...yields, production: 0, science: yields.science + yields.production };
  }

  return yields;
}

/** Estimate production for a build. Starting work makes the city's idle conversion dormant. */
export function estimateCityBuildOutput(state: GameState, cityId: string): number {
  return projectCityOutput(state, cityId).production;
}
