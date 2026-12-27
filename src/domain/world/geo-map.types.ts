import type { TerrainType } from './world.types';

export type GeoTile = {
  q: number;
  r: number;
  terrain: TerrainType;
  resource: string | null;
};
