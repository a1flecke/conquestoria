import { withNotification } from '@/core/notification-log';
import type { GameState } from '@/core/types';
import type { HexTile } from '@/domain/world';
import { getImprovementDisplayName } from '@/domain/resources';
import { appendLegendaryWonderMilitaryFacts } from '@/domain/wonders';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { clearCompletedWorkerTasksForImprovement, clearCompletedWorkerTasksForRoad } from './worker-tasks.turn';

/** Advances improvement and road work by a turn. */
export function processImprovementTurns(state: GameState): CommandOutcome<GameState> {
  const hasActiveWork = (tile: HexTile): boolean => (
    (Number.isFinite(tile.improvementTurnsLeft) && tile.improvementTurnsLeft > 0)
    || (Number.isFinite(tile.roadTurnsLeft ?? 0) && (tile.roadTurnsLeft ?? 0) > 0)
  );
  if (!Object.values(state.map.tiles).some(hasActiveWork)) return { state, events: [] };
  const tiles: Record<string, HexTile> = { ...state.map.tiles };
  const events: PendingEvent[] = [];
  // `next` holds this table from the start: the steps below read each tile as it was just advanced.
  let next: GameState = { ...state, map: { ...state.map, tiles } };
  for (const [key, tile] of Object.entries(tiles)) {
    if (!Number.isFinite(tile.improvementTurnsLeft) || tile.improvementTurnsLeft <= 0) continue;
    const completedTile: HexTile = { ...tile, improvementTurnsLeft: tile.improvementTurnsLeft - 1 };
    tiles[key] = completedTile;
    if (completedTile.improvementTurnsLeft > 0) continue;

    const owner = tile.improvementOwner;
    const label = getImprovementDisplayName(tile.improvement);
    events.push({
      type: 'improvement:completed',
      data: {
        coord: { ...tile.coord },
        type: tile.improvement,
      },
    });
    next = clearCompletedWorkerTasksForImprovement(next, tile.coord);
    const ownerActive = Boolean(owner && !next.civilizations[owner]?.isEliminated);
    if (ownerActive && owner && completedTile.improvement === 'fort') {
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
      if (ownerActive) {
        next = withNotification(next, owner, {
          message: `${label} completed!`,
          type: 'success',
          turn: next.turn,
          target: {
            kind: 'map',
            coord: { ...completedTile.coord },
            label,
          },
        }).state;
      }
      tiles[key] = { ...completedTile, improvementOwner: undefined };
    }
  }

  for (const [key, tile] of Object.entries(tiles)) {
    const rawRoadTurns = tile.roadTurnsLeft ?? 0;
    if (!Number.isFinite(rawRoadTurns) || rawRoadTurns <= 0) continue;
    const roadTurnsLeft = rawRoadTurns - 1;
    if (roadTurnsLeft > 0) {
      tiles[key] = { ...tile, roadTurnsLeft };
      continue;
    }

    const roadOwner = tile.roadOwner;
    const completedTile: HexTile = { ...tile, roadTurnsLeft, hasRoad: true };
    tiles[key] = completedTile;
    events.push({ type: 'road:completed', data: { coord: { ...tile.coord } } });
    next = clearCompletedWorkerTasksForRoad(next, tile.coord);
    if (roadOwner) {
      if (!next.civilizations[roadOwner]?.isEliminated) {
        next = withNotification(next, roadOwner, {
          message: 'Road completed!',
          type: 'success',
          turn: next.turn,
          target: {
            kind: 'map',
            coord: { ...completedTile.coord },
            label: 'Road',
          },
        }).state;
      }
      tiles[key] = { ...completedTile, roadOwner: undefined };
    }
  }
  return { state: next, events };
}
