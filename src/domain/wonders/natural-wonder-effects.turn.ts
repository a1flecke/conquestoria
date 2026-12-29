import type { WorkingState } from '@/core/working-state';
import { getWonderDefinition, type HexTile } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';

interface EruptionResult {
  wonderId: string;
  position: HexCoord;
  tilesAffected: HexCoord[];
}

export function processWonderEffects(state: WorkingState, rng: () => number): EruptionResult[] {
  const eruptions: EruptionResult[] = [];
  const effectRng = rng;

  for (const tile of Object.values(state.map.tiles)) {
    if (!tile.wonder) continue;
    const wonder = getWonderDefinition(tile.wonder);
    if (!wonder) continue;

    switch (wonder.effect.type) {
      case 'healing': {
        const { hpPerTurn } = wonder.effect;
        const healed = Object.values(state.units)
          .filter(unit => !unit.transportId
            && !unit.airBase
            && Number.isFinite(unit.health)
            && unit.health > 0
            && !state.civilizations[unit.owner]?.isEliminated
            && hexKey(unit.position) === hexKey(tile.coord)
            && unit.health < 100)
          .map(unit => [unit.id, { ...unit, health: Math.min(100, unit.health + hpPerTurn) }] as const);
        if (healed.length > 0) state.units = { ...state.units, ...Object.fromEntries(healed) };
        break;
      }
      case 'eruption': {
        if (effectRng() < wonder.effect.chance) {
          const affected: HexCoord[] = [];
          const destroyed: Record<string, HexTile> = {};
          const neighbors = mapNeighbors(state.map, tile.coord);
          for (const n of neighbors) {
            const nTile = state.map.tiles[hexKey(n)];
            if (nTile && nTile.improvement !== 'none') {
              destroyed[hexKey(n)] = { ...nTile, improvement: 'none', improvementTurnsLeft: 0, improvementOwner: undefined };
              affected.push(n);
            }
          }
          if (affected.length > 0) {
            state.map = { ...state.map, tiles: { ...state.map.tiles, ...destroyed } };
            eruptions.push({ wonderId: tile.wonder, position: tile.coord, tilesAffected: affected });
          }
        }
        break;
      }
      // Read-only effects are applied where they are read (tile yields, combat, visibility).
      case 'vision':
      case 'combat_bonus':
      case 'adjacent_yield_bonus':
      case 'none':
        break;
    }
  }

  return eruptions;
}
