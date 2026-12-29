import type { ResourceType, ResourceYield } from '@/core/types/resources';
import type { CivBonusEffect } from '@/domain/civs';
import { BUILDINGS } from '@/domain/production';
import { RESOURCE_DEFINITIONS, type ResourceEffect } from '@/domain/resources';
import type { GameMap } from '@/domain/world';
import { hexKey } from '@/kernel/hex-utils';
import { canonicalizeCityCoord } from './city-coords.queries';
import type { City } from './city.types';
import { type CityTechYieldContext, getCityTechYields } from './tech-yields.queries';
import { getTileYield } from './tile-yield.queries';

export interface WorkedResourceEffect {
  resource: ResourceType;
  effect: ResourceEffect;
  coord: { q: number; r: number };
}

/**
 * #1507 MR10: non-happiness resource effects belong to the city that actually works the tile.
 * The city center is always worked; every other tile needs its completed required improvement.
 * Happiness remains a separate, explicitly empire-wide access effect.
 */
/**
 * The tiles a city actually works besides its centre: its worked list, capped at its population.
 * Population can fall (plague, a levy) without the list being trimmed, so every yield that comes
 * from a worked tile must read this, not `city.workedTiles`.
 */
function getEffectivelyWorkedTiles(city: City, map: GameMap): Array<{ q: number; r: number }> {
  const centerKey = hexKey(canonicalizeCityCoord(city.position, map));
  return (city.workedTiles)
    .map(coord => canonicalizeCityCoord(coord, map))
    .filter(coord => hexKey(coord) !== centerKey)
    .slice(0, city.population);
}

export function getCityWorkedResourceEffects(
  city: City,
  map: GameMap,
  completedTechs: readonly string[] = [],
): WorkedResourceEffect[] {
  const center = canonicalizeCityCoord(city.position, map);
  const centerKey = hexKey(center);
  const coords = new Map<string, { q: number; r: number }>();
  coords.set(centerKey, center);
  for (const coord of getEffectivelyWorkedTiles(city, map)) {
    coords.set(hexKey(coord), coord);
  }

  const effects: WorkedResourceEffect[] = [];
  for (const [key, coord] of coords) {
    const tile = map.tiles[key];
    if (!tile?.resource) continue;
    const definition = RESOURCE_DEFINITIONS.find(candidate => candidate.id === tile.resource);
    if (!definition?.effect || definition.effect.type === 'happiness') continue;
    if (!completedTechs.includes(definition.tech)) continue;
    const isCenter = key === centerKey;
    if (!isCenter && (tile.improvement !== definition.requiredImprovement || tile.improvementTurnsLeft !== 0)) {
      continue;
    }
    effects.push({ resource: definition.id, effect: definition.effect, coord });
  }
  return effects;
}

/**
 * The part of a city's yields its land gives: the center, the worked tiles, their resources and the civilization's
 * terrain bonuses. No building changes it, so a forecast that only adds a building can reuse it (#2303).
 */
export function calculateCityLandYields(
  city: City,
  map: GameMap,
  bonusEffect?: CivBonusEffect,
  completedTechs: readonly string[] = [],
  currentTurn?: number,
): ResourceYield {
  const yields: ResourceYield = { food: 0, production: 0, gold: 0, science: 0 };

  // Base yield from city center
  yields.food += 1;
  yields.production += 1;
  yields.gold += 1;
  yields.science += 1;

  // Yields from explicitly worked citizen tiles. The city center is always base yield only.
  const workedTiles = getEffectivelyWorkedTiles(city, map);
  for (const coord of workedTiles) {
    const tile = map.tiles[hexKey(coord)];
    if (!tile) continue;

    const tileYield = getTileYield(tile, map, coord, { completedTechs, currentTurn });
    yields.food += tileYield.food;
    yields.production += tileYield.production;
    yields.gold += tileYield.gold;
    yields.science += tileYield.science;
  }

  // Native worked-tile resource effects. Access alone never grants these to another city.
  for (const worked of getCityWorkedResourceEffects(city, map, completedTechs)) {
    switch (worked.effect.type) {
      case 'gold': yields.gold += worked.effect.amount; break;
      case 'production': yields.production += worked.effect.amount; break;
      case 'food': yields.food += worked.effect.amount; break;
      case 'science': yields.science += worked.effect.amount; break;
      case 'happiness': break;
    }
  }

  // Russia tundra bonus
  if (bonusEffect?.type === 'tundra_bonus') {
    for (const coord of workedTiles) {
      const tile = map.tiles[hexKey(coord)];
      if (tile && (tile.terrain === 'tundra' || tile.terrain === 'snow')) {
        yields.food += bonusEffect.foodBonus;
        yields.production += bonusEffect.productionBonus;
      }
    }
  }

  if (bonusEffect?.type === 'coastal_science') {
    for (const coord of workedTiles) {
      const tile = map.tiles[hexKey(coord)];
      if (tile?.terrain === 'coast') {
        yields.science += bonusEffect.coastalScienceBonus;
      }
    }
  }

  if (bonusEffect?.type === 'forest_guardians') {
    for (const coord of workedTiles) {
      const tile = map.tiles[hexKey(coord)];
      if (tile?.terrain === 'forest') {
        yields.food += bonusEffect.forestYieldBonus;
      }
    }
  }

  // Shire food bonus
  if (bonusEffect?.type === 'peaceful_growth') {
    yields.food += bonusEffect.foodBonus;
  }

  return yields;
}

/** A city's whole yields: what its land gives (`calculateCityLandYields`), then what stands in it and what is known. */
export function addCityStructureYields(
  land: Readonly<ResourceYield>,
  city: City,
  map: GameMap,
  bonusEffect?: CivBonusEffect,
  completedTechs: readonly string[] = [],
  techYieldContext: CityTechYieldContext = {},
): ResourceYield {
  const yields: ResourceYield = { ...land };

  // Building yields. A fuel-backed building uses its declared fallback when this round's allocation
  // could not fund it; the building itself remains intact.
  const fuelFallback = new Set(city.fuelFallbackBuildingIds ?? []);
  for (const buildingId of city.buildings) {
    const building = BUILDINGS[buildingId];
    if (!building || building.nationalProject) continue;
    const yieldsForBuilding = fuelFallback.has(buildingId) && building.fuelDemand
      ? { ...building.yields, ...building.fuelDemand.fallbackYields }
      : building.yields;
    yields.food += yieldsForBuilding.food;
    yields.production += yieldsForBuilding.production;
    yields.gold += yieldsForBuilding.gold;
    yields.science += yieldsForBuilding.science;
  }

  // Tech-driven economy modifiers (cityFlat/conditional/perBuilding/perPopulation/perImprovement)
  const techYields = getCityTechYields(city, map, completedTechs, techYieldContext).total;
  yields.food += techYields.food;
  yields.production += techYields.production;
  yields.gold += techYields.gold;
  yields.science += techYields.science;

  // genomics: +1 food per 3 science this city generates per turn, evaluated on the pre-empire-percent
  // total (this function's own science output, before turn-manager applies civ-wide percent bonuses).
  if (completedTechs.includes('genomics')) {
    yields.food += Math.floor(yields.science / 3);
  }

  // Germany "Industrial Powerhouse" (#1692 A11): a percentage of the city's whole production, applied last.
  if (bonusEffect?.type === 'industrial_efficiency') {
    yields.production = Math.round(yields.production * (1 + bonusEffect.productionBonus));
  }

  return yields;
}

export function calculateCityYields(
  city: City,
  map: GameMap,
  bonusEffect?: CivBonusEffect,
  completedTechs: readonly string[] = [],
  techYieldContext: CityTechYieldContext = {},
  currentTurn?: number,
): ResourceYield {
  const land = calculateCityLandYields(city, map, bonusEffect, completedTechs, currentTurn);
  return addCityStructureYields(land, city, map, bonusEffect, completedTechs, techYieldContext);
}
