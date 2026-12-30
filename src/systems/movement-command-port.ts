import type { EventBus } from '@/kernel/event-bus';
import type { HexCoord } from '@/kernel/hex';
import { executeUnitMove, type ExecuteUnitMoveResult } from '@/systems/unit-movement-system';

type PortGameState = Parameters<typeof executeUnitMove>[0];

export type MovementPortActor =
  | Readonly<{ kind: 'human'; civId: string }>
  | Readonly<{ kind: 'ai'; civId: string }>
  | Readonly<{ kind: 'automation'; civId: string }>
  | Readonly<{ kind: 'world' }>;

export interface MovementPortMoveRequest {
  readonly actor: MovementPortActor;
  readonly unitId: string;
  readonly to: Readonly<HexCoord>;
  readonly foreignCityEntryId?: string;
  readonly bus?: EventBus;
}

/**
 * Typed dispatch port injected from engine/application layers into Layer-1 domain/systems
 * orchestrators (#2461 M2.2) so standing orders, caravans, and world actors route every
 * movement step through `dispatchCommand` without violating `architecture/layers.mjs`.
 */
export interface MovementCommandPort {
  dispatchMove(state: PortGameState, request: MovementPortMoveRequest): ExecuteUnitMoveResult;
}

export const fallbackMovementCommandPort: MovementCommandPort = {
  dispatchMove(state, request) {
    const coord = { q: request.to.q, r: request.to.r };
    const entry = request.foreignCityEntryId !== undefined ? { foreignCityEntryId: request.foreignCityEntryId } : {};
    switch (request.actor.kind) {
      case 'human':
        return executeUnitMove(state, request.unitId, coord, { actor: 'player', civId: request.actor.civId, bus: request.bus, ...entry });
      case 'ai':
        return executeUnitMove(state, request.unitId, coord, { actor: 'ai', civId: request.actor.civId, bus: request.bus, ...entry });
      case 'automation':
        return executeUnitMove(state, request.unitId, coord, { actor: 'automation', civId: request.actor.civId, bus: request.bus, ...entry });
      case 'world':
        return executeUnitMove(state, request.unitId, coord, { actor: 'world', bus: request.bus });
    }
  },
};
