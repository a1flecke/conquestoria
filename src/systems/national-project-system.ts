import type { GameState, ResourceType, ResourceYield } from '@/core/types';
import { BUILDINGS } from '@/systems/city-system';
import { getOwnedCityCount } from '@/domain/civs';
import { resolveCivilizationEra } from '@/domain/research';
import { getGrandContestCivBonus } from './grand-contest-prizes';

export function getNationalProjectMultiplier(currentEra: number, eraBuilt: number): 0 | 0.5 | 1 {
  if (!Number.isFinite(currentEra) || !Number.isFinite(eraBuilt)) return 0;
  const delta = currentEra - eraBuilt;
  if (delta >= 3) return 0;
  if (delta === 2) return 0.5;
  return 1;
}

export function getReservedNationalProjectKeys(
  state: GameState,
  civId: string,
): Set<string> {
  const civ = state.civilizations[civId];
  if (civ?.isEliminated) return new Set();
  const keys = new Set(
    Object.keys(state.builtNationalProjects ?? {})
      .filter(key => key.startsWith(`${civId}:`)),
  );
  for (const cityId of civ?.cities ?? []) {
    const city = state.cities[cityId];
    if (!city || city.owner !== civId) continue;
    for (const itemId of city.productionQueue) {
      const building = BUILDINGS[itemId];
      if (building?.nationalProject && building.uniquePerEmpire) {
        keys.add(`${civId}:${itemId}`);
      }
    }
  }
  return keys;
}

const CIRCULAR_MANUFACTURING_NETWORK = 'circular_manufacturing_network';
export const CIRCULAR_MANUFACTURING_MATERIALS = [
  'aluminum',
  'rare-earth-elements',
  'battery-minerals',
] as const satisfies readonly ResourceType[];

function circularManufacturingKey(civId: string): string {
  return `${civId}:${CIRCULAR_MANUFACTURING_NETWORK}`;
}

/**
 * The Circular Manufacturing Network supplies one player-selected soft material
 * advantage. It deliberately never changes hard production eligibility.
 */
export function getCircularManufacturingMaterial(
  state: GameState,
  civId: string,
): ResourceType | undefined {
  if (state.civilizations[civId]?.isEliminated) return undefined;
  const key = circularManufacturingKey(civId);
  if (!state.builtNationalProjects?.[key]) return undefined;
  const choice = state.nationalProjectChoices?.[key];
  return CIRCULAR_MANUFACTURING_MATERIALS.includes(choice as typeof CIRCULAR_MANUFACTURING_MATERIALS[number])
    ? choice
    : undefined;
}

export function chooseCircularManufacturingMaterial(
  state: GameState,
  civId: string,
  material: ResourceType,
): GameState {
  if (state.civilizations[civId]?.isEliminated) {
    throw new Error('Civilization cannot choose Circular Manufacturing Network material.');
  }
  const key = circularManufacturingKey(civId);
  if (!state.builtNationalProjects?.[key]) {
    throw new Error('Circular Manufacturing Network is not built.');
  }
  if (!CIRCULAR_MANUFACTURING_MATERIALS.includes(material as typeof CIRCULAR_MANUFACTURING_MATERIALS[number])) {
    throw new Error('Choose aluminum, rare-earth elements, or battery minerals.');
  }
  return {
    ...state,
    nationalProjectChoices: {
      ...(state.nationalProjectChoices ?? {}),
      [key]: material,
    },
  };
}

export function getActiveNationalProjectsForCiv(
  state: GameState,
  civId: string,
): Array<{ id: string; fadeMultiplier: number }> {
  const civ = state.civilizations[civId];
  if (civ?.isEliminated) return [];
  const built = Object.entries(state.builtNationalProjects ?? {}).filter(([, record]) => record.civId === civId);
  if (built.length === 0) return [];
  const currentEra = civ
    ? resolveCivilizationEra(civ.techState.completed)
    : state.era;
  const result: Array<{ id: string; fadeMultiplier: number }> = [];
  for (const [key, record] of built) {
    const fadeMultiplier = getNationalProjectMultiplier(currentEra, record.eraBuilt);
    if (fadeMultiplier === 0) continue;
    const buildingId = key.split(':').slice(1).join(':');
    result.push({ id: buildingId, fadeMultiplier });
  }
  return result;
}

function addYield(acc: Partial<ResourceYield>, delta: Partial<ResourceYield>): Partial<ResourceYield> {
  return {
    food: (acc.food ?? 0) + (delta.food ?? 0),
    production: (acc.production ?? 0) + (delta.production ?? 0),
    gold: (acc.gold ?? 0) + (delta.gold ?? 0),
    science: (acc.science ?? 0) + (delta.science ?? 0),
  };
}

function scaleYield(y: Partial<ResourceYield>, multiplier: number): Partial<ResourceYield> {
  const safeMult = Number.isFinite(multiplier) ? Math.max(0, multiplier) : 0;
  const result: Partial<ResourceYield> = {};
  for (const [k, v] of Object.entries(y) as [keyof ResourceYield, number][]) {
    const safeVal = Number.isFinite(v) ? v : 0;
    result[k] = Math.round(safeVal * safeMult);
  }
  return result;
}

// Per-city-scaling allowlist — see .claude/rules/balance-wonders-and-projects.md
function computePerCityGold(buildingId: string, state: GameState, civId: string): number | null {
  if (buildingId === 'grand_bazaar') {
    const cityCount = getOwnedCityCount(state, civId);
    return cityCount; // +1 gold per city
  }
  if (buildingId === 'colonial_administration') {
    const cityCount = getOwnedCityCount(state, civId);
    return Math.max(0, cityCount - 4) * 2; // +2 gold per city beyond 4th
  }
  return null;
}

export function getNationalProjectCivYieldBonus(state: GameState, civId: string): Partial<ResourceYield> {
  const civ = state.civilizations[civId];
  if (civ?.isEliminated) return {};
  const currentEra = civ
    ? resolveCivilizationEra(civ.techState.completed)
    : state.era;
  let totals: Partial<ResourceYield> = {};
  for (const [key, record] of Object.entries(state.builtNationalProjects ?? {})) {
    if (record.civId !== civId) continue;
    const buildingId = key.split(':').slice(1).join(':');
    const multiplier = getNationalProjectMultiplier(currentEra, record.eraBuilt);
    if (multiplier === 0) continue;

    // Per-city allowlist checked first — doesn't require a building lookup
    const perCityGold = computePerCityGold(buildingId, state, civId);
    if (perCityGold !== null) {
      totals = addYield(totals, scaleYield({ gold: perCityGold }, multiplier));
      continue;
    }

    const building = BUILDINGS[buildingId];
    if (!building) continue;
    if (building.civYieldBonus) {
      totals = addYield(totals, scaleYield(building.civYieldBonus, multiplier));
    }
  }
  // Remove zero-value keys to keep the return clean
  return Object.fromEntries(
    Object.entries(totals).filter(([, v]) => (v as number) !== 0),
  ) as Partial<ResourceYield>;
}

export interface CivWideCityYieldBonus {
  food: number;
  production: number;
}

/**
 * #2045: the flat food and production every city of a civ gets from civ-wide sources: national projects'
 * `civYieldBonus` and Grand Contest prizes. The turn (`city-production.ts`) and the city projection
 * (`calculateProjectedCityYields`, read by the city panel, city list, HUD, build ETAs and the AI) both add this one
 * figure, before the city's multipliers, so what a city is shown to make is what the turn gives it. A national
 * project's gold is income, not a city yield: `calculateCivEconomy` adds it once per civ.
 */
export function getCivWideCityYieldBonus(state: GameState, civId: string): CivWideCityYieldBonus {
  const nationalProjects = getNationalProjectCivYieldBonus(state, civId);
  const contestPrizes = getGrandContestCivBonus(state, civId);
  return {
    food: (nationalProjects.food ?? 0) + contestPrizes.food,
    production: (nationalProjects.production ?? 0) + contestPrizes.production,
  };
}
