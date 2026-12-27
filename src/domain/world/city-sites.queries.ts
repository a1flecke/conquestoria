import type { TerrainType } from './world.types';

/** The fewest hexes between two city centres. */
export const MIN_CITY_CENTER_DISTANCE = 4;

/**
 * May a city centre stand on this terrain? The single definition of that rule.
 * Imported by the AI's fog-bounded expansion-site belief layer
 * (`src/engine/ai/ai-expansion-sites.ts`) so belief and legality cannot drift apart.
 */
export function isCityCenterTerrain(terrain: TerrainType): boolean {
  return terrain !== 'ocean' && terrain !== 'coast' && terrain !== 'mountain';
}
