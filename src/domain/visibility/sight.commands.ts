import type { GameMap, Unit } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { VisibilityMap, VisibilityState } from './visibility.types';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getWonderVisionBonus } from '@/domain/world';
import { hexKey } from '@/kernel/hex-utils';
import type { Draft } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
import { getTerrainVisionBonus } from './sight.queries';
import { canonicalVisibilityCoord, getVisibilityRange } from './visibility-map.queries';

export function createVisibilityMap(): Draft<VisibilityMap> {
  return { tiles: {}, lastSeen: {} };
}

const CITY_VISION_RANGE = 2;

/** What `updateVisibility` returns. */
export interface VisibilityUpdate {
  visibility: VisibilityMap;
  /** Tiles that were unexplored and are now visible. */
  newlyRevealed: HexCoord[];
  /**
   * #1934: every key `visibility.tiles` holds as `'visible'`, once each, in the order they were revealed. The update
   * downgrades every earlier `'visible'` to `'fog'`, so these are exactly the tiles this update revealed.
   */
  visibleKeys: readonly string[];
}

/**
 * Recalculates visibility for a player based on their units and cities.
 * Pure: returns a new `VisibilityMap` plus newly revealed tiles (were
 * unexplored, now visible); the input map is never mutated.
 */
export function updateVisibility(
  vis: VisibilityMap,
  units: readonly Unit[],
  map: GameMap,
  cityPositions: HexCoord[] = [],
  getVisionBonus?: (unit: Unit) => number,
  getCityVisionBonus?: (cityPosition: HexCoord) => number,
): VisibilityUpdate {
  // Downgrade all 'visible' to 'fog' into a fresh tiles object.
  const tiles: Record<string, VisibilityState> = {};
  for (const key of Object.keys(vis.tiles)) {
    tiles[key] = vis.tiles[key] === 'visible' ? 'fog' : requireIndex(vis.tiles, key);
  }
  const nextVis: VisibilityMap = { ...vis, tiles };

  const newlyRevealed: HexCoord[] = [];
  const visibleKeys: string[] = [];

  const revealTile = (coord: HexCoord) => {
    const canonical = canonicalVisibilityCoord(coord, map);
    const key = hexKey(canonical);
    if (!map.tiles[key]) return; // off map

    const prev = tiles[key];
    if (prev === 'visible') return;
    tiles[key] = 'visible';
    visibleKeys.push(key);
    if (!prev || prev === 'unexplored') {
      newlyRevealed.push(canonical);
    }
  };

  // Reveal around each unit
  for (const unit of units) {
    if (unit.airBase || unit.transportId || (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))) continue;
    const def = UNIT_DEFINITIONS[unit.type];
    const visionRange = def.visionRange;

    // Check if unit is on elevated terrain for bonus
    const unitPosition = canonicalVisibilityCoord(unit.position, map);
    const unitTile = map.tiles[hexKey(unitPosition)];
    const bonus = unitTile ? getTerrainVisionBonus(unitTile.terrain) : 0;
    const wonderBonus = unitTile?.wonder ? getWonderVisionBonus(unitTile.wonder) : 0;
    const techBonus = getVisionBonus ? getVisionBonus(unit) : 0;

    const visible = getVisibilityRange(unitPosition, visionRange + bonus + wonderBonus + techBonus, map);
    for (const coord of visible) {
      revealTile(coord);
    }
  }

  // Reveal around each city (vision range 2)
  for (const cityPos of cityPositions) {
    const visible = getVisibilityRange(
      canonicalVisibilityCoord(cityPos, map),
      CITY_VISION_RANGE + (getCityVisionBonus ? getCityVisionBonus(cityPos) : 0),
      map,
    );
    for (const coord of visible) {
      revealTile(coord);
    }
  }

  return { visibility: nextVis, newlyRevealed, visibleKeys };
}
