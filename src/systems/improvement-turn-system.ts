import type { EventBus } from '@/core/event-bus';
import { appendNotification } from '@/core/notification-log';
import type { GameState, HexTile } from '@/core/types';
import { getImprovementDisplayName } from '@/systems/improvement-system';
import {
  clearCompletedWorkerTasksForImprovement,
  clearCompletedWorkerTasksForRoad,
} from '@/systems/worker-action-system';
import { appendLegendaryWonderMilitaryFacts } from '@/systems/legendary-wonder-history';
import { hexKey } from '@/systems/hex-utils';

/**
 * Advances improvement and road work by a turn. Works on a copy of `state`, unless the caller passes `ownsInput`:
 * a completed round's own working copy, which nobody else reads, is then updated in place (#1934).
 */
export function processImprovementTurns(
  state: GameState,
  bus: EventBus,
  options: { readonly ownsInput?: boolean } = {},
): GameState {
  let next = options.ownsInput ? state : structuredClone(state);
  if (!Object.values(next.map.tiles).some(tile => tile.improvementTurnsLeft > 0 || (tile.roadTurnsLeft ?? 0) > 0)) return next;
  // The round's own tile table: a tile whose work advances is replaced in it, so nothing else that holds the tile changes.
  const tiles: Record<string, HexTile> = { ...next.map.tiles };
  next.map = { ...next.map, tiles };
  for (const [key, tile] of Object.entries(tiles)) {
    if (tile.improvementTurnsLeft <= 0) continue;
    const completedTile: HexTile = { ...tile, improvementTurnsLeft: tile.improvementTurnsLeft - 1 };
    tiles[key] = completedTile;
    if (completedTile.improvementTurnsLeft > 0) continue;

    const owner = tile.improvementOwner;
    const label = getImprovementDisplayName(tile.improvement);
    bus.emit('improvement:completed', {
      coord: { ...tile.coord },
      type: tile.improvement,
    });
    next = clearCompletedWorkerTasksForImprovement(next, tile.coord);
    if (owner && completedTile.improvement === 'fort') {
      const city = Object.values(next.cities).find(candidate =>
        candidate.owner === owner
        && candidate.ownedTiles.some(coord => hexKey(coord) === hexKey(completedTile.coord)),
      );
      if (city) {
        next = appendLegendaryWonderMilitaryFacts(next, [{
          id: `fort-completed:${next.turn}:${owner}:${completedTile.coord.q},${completedTile.coord.r}`,
          kind: 'fort-completed',
          civId: owner,
          cityId: city.id,
          position: { ...completedTile.coord },
          turn: next.turn,
        }]);
      }
    }
    if (owner) {
      appendNotification(next, owner, {
        message: `${label} completed!`,
        type: 'success',
        turn: next.turn,
        target: {
          kind: 'map',
          coord: { ...completedTile.coord },
          label,
        },
      });
      tiles[key] = { ...completedTile, improvementOwner: undefined };
    }
  }

  for (const [key, tile] of Object.entries(tiles)) {
    if ((tile.roadTurnsLeft ?? 0) <= 0) continue;
    const roadTurnsLeft = (tile.roadTurnsLeft ?? 0) - 1;
    if (roadTurnsLeft > 0) {
      tiles[key] = { ...tile, roadTurnsLeft };
      continue;
    }

    const roadOwner = tile.roadOwner;
    const completedTile: HexTile = { ...tile, roadTurnsLeft, hasRoad: true };
    tiles[key] = completedTile;
    bus.emit('road:completed', { coord: { ...tile.coord } });
    next = clearCompletedWorkerTasksForRoad(next, tile.coord);
    if (roadOwner) {
      appendNotification(next, roadOwner, {
        message: 'Road completed!',
        type: 'success',
        turn: next.turn,
        target: {
          kind: 'map',
          coord: { ...completedTile.coord },
          label: 'Road',
        },
      });
      tiles[key] = { ...completedTile, roadOwner: undefined };
    }
  }
  return next;
}
