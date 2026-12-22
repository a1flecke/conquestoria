/** Where each civilization starts on the real-world maps: a catalog lookup, not map generation (#2056). */
import type { HexCoord } from '@/core/types/hex';
import { EARTH_START_POSITIONS } from './earth-start-anchors';
import type { GeographicMapScript } from './geo-map-data';
import { NEW_WORLD_START_POSITIONS } from './new-world-start-anchors';
import { OLD_WORLD_START_POSITIONS } from './old-world-start-anchors';

const GEO_START_TABLES: Record<GeographicMapScript, Record<'small' | 'medium' | 'large', Record<string, HexCoord>>> = {
  earth: EARTH_START_POSITIONS,
  'old-world': OLD_WORLD_START_POSITIONS,
  'new-world': NEW_WORLD_START_POSITIONS,
};

export function getGeographicStartAnchor(
  mapScript: GeographicMapScript,
  size: 'small' | 'medium' | 'large',
  civilizationTypeId: string,
): HexCoord | null {
  const anchor = GEO_START_TABLES[mapScript][size][civilizationTypeId];
  return anchor ? { ...anchor } : null;
}
