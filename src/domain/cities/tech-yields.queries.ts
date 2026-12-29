import type { TradeRoute } from '@/core/types';
import type { ResourceYield } from '@/core/types/resources';
import { BUILDINGS } from '@/domain/production';
import { TECH_YIELD_MODIFIERS, type YieldKind } from '@/domain/research';
import type { GameMap, TerrainType } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, wrapHexCoord } from '@/kernel/hex-utils';
import type { City } from './city.types';
import { isCityCoastal } from './coast.queries';

function canonicalizeCoord(coord: HexCoord, map: GameMap): HexCoord {
  return map.wrapsHorizontally ? wrapHexCoord(coord, map.width) : coord;
}

function emptyYield(): ResourceYield {
  return { food: 0, production: 0, gold: 0, science: 0 };
}

function addYield(total: ResourceYield, bonus: Partial<ResourceYield>, multiplier = 1): void {
  total.food += (bonus.food ?? 0) * multiplier;
  total.production += (bonus.production ?? 0) * multiplier;
  total.gold += (bonus.gold ?? 0) * multiplier;
  total.science += (bonus.science ?? 0) * multiplier;
}

function assertNever(x: never): never {
  throw new Error(`Unhandled tech yield kind: ${JSON.stringify(x)}`);
}

function getWorkedTilesForTechYields(city: City, map: GameMap): HexCoord[] {
  const centerKey = hexKey(canonicalizeCoord(city.position, map));
  return city.workedTiles
    .map(coord => canonicalizeCoord(coord, map))
    .filter(coord => hexKey(coord) !== centerKey)
    .slice(0, city.population);
}

function cityFlatConditionalMatches(
  city: City,
  map: GameMap,
  effect: Extract<YieldKind, { kind: 'cityFlatConditional' }>,
  context: CityTechYieldContext,
  hasNaturalWonder: boolean,
): boolean {
  if (effect.requiresAnyBuilding && !effect.requiresAnyBuilding.some(id => city.buildings.includes(id))) {
    return false;
  }
  if (effect.requiresAllBuildings && !effect.requiresAllBuildings.every(id => city.buildings.includes(id))) {
    return false;
  }
  if (effect.requiresMissingBuilding && effect.requiresMissingBuilding.some(id => city.buildings.includes(id))) {
    return false;
  }
  if (effect.requiresBuildingCategory && !city.buildings.some(id => BUILDINGS[id]?.category === effect.requiresBuildingCategory)) {
    return false;
  }
  if (effect.requiresRiver) {
    const tile = map.tiles[hexKey(canonicalizeCoord(city.position, map))];
    if (!tile?.hasRiver) return false;
  }
  if (effect.requiresCoastal && !isCityCoastal(city, map)) return false;
  if (effect.minBuildings != null && city.buildings.length < effect.minBuildings) return false;
  if (effect.requiresWonder && !hasNaturalWonder && !context.hostsCompletedLegendaryWonder) return false;
  return true;
}

export interface TechYieldPart {
  techId: string;
  label: string;
  yields: ResourceYield;
}

/**
 * Per-city tech modifiers only. `empirePercent`, `perTradeRoute`,
 * `perLuxuryResource`, `foundingBonus`, and `foundingProductionBonus` are
 * resolved by their own dedicated helpers below — each is listed explicitly
 * (as a no-op) here so the switch stays exhaustive and a future unhandled
 * kind fails the build.
 */
export interface CityTechYieldContext {
  /** Active trade routes (sent or received) touching this city — powers `perCityRoute`. */
  activeRouteCount?: number;
  /** This city hosts a completed legendary wonder — powers `cityFlatConditional.requiresWonder`. */
  hostsCompletedLegendaryWonder?: boolean;
}

export function getCityTechYields(
  city: City,
  map: GameMap,
  completedTechs: readonly string[],
  context: CityTechYieldContext = {},
): { total: ResourceYield; parts: TechYieldPart[] } {
  const total = emptyYield();
  const parts: TechYieldPart[] = [];
  const techSet = new Set(completedTechs);
  // Both walk the city's tiles, so each is worked out only for a completed modifier that reads it (#2303).
  let workedTiles: ReturnType<typeof getWorkedTilesForTechYields> | undefined;
  let naturalWonders: number | undefined;
  const naturalWonderCount = () => (naturalWonders ??= city.ownedTiles.filter(coord => {
    const tile = map.tiles[hexKey(canonicalizeCoord(coord, map))];
    return Boolean(tile?.wonder);
  }).length);

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (!techSet.has(modifier.techId)) continue;
    const effect = modifier.effect;
    const contribution = emptyYield();

    switch (effect.kind) {
      case 'cityFlat':
        addYield(contribution, effect.yields);
        break;
      case 'cityFlatConditional':
        if (cityFlatConditionalMatches(city, map, effect, context, naturalWonderCount() > 0)) {
          addYield(contribution, effect.yields);
        }
        break;
      case 'perBuildingCategory': {
        const count = city.buildings.filter(id => BUILDINGS[id]?.category === effect.category).length;
        addYield(contribution, effect.yields, count);
        break;
      }
      case 'perBuildingId': {
        const count = city.buildings.filter(id => effect.buildingIds.includes(id)).length;
        addYield(contribution, effect.yields, count);
        break;
      }
      case 'perImprovement': {
        workedTiles ??= getWorkedTilesForTechYields(city, map);
        const count = workedTiles.filter(coord => {
          const tile = map.tiles[hexKey(coord)];
          return tile?.improvement === effect.improvement && tile.improvementTurnsLeft === 0;
        }).length;
        addYield(contribution, effect.yields, count);
        break;
      }
      case 'perPopulation': {
        const population = Number.isFinite(city.population) ? Math.max(0, city.population) : 0;
        const count = Math.floor(population / effect.per);
        addYield(contribution, effect.yields, count);
        break;
      }
      case 'perOwnedNaturalWonder':
        contribution.science += effect.science * naturalWonderCount();
        break;
      case 'perCityRoute': {
        if (city.buildings.includes(effect.requiresBuilding)) {
          const rawRoutes = context.activeRouteCount ?? 0;
          const activeRouteCount = Number.isFinite(rawRoutes) ? Math.max(0, rawRoutes) : 0;
          contribution.gold += effect.gold * activeRouteCount;
        }
        break;
      }
      case 'empirePercent':
      case 'perTradeRoute':
      case 'perLuxuryResource':
      case 'foundingBonus':
      case 'foundingProductionBonus':
      case 'empireFlat':
      case 'terrainYield':
      case 'perCompletedLegendaryWonder':
      case 'perRoutePartnerCiv':
      case 'lowestCityScience':
      case 'foodFromScience':
      case 'maintenanceDiscount':
      case 'tradeRoutePercent':
        // Resolved by their own dedicated helpers/hooks (see each kind's comment in
        // tech-yield-definitions.catalog.ts) — not per-city cityFlat-style contributions.
        break;
      default:
        assertNever(effect);
    }

    if (contribution.food || contribution.production || contribution.gold || contribution.science) {
      addYield(total, contribution);
      parts.push({ techId: modifier.techId, label: modifier.label, yields: contribution });
    }
  }

  return { total, parts };
}

const ALL_RESOURCE_KEYS: (keyof ResourceYield)[] = ['food', 'production', 'gold', 'science'];

/** Multiplicative empire-wide percents; two +5% entries for the same resource sum to +10%. */
export function getEmpireTechPercents(completedTechs: readonly string[]): Partial<Record<keyof ResourceYield, number>> {
  const techSet = new Set(completedTechs);
  const percents: Partial<Record<keyof ResourceYield, number>> = {};

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'empirePercent') continue;
    if (!techSet.has(modifier.techId)) continue;
    const keys = modifier.effect.resource === 'all' ? ALL_RESOURCE_KEYS : [modifier.effect.resource];
    for (const key of keys) {
      percents[key] = (percents[key] ?? 0) + modifier.effect.percent;
    }
  }

  return percents;
}

export function applyEmpireTechPercents(
  yields: ResourceYield,
  percents: Partial<Record<keyof ResourceYield, number>>,
): ResourceYield {
  return {
    food: yields.food * (1 + (percents.food ?? 0) / 100),
    production: yields.production * (1 + (percents.production ?? 0) / 100),
    gold: yields.gold * (1 + (percents.gold ?? 0) / 100),
    science: yields.science * (1 + (percents.science ?? 0) / 100),
  };
}

/** Per-trade-route tech gold; `opts.bothEndpointsCoastal` gates `coastalOnly` entries. */
export function getTradeRouteTechGold(
  route: TradeRoute,
  completedTechs: readonly string[],
  opts: { bothEndpointsCoastal?: boolean } = {},
): number {
  const techSet = new Set(completedTechs);
  let gold = 0;

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'perTradeRoute') continue;
    if (!techSet.has(modifier.techId)) continue;
    if (modifier.effect.foreignOnly && !route.foreignCivId) continue;
    if (modifier.effect.domesticOnly && route.foreignCivId) continue;
    if (modifier.effect.coastalOnly && !opts.bothEndpointsCoastal) continue;
    gold += modifier.effect.gold;
  }

  return gold;
}

/** postal-service: +1 gold per road tile the civ owns, capped at +10. */
export function getRoadTileTechGold(completedTechs: readonly string[], ownedRoadTileCount: number): number {
  if (!completedTechs.includes('postal-service')) return 0;
  const count = Number.isFinite(ownedRoadTileCount) ? Math.max(0, ownedRoadTileCount) : 0;
  return Math.min(10, count);
}

/**
 * Gold per city road-connected to the capital. courier-network (+1),
 * colonial-railways (+2), and transcontinental-rail (+2, requires
 * railway-expansion too) all stack per the MR7 spec — up to +5/connected city.
 */
export function getConnectedCityTechGold(completedTechs: readonly string[], connectedCityCount: number): number {
  const count = Number.isFinite(connectedCityCount) ? Math.max(0, connectedCityCount) : 0;
  let perCity = 0;
  if (completedTechs.includes('courier-network')) perCity += 1;
  if (completedTechs.includes('colonial-railways')) perCity += 2;
  if (completedTechs.includes('transcontinental-rail') && completedTechs.includes('railway-expansion')) perCity += 2;
  // electric-telegraph: +1 per connected city, capped at +8 (own term; other techs uncapped per MR7 spec).
  const telegraphGold = completedTechs.includes('electric-telegraph')
    ? Math.min(8, count) : 0;
  return perCity * count + telegraphGold;
}

/** Flat gold per distinct owned luxury resource (e.g. distillation). */
export function getCivLuxuryTechGold(completedTechs: readonly string[], ownedLuxuryResourceCount: number): number {
  const count = Number.isFinite(ownedLuxuryResourceCount) ? Math.max(0, ownedLuxuryResourceCount) : 0;
  const techSet = new Set(completedTechs);
  let perResource = 0;

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'perLuxuryResource') continue;
    if (!techSet.has(modifier.techId)) continue;
    perResource += modifier.effect.gold;
  }

  return perResource * count;
}

/** Flat civ-total bonus applied once (not per city) — MR6's "empire-wide" texts. */
export function getEmpireFlatTechYields(completedTechs: readonly string[]): ResourceYield {
  const techSet = new Set(completedTechs);
  const total = emptyYield();

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'empireFlat') continue;
    if (!techSet.has(modifier.techId)) continue;
    addYield(total, modifier.effect.yields);
  }

  return total;
}

/** Percent bonus applied to trade-route gold only (distinct from empirePercent's gold key). */
export function getTradeRouteTechGoldPercent(completedTechs: readonly string[]): number {
  const techSet = new Set(completedTechs);
  let percent = 0;

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'tradeRoutePercent') continue;
    if (!techSet.has(modifier.techId)) continue;
    percent += modifier.effect.percent;
  }

  return percent;
}

/** Flat gold per completed legendary wonder the civ owns (e.g. digital-art). */
export function getCivWonderTechGold(completedTechs: readonly string[], completedWonderCount: number): number {
  const count = Number.isFinite(completedWonderCount) ? Math.max(0, completedWonderCount) : 0;
  const techSet = new Set(completedTechs);
  let perWonder = 0;

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'perCompletedLegendaryWonder') continue;
    if (!techSet.has(modifier.techId)) continue;
    perWonder += modifier.effect.gold;
  }

  return perWonder * count;
}

/** Flat gold per distinct peacetime foreign trade-route partner civ (e.g. globalization). */
export function getCivRoutePartnerTechGold(completedTechs: readonly string[], distinctPartnerCivCount: number): number {
  const count = Number.isFinite(distinctPartnerCivCount) ? Math.max(0, distinctPartnerCivCount) : 0;
  const techSet = new Set(completedTechs);
  let perPartner = 0;

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'perRoutePartnerCiv') continue;
    if (!techSet.has(modifier.techId)) continue;
    perPartner += modifier.effect.gold;
  }

  return perPartner * count;
}

/** Tile-terrain tech bonus (e.g. polar-operations tundra/snow) — consumed by tile-yield.queries.ts. */
export function getTerrainTechYieldBonus(terrain: string, completedTechs: readonly string[]): Partial<ResourceYield> {
  const total = emptyYield();

  // Asked for every worked tile, and few modifiers match a terrain: check the tech only for those (#2303).
  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'terrainYield') continue;
    if (!modifier.effect.terrains.includes(terrain as TerrainType)) continue;
    if (!completedTechs.includes(modifier.techId)) continue;
    addYield(total, modifier.effect.yields);
  }

  return total;
}

/** Whether any completed tech converts city science into city food (e.g. `foodFromScience`). */
export function hasFoodFromScienceTech(completedTechs: readonly string[]): boolean {
  if (completedTechs.length === 0) return false;
  const completedSet = new Set(completedTechs);
  return TECH_YIELD_MODIFIERS.some(
    modifier => modifier.effect.kind === 'foodFromScience' && completedSet.has(modifier.techId),
  );
}

/**
 * Exact predicate: can appending `buildingId` to a city that currently has `currentBuildingCount`
 * buildings change any of the specified yield channels in `getCityTechYields`?
 */
export function canBuildingAffectCityTechYields(
  completedTechs: readonly string[],
  buildingId: string,
  currentBuildingCount: number,
  channels: { readonly food?: boolean; readonly production?: boolean; readonly science?: boolean },
): boolean {
  if (completedTechs.length === 0) return false;
  const completedSet = new Set(completedTechs);
  const category = BUILDINGS[buildingId]?.category;
  const nextCount = currentBuildingCount + 1;
  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (!completedSet.has(modifier.techId)) continue;
    const { effect } = modifier;
    if (effect.kind === 'perBuildingId') {
      if (!effect.buildingIds.includes(buildingId)) continue;
      if ((channels.food && (effect.yields.food ?? 0) !== 0)
        || (channels.production && (effect.yields.production ?? 0) !== 0)
        || (channels.science && (effect.yields.science ?? 0) !== 0)) {
        return true;
      }
    } else if (effect.kind === 'perBuildingCategory') {
      if (category !== effect.category) continue;
      if ((channels.food && (effect.yields.food ?? 0) !== 0)
        || (channels.production && (effect.yields.production ?? 0) !== 0)
        || (channels.science && (effect.yields.science ?? 0) !== 0)) {
        return true;
      }
    } else if (effect.kind === 'cityFlatConditional') {
      const relevant = (channels.food && (effect.yields.food ?? 0) !== 0)
        || (channels.production && (effect.yields.production ?? 0) !== 0)
        || (channels.science && (effect.yields.science ?? 0) !== 0);
      if (!relevant) continue;
      if (effect.requiresAnyBuilding?.includes(buildingId)
        || effect.requiresAllBuildings?.includes(buildingId)
        || effect.requiresMissingBuilding?.includes(buildingId)
        || (effect.requiresBuildingCategory != null && category === effect.requiresBuildingCategory)
        || (effect.minBuildings != null && nextCount === effect.minBuildings)) {
        return true;
      }
    }
  }
  return false;
}

/** Building-upkeep multiplier for a city with `buildingCount` buildings (e.g. green-architecture). */
export function getMaintenanceDiscountMultiplier(completedTechs: readonly string[], buildingCount: number): number {
  if (!Number.isFinite(buildingCount)) return 1;
  let multiplier = 1;

  // Asked for every upkeep forecast, and few modifiers are discounts: check the tech only for those (#2303).
  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'maintenanceDiscount') continue;
    if (!completedTechs.includes(modifier.techId)) continue;
    if (buildingCount < modifier.effect.minBuildings) continue;
    multiplier *= modifier.effect.multiplier;
  }

  return multiplier;
}

/** Science bonus granted to the civ's single lowest-science city (e.g. network-governance). Which city gets it is resolved by the caller (turn-manager) since that needs cross-city context. */
export function getLowestCityScienceBonus(completedTechs: readonly string[]): number {
  const techSet = new Set(completedTechs);
  let bonus = 0;

  for (const modifier of TECH_YIELD_MODIFIERS) {
    if (modifier.effect.kind !== 'lowestCityScience') continue;
    if (!techSet.has(modifier.techId)) continue;
    bonus += modifier.effect.science;
  }

  return bonus;
}
