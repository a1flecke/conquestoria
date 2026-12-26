import { requireIndex } from '@/systems/record-entry';
import type { City, CityFocus, CivBonusEffect, GameState, HexCoord, ResourceYield } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { calculateCityYields } from './resource-system';
import { getTileYield } from './tile-yield';
import { getNetworkCityYieldBonus } from './network-infrastructure-plans';
import { resolveCivDefinition } from './civ-registry';
import { getCivWideCityYieldBonus } from './national-project-system';
import {
  buildCityWorkClaimIndex,
  canonicalizeCityCoord,
  normalizeCityWorkClaims,
  normalizeWorkClaimsForCity,
  type TileWorkClaim,
} from './city-territory-system';
import { sameCoord } from '@/kernel/compare';

export interface WorkableCityTile {
  coord: HexCoord;
  yield: ResourceYield;
  isWater: boolean;
  available: boolean;
  claim?: TileWorkClaim;
}

export interface CityWorkMutationResult {
  state: GameState;
  changed: boolean;
  reason?: 'missing-city' | 'not-workable' | 'claimed' | 'no-capacity';
  unassignedCitizens: number;
}

export function calculateWorkedTileYield(state: GameState, coord: HexCoord): ResourceYield {
  const canonical = canonicalizeCityCoord(coord, state.map);
  const tile = state.map.tiles[hexKey(canonical)];
  if (!tile) return { food: 0, production: 0, gold: 0, science: 0 };

  const completedTechs = tile.owner != null
    ? (state.civilizations[tile.owner]?.techState.completed ?? [])
    : [];

  return getTileYield(tile, state.map, canonical, { completedTechs, currentTurn: state.turn });
}

// Ocean tiles are normally unworkable, but a tile bearing a natural wonder (e.g.
// eternal_storm) must be workable regardless of terrain — otherwise its yield can
// never be earned even once territory claims it.
export function isWorkableTerrain(terrain: string, hasWonder: boolean): boolean {
  return terrain !== 'ocean' || hasWonder;
}

function isWaterTerrain(terrain: string): boolean {
  return terrain === 'coast';
}

function isClaimStillValid(state: GameState, tileKey: string, claim: TileWorkClaim): boolean {
  const claimedCity = state.cities[claim.cityId];
  const tile = state.map.tiles[tileKey];
  return Boolean(claimedCity && tile && tile.owner === claimedCity.owner);
}

export function getWorkableTilesForCity(state: GameState, cityId: string): WorkableCityTile[] {
  const city = state.cities[cityId];
  if (!city) return [];

  // #1934: only this city's own tiles are ever looked up, so only their claims are indexed.
  const owned = city.ownedTiles.map(rawCoord => {
    const coord = canonicalizeCityCoord(rawCoord, state.map);
    return { coord, key: hexKey(coord) };
  });
  const claims = buildCityWorkClaimIndex(state, new Set(owned.map(entry => entry.key)));
  const seen = new Set<string>();
  const tiles: WorkableCityTile[] = [];

  for (const { coord, key } of owned) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (sameCoord(coord, city.position)) continue;

    const tile = state.map.tiles[key];
    if (!tile || tile.owner !== city.owner || !isWorkableTerrain(tile.terrain, tile.wonder != null)) continue;

    const claim = claims[key];
    const claimedByOtherCity = Boolean(claim && claim.cityId !== city.id && isClaimStillValid(state, key, claim));
    tiles.push({
      coord,
      yield: calculateWorkedTileYield(state, coord),
      isWater: isWaterTerrain(tile.terrain),
      available: !claimedByOtherCity,
      claim: claimedByOtherCity ? claim : undefined,
    });
  }

  return tiles;
}

function scoreYieldForFocus(yieldValue: ResourceYield, focus: CityFocus): number {
  switch (focus) {
    case 'food':
      return yieldValue.food * 100 + yieldValue.production * 10 + yieldValue.gold + yieldValue.science;
    case 'production':
      return yieldValue.production * 100 + yieldValue.food * 10 + yieldValue.gold + yieldValue.science;
    case 'gold':
      return yieldValue.gold * 100 + yieldValue.food * 10 + yieldValue.production + yieldValue.science;
    case 'science':
      return yieldValue.science * 100 + yieldValue.food * 10 + yieldValue.production + yieldValue.gold;
    case 'balanced':
    case 'custom':
      return yieldValue.food * 3 + yieldValue.production * 3 + yieldValue.gold * 2 + yieldValue.science * 2;
  }
}

// The city centre's own food and production (`calculateCityYields`), the starting point of the balance.
const BALANCED_CENTRE_FOOD = 1;
const BALANCED_CENTRE_PRODUCTION = 1;
const BALANCED_SCARCE_WEIGHT = 5;
/** Food a focused city keeps beyond what its citizens eat, so it still grows (#1693). */
const FOCUS_GROWTH_SURPLUS = 1;

/**
 * Balanced focus picks one citizen at a time and favours whichever of food and production the city
 * has less of so far (#1692). A flat score ranked coast (2 food, 1 gold) above every production
 * tile, so a balanced coastal city worked only water and stayed at 1 production at any size.
 * Food wins a tie, so a new city grows first.
 */
function pickBalancedTiles(available: WorkableCityTile[], population: number): HexCoord[] {
  const remaining = [...available].sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)));
  const picked: HexCoord[] = [];
  let food = BALANCED_CENTRE_FOOD;
  let production = BALANCED_CENTRE_PRODUCTION;
  while (picked.length < population && remaining.length > 0) {
    const foodWeight = food <= production ? BALANCED_SCARCE_WEIGHT : 3;
    const productionWeight = production < food ? BALANCED_SCARCE_WEIGHT : 3;
    let bestIndex = 0;
    let bestScore = -Infinity;
    remaining.forEach((tile, index) => {
      const score = tile.yield.food * foodWeight + tile.yield.production * productionWeight
        + tile.yield.gold * 2 + tile.yield.science * 2;
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    });
    const best = requireIndex(remaining.splice(bestIndex, 1), 0);
    picked.push(best.coord);
    food += best.yield.food;
    production += best.yield.production;
  }
  return picked;
}

/** The food a city makes before any citizen works a tile: its centre, buildings and civilization bonus. */
function cityFoodWithoutWorkedTiles(state: GameState, cityId: string): number {
  const city = requireIndex(state.cities, cityId);
  const ownerBonus = resolveCivDefinition(state, state.civilizations[city.owner]?.civType ?? '')?.bonusEffect;
  const completedTechs = state.civilizations[city.owner]?.techState.completed ?? [];
  const hostsCompletedLegendaryWonder = Object.values(state.completedLegendaryWonders ?? {})
    .some(wonder => wonder.cityId === cityId);
  const resilienceBonus = (city.resilienceBonusUntilTurn ?? 0) > state.turn ? 1 : 0;
  return calculateCityYields({ ...city, workedTiles: [] }, state.map, ownerBonus, completedTechs,
    { hostsCompletedLegendaryWonder }, state.turn).food + resilienceBonus;
}

/**
 * A production, gold or science focus takes the tiles best for that yield, then trades the least
 * nourishing of them for more food until the city has a surplus to grow on, where its tiles allow
 * (#1693). Without this a hill city on production focus fed exactly its own citizens and never
 * grew: an AI city kept the focus for 90 rounds and stayed at population 2. Food focus already
 * ranks food first.
 */
function safePopulation(population: number): number {
  return Number.isFinite(population) ? Math.max(0, Math.floor(population)) : 0;
}

function pickFocusedTiles(
  state: GameState,
  cityId: string,
  available: WorkableCityTile[],
  focus: Exclude<CityFocus, 'custom' | 'balanced'>,
): HexCoord[] {
  const population = safePopulation(requireIndex(state.cities, cityId).population);
  const ranked = [...available].sort((left, right) =>
    scoreYieldForFocus(right.yield, focus) - scoreYieldForFocus(left.yield, focus)
    || hexKey(left.coord).localeCompare(hexKey(right.coord)));
  const picked = ranked.slice(0, population);
  const spare = ranked.slice(population);
  if (focus !== 'food' && picked.length > 0 && spare.length > 0) {
    const pickedFood = picked.reduce((sum, tile) => sum + tile.yield.food, 0);
    // City center base food is always >= 1 and no building/tech food modifier is negative;
    // when worked tiles alone already guarantee the growth surplus, skip the base-yield pass.
    if (pickedFood + 1 < population + FOCUS_GROWTH_SURPLUS) {
      let food = cityFoodWithoutWorkedTiles(state, cityId) + pickedFood;
      while (food < population + FOCUS_GROWTH_SURPLUS) {
        // Give up the picked tile with the least food (the lowest-ranked among equals) for the spare tile with the
        // most food (the highest-ranked among equals).
        const outIndex = picked.reduce((worst, tile, index) =>
          tile.yield.food <= requireIndex(picked, worst).yield.food ? index : worst, 0);
        const inIndex = spare.reduce((best, tile, index) =>
          tile.yield.food > requireIndex(spare, best).yield.food ? index : best, 0);
        const gain = requireIndex(spare, inIndex).yield.food - requireIndex(picked, outIndex).yield.food;
        if (gain <= 0) break;
        const incoming = requireIndex(spare.splice(inIndex, 1), 0);
        const outgoing = requireIndex(picked.splice(outIndex, 1, incoming), 0);
        spare.push(outgoing);
        food += gain;
      }
    }
  }
  return picked.map(tile => tile.coord);
}

function countUnassigned(cityPopulation: number, workedTiles: readonly HexCoord[]): number {
  return Math.max(0, safePopulation(cityPopulation) - workedTiles.length);
}

/** The tiles a city on `focus` works, before the claims of other cities are settled. */
function pickWorkedTilesForFocus(state: GameState, cityId: string, focus: Exclude<CityFocus, 'custom'>): HexCoord[] {
  const available = getWorkableTilesForCity(state, cityId).filter(tile => tile.available);
  return focus === 'balanced'
    ? pickBalancedTiles(available, safePopulation(requireIndex(state.cities, cityId).population))
    : pickFocusedTiles(state, cityId, available, focus);
}

/** The worked tiles a custom-focus city keeps, before the claims of other cities are settled. */
function keepValidWorkedTiles(state: GameState, cityId: string): HexCoord[] {
  const city = requireIndex(state.cities, cityId);
  const validKeys = new Set(getWorkableTilesForCity(state, cityId).filter(tile => tile.available).map(tile => hexKey(tile.coord)));
  return city.workedTiles
    .map(coord => canonicalizeCityCoord(coord, state.map))
    .filter(coord => validKeys.has(hexKey(coord)))
    .slice(0, safePopulation(city.population));
}

export function assignCityFocus(state: GameState, cityId: string, focus: Exclude<CityFocus, 'custom'>): CityWorkMutationResult {
  const city = state.cities[cityId];
  if (!city) return { state, changed: false, reason: 'missing-city', unassignedCitizens: 0 };

  const workedTiles = pickWorkedTilesForFocus(state, cityId, focus);
  const cities = {
    ...state.cities,
    [cityId]: { ...city, focus, workedTiles },
  };
  const normalized = normalizeCityWorkClaims({ ...state, cities });
  const normalizedCity = requireIndex(normalized.state.cities, cityId);
  return {
    state: normalized.state,
    changed: true,
    unassignedCitizens: countUnassigned(normalizedCity.population, normalizedCity.workedTiles),
  };
}

export function setCityWorkedTile(state: GameState, cityId: string, coord: HexCoord, worked: boolean): CityWorkMutationResult {
  const city = state.cities[cityId];
  if (!city) return { state, changed: false, reason: 'missing-city', unassignedCitizens: 0 };

  const canonical = canonicalizeCityCoord(coord, state.map);
  const key = hexKey(canonical);
  const workable = getWorkableTilesForCity(state, cityId).find(tile => hexKey(tile.coord) === key);
  if (!workable) {
    return { state, changed: false, reason: 'not-workable', unassignedCitizens: countUnassigned(city.population, city.workedTiles) };
  }
  if (worked && !workable.available) {
    return { state, changed: false, reason: 'claimed', unassignedCitizens: countUnassigned(city.population, city.workedTiles) };
  }

  const existing = city.workedTiles.map(tile => canonicalizeCityCoord(tile, state.map));
  const withoutTarget = existing.filter(tile => hexKey(tile) !== key);
  const nextWorkedTiles = worked ? [...withoutTarget, canonical].slice(0, city.population) : withoutTarget;
  if (worked && nextWorkedTiles.length === existing.length && !existing.some(tile => hexKey(tile) === key)) {
    return { state, changed: false, reason: 'no-capacity', unassignedCitizens: 0 };
  }

  const cities = {
    ...state.cities,
    [cityId]: { ...city, focus: 'custom' as const, workedTiles: nextWorkedTiles },
  };
  const normalized = normalizeCityWorkClaims({ ...state, cities });
  const normalizedCity = requireIndex(normalized.state.cities, cityId);
  return {
    state: normalized.state,
    changed: true,
    unassignedCitizens: countUnassigned(normalizedCity.population, normalizedCity.workedTiles),
  };
}

export function normalizeWorkedTilesForCity(state: GameState, cityId: string): CityWorkMutationResult {
  const city = state.cities[cityId];
  if (!city) return { state, changed: false, reason: 'missing-city', unassignedCitizens: 0 };

  const workedTiles = keepValidWorkedTiles(state, cityId);
  const cities = { ...state.cities, [cityId]: { ...city, workedTiles } };
  const normalized = normalizeCityWorkClaims({ ...state, cities });
  const normalizedCity = requireIndex(normalized.state.cities, cityId);
  return {
    state: normalized.state,
    changed: true,
    unassignedCitizens: countUnassigned(normalizedCity.population, normalizedCity.workedTiles),
  };
}

export function normalizeCityWorkAfterTerritoryChange(state: GameState, cityId: string): CityWorkMutationResult {
  const city = state.cities[cityId];
  if (!city) return { state, changed: false, reason: 'missing-city', unassignedCitizens: 0 };
  return city.focus === 'custom'
    ? normalizeWorkedTilesForCity(state, cityId)
    : assignCityFocus(state, cityId, city.focus);
}

/**
 * The city as `normalizeCityWorkAfterTerritoryChange` would leave it (`assignCityFocus` for a set focus,
 * `normalizeWorkedTilesForCity` for a custom one), without building the new state (#1934). Only its worked tiles
 * change, and `normalizeWorkClaimsForCity` settles them against the other cities' claims exactly as a whole-state
 * normalization would.
 */
export function projectWorkedCity(state: GameState, cityId: string): City {
  const city = requireIndex(state.cities, cityId);
  const assigned = city.focus === 'custom'
    ? { ...city, workedTiles: keepValidWorkedTiles(state, cityId) }
    : { ...city, focus: city.focus, workedTiles: pickWorkedTilesForFocus(state, cityId, city.focus) };
  const workedTiles = normalizeWorkClaimsForCity({ ...state, cities: { ...state.cities, [cityId]: assigned } }, cityId);
  return { ...assigned, workedTiles };
}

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
    if (city.idleProduction === 'science') {
      return { ...yields, production: 0, science: yields.science + yields.production };
    }
  }

  return yields;
}

/** Estimate production for a build. Starting work makes the city's idle conversion dormant. */
export function estimateCityBuildOutput(state: GameState, cityId: string): number {
  return projectCityOutput(state, cityId).production;
}
