import { createNeutralCityProductionMaterials } from '@/core/types/commerce';
import { getFoundingBonusFood } from '@/domain/research';
import type { GameMap } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapHexesInRange, wrapHexCoord } from '@/kernel/hex-utils';
import type { IdCounters } from '@/kernel/ids';
import type { Draft } from '@/kernel/immutability';
import { drawNextCityName } from './city-names.queries';
import type { City } from './city.types';
import { INITIAL_CITY_FOCUS, INITIAL_CITY_MATURITY } from './maturity.catalog';

export interface FoundCityOptions {
  civType?: string;
  namingPool?: string[];
  usedNames?: Set<string>;
  civName?: string;
  completedTechs?: readonly string[];
  foundingProductionBonus?: number;
}

export function foundCity(owner: string, position: HexCoord, map: GameMap, counters: Draft<IdCounters>, options: FoundCityOptions = {}): Draft<City> {
  const canonicalPosition = map.wrapsHorizontally ? wrapHexCoord(position, map.width) : { ...position };
  const name = drawNextCityName(options.civType ?? owner, options.usedNames ?? new Set<string>(), {
    namingPool: options.namingPool,
    civName: options.civName,
  });

  // Claim nearby land tiles (radius 1)
  const ownedTileMap = new Map<string, HexCoord>();
  const nearby = mapHexesInRange(map, canonicalPosition, 1);
  for (const canonical of nearby) {
    const tile = map.tiles[hexKey(canonical)];
    if (tile && tile.terrain !== 'ocean' && tile.terrain !== 'mountain') {
      ownedTileMap.set(hexKey(canonical), { ...canonical });
    }
  }
  const ownedTiles = Array.from(ownedTileMap.values());
  const foundingBonusFood = getFoundingBonusFood(options.completedTechs ?? []);

  return {
    id: `city-${counters.nextCityId++}`,
    name,
    owner,
    position: canonicalPosition,
    population: 1,
    food: foundingBonusFood,
    foodNeeded: 15,
    buildings: [],
    productionQueue: [],
    productionProgress: options.foundingProductionBonus ?? 0,
    productionMaterials: createNeutralCityProductionMaterials(),
    ownedTiles,
    workedTiles: [],
    focus: INITIAL_CITY_FOCUS,
    maturity: INITIAL_CITY_MATURITY,
    unrestLevel: 0,
    unrestTurns: 0,
    spyUnrestBonus: 0,
    idleProduction: null,
  };
}
