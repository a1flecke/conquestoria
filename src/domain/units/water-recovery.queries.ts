import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { hexKey } from '@/kernel/hex-utils';

export type LandUnitWaterRecovery =
  | { kind: 'none'; destinations: [] }
  | { kind: 'recoverable'; destinations: HexCoord[] }
  | { kind: 'blocked'; destinations: [] };

export const NO_LAND_UNIT_WATER_RECOVERY: LandUnitWaterRecovery = {
  kind: 'none',
  destinations: [],
};

export function getLandUnitWaterRecovery(
  state: GameState,
  unitId: string,
  movementDestinations: readonly HexCoord[],
): LandUnitWaterRecovery {
  const unit = state.units[unitId];
  if (!unit || unit.transportId || unit.airBase || (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0)) || state.civilizations[unit.owner]?.isEliminated) {
    return { kind: 'none', destinations: [] };
  }
  if ((UNIT_DEFINITIONS[unit.type].domain ?? 'land') !== 'land') {
    return { kind: 'none', destinations: [] };
  }
  const currentTerrain = state.map.tiles[hexKey(unit.position)]?.terrain;
  if (currentTerrain !== 'coast' && currentTerrain !== 'ocean') {
    return { kind: 'none', destinations: [] };
  }

  const destinations = movementDestinations.filter(coord => {
    const terrain = state.map.tiles[hexKey(coord)]?.terrain;
    return terrain !== undefined && terrain !== 'coast' && terrain !== 'ocean';
  });
  return destinations.length > 0
    ? { kind: 'recoverable', destinations }
    : { kind: 'blocked', destinations: [] };
}
