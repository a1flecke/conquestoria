import type { TerrainType } from '@/core/types';
import type { UnitType } from '@/core/types/unit-type';

export interface BeastHabitat {
  /** A lair may only be placed on these. */
  habitatTerrains: readonly TerrainType[];
  /** Hidden on habitat terrain unless a viewer unit is adjacent. */
  concealedInHabitat?: boolean;
}

export const BEAST_HABITATS = {
  beast_boar: { habitatTerrains: ['forest'] },
  beast_wolf: { habitatTerrains: ['tundra', 'snow'] },
  beast_basilisk: { habitatTerrains: ['jungle'], concealedInHabitat: true },
  beast_sea_serpent: { habitatTerrains: ['ocean'] },
  beast_wurm: { habitatTerrains: ['desert'], concealedInHabitat: true },
  beast_roc: { habitatTerrains: ['mountain'] },
  beast_hydra: { habitatTerrains: ['swamp'] },
  beast_dragon: { habitatTerrains: ['volcanic'] },
} as const satisfies Partial<Record<UnitType, BeastHabitat>>;

export type BeastUnitType = keyof typeof BEAST_HABITATS;

export function getBeastHabitat(type: UnitType): BeastHabitat | undefined {
  return Object.hasOwn(BEAST_HABITATS, type) ? BEAST_HABITATS[type as BeastUnitType] : undefined;
}
