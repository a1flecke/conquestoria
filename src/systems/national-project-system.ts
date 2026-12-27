import type { GameState, ResourceType, ResourceYield } from '@/core/types';
import { BUILDINGS } from '@/systems/city-system';
import { getOwnedCityCount } from './city-ownership';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import { getGrandContestCivBonus } from './grand-contest-prizes';
import { withCity } from '@/systems/city-record';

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

/**
 * Repairs legacy or externally edited saves so a completed unique national
 * project exists only when its keyed owner still owns its recorded host city.
 * The same invariant is enforced at capture time; load normalization closes the
 * gap for saves created before that cleanup existed.
 */
export function normalizeNationalProjects(state: GameState): GameState {
  const records = state.builtNationalProjects ?? {};
  const builtNationalProjects = { ...records };
  const nationalProjectChoices = state.nationalProjectChoices ? { ...state.nationalProjectChoices } : undefined;
  let cities = state.cities;
  let changed = false;
  for (const [key, record] of Object.entries(records)) {
    const [keyCivId, ...idParts] = key.split(':');
    const buildingId = idParts.join(':');
    const building = BUILDINGS[buildingId];
    const city = state.cities[record.cityId];
    const valid = keyCivId === record.civId
      && !state.civilizations[record.civId]?.isEliminated
      && building?.nationalProject
      && building.uniquePerEmpire
      && city?.owner === record.civId
      && city.buildings.includes(buildingId);
    if (valid) continue;
    delete builtNationalProjects[key];
    if (nationalProjectChoices && key in nationalProjectChoices) delete nationalProjectChoices[key];
    changed = true;
    if (city?.buildings.includes(buildingId)) {
      cities = { ...cities, [city.id]: { ...city, buildings: city.buildings.filter(id => id !== buildingId) } };
    }
  }
  if (nationalProjectChoices) {
    for (const key of Object.keys(nationalProjectChoices)) {
      if (!builtNationalProjects[key]) {
        delete nationalProjectChoices[key];
        changed = true;
      }
    }
  }
  return changed ? { ...state, builtNationalProjects, ...(nationalProjectChoices ? { nationalProjectChoices } : {}), cities } : state;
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

export interface ExpiredNationalProject {
  civId: string;
  cityId: string;
  buildingId: string;
}

export function expireNationalProjects(
  state: GameState,
  fallbackEra = state.era,
): { state: GameState; expired: ExpiredNationalProject[] } {
  const toExpire: ExpiredNationalProject[] = [];
  for (const [key, record] of Object.entries(state.builtNationalProjects ?? {})) {
    const buildingId = key.split(':').slice(1).join(':');
    if (BUILDINGS[buildingId]?.nationalProject?.milestone) continue; // permanent — see #591 MR4
    const civ = state.civilizations[record.civId];
    const currentEra = civ ? resolveCivilizationEra(civ.techState.completed) : fallbackEra;
    if (!Number.isFinite(currentEra) || !Number.isFinite(record.eraBuilt) || currentEra - record.eraBuilt >= 3) {
      toExpire.push({ civId: record.civId, cityId: record.cityId, buildingId });
    }
  }
  if (toExpire.length === 0) return { state, expired: [] };

  const newBuiltNP = { ...(state.builtNationalProjects ?? {}) };
  const nationalProjectChoices = state.nationalProjectChoices ? { ...state.nationalProjectChoices } : undefined;
  let newCities = { ...state.cities };

  for (const item of toExpire) {
    const key = `${item.civId}:${item.buildingId}`;
    delete newBuiltNP[key];
    if (nationalProjectChoices && key in nationalProjectChoices) delete nationalProjectChoices[key];
    const city = newCities[item.cityId];
    if (city) {
      newCities = {
        ...newCities,
        [item.cityId]: {
          ...city,
          buildings: city.buildings.filter((b: string) => b !== item.buildingId),
        },
      };
    }
  }

  return {
    state: {
      ...state,
      builtNationalProjects: newBuiltNP,
      ...(nationalProjectChoices ? { nationalProjectChoices } : {}),
      cities: newCities,
    },
    expired: toExpire,
  };
}

/**
 * A city leaving its owner (capture, cession, a spy's flip, a religious defection, a secession, a raze) takes the
 * national projects it hosts with it: the former owner's record and the building both go, so the former owner stops
 * drawing the empire-wide bonus and may rebuild it, and nobody inherits it. `normalizeNationalProjects` applies the
 * same rule on load, so a session that never reloads must apply it at the transition.
 */
export function removeNationalProjectsHostedBy(state: GameState, cityId: string): GameState {
  const lost = Object.entries(state.builtNationalProjects ?? {})
    .filter(([, record]) => record.cityId === cityId);
  if (lost.length === 0) return state;
  const lostBuildingIds = new Set(lost.map(([key]) => key.split(':').slice(1).join(':')));
  const builtNationalProjects = { ...(state.builtNationalProjects ?? {}) };
  const nationalProjectChoices = state.nationalProjectChoices ? { ...state.nationalProjectChoices } : undefined;
  for (const [key] of lost) {
    delete builtNationalProjects[key];
    if (nationalProjectChoices && key in nationalProjectChoices) delete nationalProjectChoices[key];
  }
  const city = state.cities[cityId];
  const next: GameState = { ...state, builtNationalProjects, ...(nationalProjectChoices ? { nationalProjectChoices } : {}) };
  return city ? withCity(next, { ...city, buildings: city.buildings.filter(id => !lostBuildingIds.has(id)) }) : next;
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
