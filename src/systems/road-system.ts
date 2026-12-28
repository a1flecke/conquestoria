import type { HexTile } from '@/domain/world';
import { getMovementCostForUnit } from './unit-movement-cost';

const ROAD_BUILD_TURNS = 2;
const ROAD_BUILD_TURNS_FAST = 1; // road_corps national project: "Roads built faster"

export type RoadBlockerReason =
  | 'outside-territory'
  | 'requires-tech'
  | 'already-has-road'
  | 'invalid-terrain'
  | 'city-center'
  | 'none';

export function getRoadBlockerReason(
  tile: HexTile | undefined,
  completedTechs: readonly string[],
  ownerId: string,
  isCityTile = false,
): RoadBlockerReason {
  if (!tile) return 'invalid-terrain';
  if (isCityTile) return 'city-center';
  if (tile.owner !== null && tile.owner !== ownerId) return 'outside-territory';
  if (!completedTechs.includes('road-building')) return 'requires-tech';
  if (tile.hasRoad || (tile.roadTurnsLeft !== undefined && (!Number.isFinite(tile.roadTurnsLeft) || tile.roadTurnsLeft > 0))) {
    return 'already-has-road';
  }
  if (getMovementCostForUnit(tile.terrain, 'land') === Infinity) return 'invalid-terrain';
  return 'none';
}

export function canBuildRoad(
  tile: HexTile | undefined,
  completedTechs: readonly string[],
  ownerId: string,
  isCityTile = false,
): boolean {
  return getRoadBlockerReason(tile, completedTechs, ownerId, isCityTile) === 'none';
}

export function formatRoadBlockerReason(reason: RoadBlockerReason): string {
  switch (reason) {
    case 'outside-territory': return 'Outside your territory';
    case 'requires-tech': return 'Requires Road Building tech';
    case 'already-has-road': return 'Already has a road';
    case 'invalid-terrain': return 'Cannot build a road here';
    case 'city-center': return 'City centers already connect';
    case 'none': return '';
  }
}

export function getRoadBuildTurns(hasRoadCorpsActive: boolean): number {
  return hasRoadCorpsActive ? ROAD_BUILD_TURNS_FAST : ROAD_BUILD_TURNS;
}
