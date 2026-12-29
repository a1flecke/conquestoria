import type { GameState } from '@/core/types';
import { resolveCivDefinition } from '@/domain/civs';
import { BUILDINGS } from '@/domain/production';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapHexesInRange } from '@/kernel/hex-utils';
import { cityDistance } from './city-coords.queries';
import type { City } from './city.types';

export type TerritoryRecalculationReason =
  | 'founding'
  | 'capture'
  | 'raze'
  | 'city-loss'
  | 'turn'
  | 'load';

export interface TerritoryClaim {
  cityId: string;
  civId: string;
  coord: HexCoord;
  radiusBand: number;
  pressure: number;
  reason: TerritoryRecalculationReason;
}

export function canClaimTile(tile: GameState['map']['tiles'][string] | undefined): boolean {
  // Ocean is normally unclaimable, but a tile bearing a natural wonder (e.g. eternal_storm)
  // must be claimable regardless of terrain — otherwise its yield can never be earned.
  return Boolean(tile && (tile.terrain !== 'ocean' || tile.wonder != null));
}

const CULTURE_BUILDING_IDS = new Set(
  Object.values(BUILDINGS)
    .filter(building => building.category === 'culture')
    .map(building => building.id),
);

/**
 * Is this tile held by its owner's resource outpost (finished or under construction)? Only a living major
 * civilization holds one: an eliminated civ's outpost tile is released, since its ownership came from no city.
 */
export function isTileHeldByResourceOutpost(
  state: Pick<GameState, 'civilizations'>,
  tile: GameState['map']['tiles'][string],
  owner: string | null,
): boolean {
  if (!owner || tile.improvement !== 'resource_outpost') return false;
  const civ = state.civilizations[owner];
  return civ !== undefined && !civ.isEliminated;
}

function countCultureBuildings(city: City): number {
  return city.buildings.filter(id => CULTURE_BUILDING_IDS.has(id)).length;
}

export function getCulturalTerritoryRadius(city: City): number {
  const safePop = Number.isFinite(city.population) ? city.population : 0;
  const cultureBuildings = countCultureBuildings(city);
  if (safePop >= 4) return 3;
  if (city.maturity === 'town' || city.maturity === 'city' || city.maturity === 'metropolis') return 3;
  if (safePop >= 3 && cultureBuildings >= 1) return 3;
  if (cultureBuildings >= 2) return 3;
  return 2;
}

function getBaseTerritoryRadius(city: City): number {
  return getCulturalTerritoryRadius(city);
}

export const TERRITORY_PRESSURE_BALANCE = {
  basePressure: 6,
  softTrimMargin: 2,
  cultureBuildingCap: 3,
  likelyToFlipProgress: 8,
  frontierFlipProgress: 10,
  maturityBonus: {
    outpost: 0,
    village: 1,
    town: 2,
    city: 3,
    metropolis: 4,
  } satisfies Record<City['maturity'], number>,
} as const;

export function calculateCityPressureForTile(state: GameState, city: City, coord: HexCoord): number {
  // #593 MR6: +1 if the city follows its own civ's faith, +2 more (so +3 total) if
  // that civ's religion boon is Fervor. No bonus for a city following a FOREIGN faith --
  // that's the loyalty-flip liability, not a territory asset, for the current owner.
  let faithBonus = 0;
  const faith = state.cityFaith?.[city.id];
  if (faith) {
    const religion = state.religions?.[faith.religionId];
    if (religion && religion.ownerCivId === city.owner) {
      faithBonus += 1;
      if (religion.boon === 'fervor') faithBonus += 2;
    }
  }
  const safePop = Number.isFinite(city.population) ? city.population : 0;
  return TERRITORY_PRESSURE_BALANCE.basePressure
    + TERRITORY_PRESSURE_BALANCE.maturityBonus[city.maturity]
    + Math.floor(safePop / 2)
    + Math.min(TERRITORY_PRESSURE_BALANCE.cultureBuildingCap, countCultureBuildings(city))
    + faithBonus
    + getCulturePressureBonus(state, city) * CULTURE_PRESSURE_PER_BONUS_POINT
    - cityDistance(city.position, coord, state.map);
}

/** Pressure added per point of France's `culture_pressure.radiusBonus` (#1692 A10). */
const CULTURE_PRESSURE_PER_BONUS_POINT = 2;

function getCulturePressureBonus(state: GameState, city: City): number {
  const bonus = resolveCivDefinition(state, state.civilizations[city.owner]?.civType ?? '')?.bonusEffect;
  return bonus?.type === 'culture_pressure' ? bonus.radiusBonus : 0;
}

/**
 * The radius a city claims. France "City of Light" (#1692 A10) reaches the wide border as soon as a city has two
 * citizens instead of waiting for the usual growth, maturity or culture buildings, and presses harder on every
 * contested tile. The maximum radius is unchanged for everyone.
 */
export function getTerritoryRadiusForCity(state: GameState, city: City): number {
  const base = getBaseTerritoryRadius(city);
  if (base >= MAX_CULTURAL_TERRITORY_RADIUS) return base;
  const safePop = Number.isFinite(city.population) ? city.population : 0;
  return getCulturePressureBonus(state, city) > 0 && safePop >= 2 ? MAX_CULTURAL_TERRITORY_RADIUS : base;
}

export const MAX_CULTURAL_TERRITORY_RADIUS = 3;

/**
 * The inputs every city's territory claims read from the city: its owner, centre, reach and pressure at its centre
 * (pressure elsewhere is that less the distance). A round phase that runs after the round's territory pass compares
 * this before and after its work, and re-settles the borders when it changed (#1985).
 */
export function getCityTerritoryClaimInputs(state: GameState): string {
  return Object.values(state.cities)
    .map(city => [city.id, city.owner, hexKey(city.position), getTerritoryRadiusForCity(state, city),
      calculateCityPressureForTile(state, city, city.position)].join(':'))
    .sort()
    .join('|');
}

export function generateTerritoryClaimsForCity(
  state: GameState,
  city: City,
  reason: TerritoryRecalculationReason,
): TerritoryClaim[] {
  const claims: TerritoryClaim[] = [];
  for (const coord of mapHexesInRange(state.map, city.position, getTerritoryRadiusForCity(state, city))) {
    const tile = state.map.tiles[hexKey(coord)];
    if (!canClaimTile(tile)) continue;
    claims.push({
      cityId: city.id,
      civId: city.owner,
      coord,
      radiusBand: cityDistance(city.position, coord, state.map),
      pressure: calculateCityPressureForTile(state, city, coord),
      reason,
    });
  }
  return claims;
}
