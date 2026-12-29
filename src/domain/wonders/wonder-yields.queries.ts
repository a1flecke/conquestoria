import type { GameState } from '@/core/types';
import type { ResourceYield } from '@/core/types/resources';
import { resolveCivDefinition } from '@/domain/civs';
import { getLegendaryWonderDefinition } from '@/domain/production';

function getWonderRewardMultiplier(state: GameState, civId: string): number {
  const civBonus = resolveCivDefinition(state, state.civilizations[civId]?.civType ?? '')?.bonusEffect;
  return civBonus?.type === 'wonder_rewards' ? civBonus.rewardMultiplier : 1;
}

function scaleYieldTotals(source: Partial<ResourceYield> | undefined, multiplier: number): Partial<ResourceYield> | undefined {
  if (!source) {
    return source;
  }

  return {
    food: source.food !== undefined ? Math.round(source.food * multiplier) : undefined,
    production: source.production !== undefined ? Math.round(source.production * multiplier) : undefined,
    gold: source.gold !== undefined ? Math.round(source.gold * multiplier) : undefined,
    science: source.science !== undefined ? Math.round(source.science * multiplier) : undefined,
  };
}

function addYieldTotals(target: Partial<ResourceYield>, source?: Partial<ResourceYield>): Partial<ResourceYield> {
  if (!source) {
    return target;
  }

  return {
    food: (target.food ?? 0) + (source.food ?? 0),
    production: (target.production ?? 0) + (source.production ?? 0),
    gold: (target.gold ?? 0) + (source.gold ?? 0),
    science: (target.science ?? 0) + (source.science ?? 0),
  };
}

export function getLegendaryWonderCivYieldBonus(state: GameState, civId: string): Partial<ResourceYield> {
  let totals: Partial<ResourceYield> = {};
  const multiplier = getWonderRewardMultiplier(state, civId);

  for (const [wonderId, completion] of Object.entries(state.completedLegendaryWonders ?? {})) {
    if (completion.ownerId !== civId) {
      continue;
    }

    const definition = getLegendaryWonderDefinition(wonderId);
    totals = addYieldTotals(totals, scaleYieldTotals(definition?.reward.civYieldBonus, multiplier));
  }

  return totals;
}

export function getLegendaryWonderCityYieldBonus(
  state: GameState,
  civId: string,
  cityId: string,
): Partial<ResourceYield> {
  let totals: Partial<ResourceYield> = {};
  const multiplier = getWonderRewardMultiplier(state, civId);

  for (const [wonderId, completion] of Object.entries(state.completedLegendaryWonders ?? {})) {
    if (completion.ownerId !== civId || completion.cityId !== cityId) {
      continue;
    }

    const definition = getLegendaryWonderDefinition(wonderId);
    totals = addYieldTotals(totals, scaleYieldTotals(definition?.reward.cityYieldBonus, multiplier));
  }

  return totals;
}
