import type { GameState } from '@/core/types';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import { executeUnitMove, type ExecuteUnitMoveOptions } from '@/systems/unit-movement-system';
import type {
  CommandActor,
  CommandRejectionReason,
  CommandResult,
  GameCommand,
  MoveUnitCommand,
  MoveUnitOutcome,
} from './types';
import { validateGameCommand } from './validators';

function rejectCommand(
  state: GameState,
  reason: CommandRejectionReason,
  extras?: {
    readonly detail?: string;
    readonly movementRejection?: Extract<CommandResult, { ok: false }>['movementRejection'];
  },
): Extract<CommandResult, { ok: false }> {
  return {
    ok: false,
    reason,
    state,
    commandSequence: state.commandSequence ?? 0,
    events: [],
    ...(extras?.detail !== undefined ? { detail: extras.detail } : {}),
    ...(extras?.movementRejection !== undefined ? { movementRejection: extras.movementRejection } : {}),
  };
}

function toMoveOptions(
  actor: CommandActor,
  eventBuffer: GameEventBuffer,
  foreignCityEntryId: string | undefined,
): ExecuteUnitMoveOptions {
  const entryOption = foreignCityEntryId !== undefined ? { foreignCityEntryId } : {};
  switch (actor.kind) {
    case 'human':
      return { actor: 'player', civId: actor.civId, bus: eventBuffer, ...entryOption };
    case 'ai':
      return { actor: 'ai', civId: actor.civId, bus: eventBuffer, ...entryOption };
    case 'automation':
      return { actor: 'automation', civId: actor.civId, bus: eventBuffer, ...entryOption };
    case 'world':
      return { actor: 'world', bus: eventBuffer, ...entryOption };
  }
}

function reduceMoveUnit(state: GameState, command: MoveUnitCommand): CommandResult<MoveUnitOutcome> {
  const eventBuffer = new GameEventBuffer();
  const moveOptions = toMoveOptions(command.actor, eventBuffer, command.foreignCityEntryId);
  const moveResult = executeUnitMove(
    state,
    command.unitId,
    { q: command.to.q, r: command.to.r },
    moveOptions,
  );
  if (!moveResult.ok) {
    eventBuffer.discard();
    return rejectCommand(state, 'illegal-move', {
      detail: moveResult.message,
      movementRejection: moveResult,
    });
  }

  const nextSequence = (state.commandSequence ?? 0) + 1;
  const nextState: GameState = {
    ...moveResult.state,
    commandSequence: nextSequence,
  };
  const events = eventBuffer.drain();
  const outcome: MoveUnitOutcome = {
    kind: 'unit:move',
    unitId: command.unitId,
    from: { q: moveResult.from.q, r: moveResult.from.r },
    to: { q: moveResult.to.q, r: moveResult.to.r },
    path: moveResult.path.map(coord => ({ q: coord.q, r: coord.r })),
    revealedTiles: moveResult.revealedTiles.map(coord => ({ q: coord.q, r: coord.r })),
    discoveredWonders: moveResult.discoveredWonders.map(discovery => ({
      wonderId: discovery.wonderId,
      position: { q: discovery.position.q, r: discovery.position.r },
      isFirstDiscoverer: discovery.isFirstDiscoverer,
    })),
    ...(moveResult.villageOutcome !== undefined
      ? {
          villageOutcome: {
            outcome: moveResult.villageOutcome.outcome,
            message: moveResult.villageOutcome.message,
            position: { q: moveResult.villageOutcome.position.q, r: moveResult.villageOutcome.position.r },
          },
        }
      : {}),
    ...(moveResult.stopReason !== undefined ? { stopReason: moveResult.stopReason } : {}),
  };

  return {
    ok: true,
    state: nextState,
    commandSequence: nextSequence,
    events,
    outcome,
  };
}

const COMMAND_HANDLERS: {
  readonly [K in GameCommand['type']]: (
    state: GameState,
    command: Extract<GameCommand, { type: K }>,
  ) => CommandResult;
} = {
  'unit:move': reduceMoveUnit,
};

/**
 * Pure, synchronous, deterministic command reducer (#2460 M2.1).
 *
 * Validates structural shape, revision, and canonical authority before delegating
 * to the canonical gameplay rule. On rejection returns the exact original `state`,
 * unchanged `commandSequence`/RNG, and zero events. On acceptance increments
 * `commandSequence` exactly once and returns ordered plain `DomainEvent` records
 * without touching subscribers, DOM, timers, or audio.
 */
export function dispatchCommand(state: GameState, command: GameCommand): CommandResult {
  const validated = validateGameCommand(state, command);
  if (!validated.ok) {
    return rejectCommand(state, validated.reason, { detail: validated.detail });
  }

  return COMMAND_HANDLERS[validated.command.type](state, validated.command);
}
