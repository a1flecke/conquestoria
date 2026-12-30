import type { GameState } from '@/core/types';
import { withUnit } from '@/domain/civs';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import { canonicalMapCoord, hexKey } from '@/kernel/hex-utils';
import { applyPlannedRelocation } from '@/systems/pirate-behavior';
import { loadUnitOntoTransport, unloadUnitFromTransport } from '@/systems/transport-system';
import { getBlockingMapEntityKeysForOwner } from '@/systems/unit-movement-legality';
import {
  abandonWorkerTask,
  applyPostStepVisibilityAndDiscovery,
  executeUnitMove,
  validateUnitMove,
  type ExecuteUnitMoveOptions,
} from '@/systems/unit-movement-system';
import { buildUnitOccupancy, getUnitIdsAtCoord } from '@/systems/unit-occupancy';
import type {
  BeastMoveCommand,
  BeastMoveOutcome,
  CommandActor,
  CommandRejectionReason,
  CommandResult,
  DisembarkUnitCommand,
  DisembarkUnitOutcome,
  EmbarkUnitCommand,
  EmbarkUnitOutcome,
  GameCommand,
  MoveUnitCommand,
  MoveUnitOutcome,
  PirateArmadaRelocateCommand,
  PirateArmadaRelocateOutcome,
  TransportCommandRejection,
} from './types';
import { validateGameCommand } from './validators';

function rejectCommand(
  state: GameState,
  reason: CommandRejectionReason,
  extras?: {
    readonly detail?: string;
    readonly movementRejection?: Extract<CommandResult, { ok: false }>['movementRejection'];
    readonly transportRejection?: TransportCommandRejection;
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
    ...(extras?.transportRejection !== undefined ? { transportRejection: extras.transportRejection } : {}),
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
      return { actor: 'world', bus: eventBuffer };
  }
}

function reduceMoveUnit(state: GameState, command: MoveUnitCommand): CommandResult<MoveUnitOutcome> {
  const eventBuffer = new GameEventBuffer();
  const moveOptions = toMoveOptions(command.actor, eventBuffer, command.foreignCityEntryId);
  const destination = { q: command.to.q, r: command.to.r };

  let sourceState = state;
  if (command.abandonWorkerTask === true) {
    const preflight = validateUnitMove(state, command.unitId, destination, moveOptions);
    if (!preflight.ok) {
      eventBuffer.discard();
      return rejectCommand(state, 'illegal-move', {
        detail: preflight.message,
        movementRejection: preflight,
      });
    }
    sourceState = abandonWorkerTask(state, command.unitId);
  }

  const moveResult = executeUnitMove(
    sourceState,
    command.unitId,
    destination,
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

function reduceEmbarkUnit(state: GameState, command: EmbarkUnitCommand): CommandResult<EmbarkUnitOutcome> {
  const loaded = loadUnitOntoTransport(state, command.unitId, command.transportId);
  if (!loaded.ok) {
    return rejectCommand(state, 'illegal-embark', {
      detail: loaded.message,
      transportRejection: { reason: loaded.reason, message: loaded.message },
    });
  }

  const transport = loaded.state.units[command.transportId];
  const nextSequence = (state.commandSequence ?? 0) + 1;
  const nextState: GameState = {
    ...loaded.state,
    commandSequence: nextSequence,
  };

  return {
    ok: true,
    state: nextState,
    commandSequence: nextSequence,
    events: [],
    outcome: {
      kind: 'unit:embark',
      unitId: command.unitId,
      transportId: command.transportId,
      position: transport
        ? { q: transport.position.q, r: transport.position.r }
        : { q: 0, r: 0 },
      message: loaded.message,
    },
  };
}

function reduceDisembarkUnit(state: GameState, command: DisembarkUnitCommand): CommandResult<DisembarkUnitOutcome> {
  const destination = { q: command.to.q, r: command.to.r };
  const unloaded = unloadUnitFromTransport(state, command.transportId, command.unitId, destination);
  if (!unloaded.ok) {
    return rejectCommand(state, 'illegal-disembark', {
      detail: unloaded.message,
      transportRejection: { reason: unloaded.reason, message: unloaded.message },
    });
  }

  const eventBuffer = new GameEventBuffer();
  let nextState = unloaded.state;
  let revealedTiles: readonly { readonly q: number; readonly r: number }[] = [];
  let discoveredWonders: DisembarkUnitOutcome['discoveredWonders'] = [];
  const landedUnit = nextState.units[command.unitId];
  if (landedUnit && nextState.civilizations[landedUnit.owner]) {
    const sight = applyPostStepVisibilityAndDiscovery(nextState, landedUnit.owner, eventBuffer);
    nextState = sight.state;
    revealedTiles = sight.revealedTiles.map(coord => ({ q: coord.q, r: coord.r }));
    discoveredWonders = sight.discoveredWonders.map(discovery => ({
      wonderId: discovery.wonderId,
      position: { q: discovery.position.q, r: discovery.position.r },
      isFirstDiscoverer: discovery.isFirstDiscoverer,
    }));
  }

  const nextSequence = (state.commandSequence ?? 0) + 1;
  nextState = {
    ...nextState,
    commandSequence: nextSequence,
  };
  const landedPos = landedUnit?.position ?? canonicalMapCoord(state.map, destination);

  return {
    ok: true,
    state: nextState,
    commandSequence: nextSequence,
    events: eventBuffer.drain(),
    outcome: {
      kind: 'unit:disembark',
      transportId: command.transportId,
      unitId: command.unitId,
      to: { q: landedPos.q, r: landedPos.r },
      revealedTiles,
      discoveredWonders,
      message: unloaded.message,
    },
  };
}

function reduceBeastMove(state: GameState, command: BeastMoveCommand): CommandResult<BeastMoveOutcome> {
  const beast = state.units[command.unitId];
  if (!beast || beast.owner !== 'beasts') {
    return rejectCommand(state, 'illegal-beast-move', { detail: `Beast ${command.unitId} not found.` });
  }
  if (!Number.isFinite(beast.movementPointsLeft) || beast.movementPointsLeft <= 0) {
    return rejectCommand(state, 'illegal-beast-move', { detail: `Beast ${command.unitId} has no movement left.` });
  }
  const dest = canonicalMapCoord(state.map, command.to);
  const destKey = hexKey(dest);
  if (!state.map.tiles[destKey]) {
    return rejectCommand(state, 'illegal-beast-move', { detail: `Beast target tile ${destKey} does not exist.` });
  }
  const blocked = getBlockingMapEntityKeysForOwner(state, 'beasts');
  if (blocked.has(destKey)) {
    return rejectCommand(state, 'illegal-beast-move', { detail: `Beast target tile ${destKey} is blocked by a map entity.` });
  }
  const occupants = getUnitIdsAtCoord(buildUnitOccupancy(state.units), dest).filter(id => id !== command.unitId);
  if (occupants.length > 0) {
    return rejectCommand(state, 'illegal-beast-move', { detail: `Beast target tile ${destKey} is occupied.` });
  }

  const from = { q: beast.position.q, r: beast.position.r };
  const movementPointsLeft = command.stoppedByZoneOfControl
    ? 0
    : Math.max(0, beast.movementPointsLeft - command.movementCost);
  const nextSequence = (state.commandSequence ?? 0) + 1;
  const nextState: GameState = {
    ...withUnit(state, { ...beast, position: { q: dest.q, r: dest.r }, movementPointsLeft }),
    commandSequence: nextSequence,
  };

  return {
    ok: true,
    state: nextState,
    commandSequence: nextSequence,
    events: [],
    outcome: {
      kind: 'unit:beast-move',
      unitId: command.unitId,
      from,
      to: { q: dest.q, r: dest.r },
      movementPointsLeft,
      stoppedByZoneOfControl: command.stoppedByZoneOfControl,
    },
  };
}

function reducePirateArmadaRelocate(
  state: GameState,
  command: PirateArmadaRelocateCommand,
): CommandResult<PirateArmadaRelocateOutcome> {
  const result = applyPlannedRelocation(state, command.factionId);
  if (result.facts.relocation.status === 'not-due' || result.state === state) {
    return rejectCommand(state, 'illegal-armada-relocation', {
      detail: `Pirate armada relocation for ${command.factionId} is ${result.facts.relocation.status}.`,
    });
  }

  const nextSequence = (state.commandSequence ?? 0) + 1;
  const nextState: GameState = {
    ...result.state,
    commandSequence: nextSequence,
  };

  return {
    ok: true,
    state: nextState,
    commandSequence: nextSequence,
    events: [],
    outcome: {
      kind: 'unit:pirate-armada-relocate',
      factionId: command.factionId,
      relocation: result.facts.relocation,
      movements: result.facts.movements.map(m => ({
        unitId: m.unitId,
        from: { q: m.from.q, r: m.from.r },
        to: { q: m.to.q, r: m.to.r },
        path: m.path.map(p => ({ q: p.q, r: p.r })),
      })),
    },
  };
}

const COMMAND_HANDLERS: {
  readonly [K in GameCommand['type']]: (
    state: GameState,
    command: Extract<GameCommand, { type: K }>,
  ) => CommandResult;
} = {
  'unit:move': reduceMoveUnit,
  'unit:embark': reduceEmbarkUnit,
  'unit:disembark': reduceDisembarkUnit,
  'unit:beast-move': reduceBeastMove,
  'unit:pirate-armada-relocate': reducePirateArmadaRelocate,
};

/**
 * Pure, synchronous, deterministic command reducer (#2460 M2.1, #2461 M2.2).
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

  switch (validated.command.type) {
    case 'unit:move':
      return COMMAND_HANDLERS['unit:move'](state, validated.command);
    case 'unit:embark':
      return COMMAND_HANDLERS['unit:embark'](state, validated.command);
    case 'unit:disembark':
      return COMMAND_HANDLERS['unit:disembark'](state, validated.command);
    case 'unit:beast-move':
      return COMMAND_HANDLERS['unit:beast-move'](state, validated.command);
    case 'unit:pirate-armada-relocate':
      return COMMAND_HANDLERS['unit:pirate-armada-relocate'](state, validated.command);
  }
}
