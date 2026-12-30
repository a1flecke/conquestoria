import type { GameState, HexCoord } from '@/core/types';
import { dispatchEngineMove } from '@/engine/commands';
import type {
  ExecuteUnitMoveOptions,
  ExecuteUnitMoveResult,
} from '@/systems/unit-movement-system';

export function confirmBusyWorkerMove(
  state: GameState,
  unitId: string,
  to: HexCoord,
  options: ExecuteUnitMoveOptions,
): ExecuteUnitMoveResult & { state: GameState } {
  const actor = options.actor === 'world'
    ? { kind: 'world' as const }
    : {
        kind: options.actor === 'ai' || options.actor === 'automation' ? options.actor : 'human' as const,
        civId: options.civId,
      };
  const result = dispatchEngineMove(state, {
    actor,
    unitId,
    to,
    abandonWorkerTask: true,
    bus: options.bus,
    ...(options.actor !== 'world' && options.foreignCityEntryId !== undefined
      ? { foreignCityEntryId: options.foreignCityEntryId }
      : {}),
  });
  if (!result.ok) return { ...result, state };
  return { ...result, state: result.state };
}
