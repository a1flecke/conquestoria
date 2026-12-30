import type { HexCoord } from '@/kernel/hex';
import type { EventBus } from '@/kernel/event-bus';
import type { GameSession } from '@/application/ports';
import {
  createDisembarkUnitCommand,
  createEmbarkUnitCommand,
  createMoveUnitCommand,
  dispatchCommand,
  type AcceptedCommandRecord,
  type CommandRevision,
} from '@/engine/commands';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import type { TransportActionResult } from '@/systems/transport-system';
import type { ExecuteUnitMoveResult } from '@/systems/unit-movement-system';

export interface PlayerMoveDispatchDeps {
  readonly session: GameSession;
  readonly bus: EventBus;
  readonly onAcceptedCommand?: (record: AcceptedCommandRecord) => void;
}

export interface PlayerMoveDispatchInput {
  readonly unitId: string;
  readonly to: HexCoord;
  readonly expectedRevision?: CommandRevision;
  readonly foreignCityEntryId?: string;
  readonly abandonWorkerTask?: boolean;
}

export interface PlayerEmbarkDispatchInput {
  readonly unitId: string;
  readonly transportId: string;
  readonly expectedRevision?: CommandRevision;
}

export interface PlayerDisembarkDispatchInput {
  readonly transportId: string;
  readonly unitId: string;
  readonly to: HexCoord;
  readonly expectedRevision?: CommandRevision;
}

interface SessionCommandLedger {
  playthroughId: string | undefined;
  records: AcceptedCommandRecord[];
}

const sessionCommandLedgers = new WeakMap<GameSession, SessionCommandLedger>();

function recordAcceptedCommandForSession(
  session: GameSession,
  playthroughId: string | undefined,
  record: AcceptedCommandRecord,
): void {
  const existing = sessionCommandLedgers.get(session);
  const copy = structuredClone(record);
  if (!existing || existing.playthroughId !== playthroughId) {
    sessionCommandLedgers.set(session, { playthroughId, records: [copy] });
    return;
  }
  existing.records.push(copy);
}

/**
 * Returns a defensive snapshot of replayable accepted commands recorded for the
 * session's active playthrough (#2460 M2.1, #2461 M2.2).
 */
export function getAcceptedCommandsForSession(session: GameSession): readonly AcceptedCommandRecord[] {
  const ledger = sessionCommandLedgers.get(session);
  if (!ledger) return [];
  const activePlaythroughId = session.getStateIfPresent()?.playthroughId;
  if (activePlaythroughId !== undefined && ledger.playthroughId !== activePlaythroughId) {
    return [];
  }
  return ledger.records.map(record => structuredClone(record));
}

function commitAcceptedCommand(
  deps: PlayerMoveDispatchDeps,
  accepted: Extract<ReturnType<typeof dispatchCommand>, { ok: true }>,
  command: AcceptedCommandRecord['command'],
): void {
  const acceptedRecord: AcceptedCommandRecord = {
    command,
    resultingSequence: accepted.commandSequence,
    turn: accepted.state.turn,
  };
  const eventBuffer = new GameEventBuffer();
  eventBuffer.enqueue(accepted.events);
  deps.session.batch(() => {
    deps.session.commit(accepted.state);
    recordAcceptedCommandForSession(deps.session, accepted.state.playthroughId, acceptedRecord);
  });
  deps.onAcceptedCommand?.(structuredClone(acceptedRecord));
  eventBuffer.commitTo(deps.bus);
}

/**
 * Application-boundary bridge from human map/keyboard move intents into the pure
 * `dispatchCommand` reducer (#2460 M2.1, #2461 M2.2).
 *
 * Commits accepted state, records the replayable command + resulting sequence,
 * and flushes buffered domain events at the publication boundary while keeping
 * camera, animation, audio, input gating, and notifications outside the reducer.
 */
export function dispatchPlayerMoveCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerMoveDispatchInput,
): ExecuteUnitMoveResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createMoveUnitCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    unitId: input.unitId,
    to: input.to,
    ...(input.foreignCityEntryId !== undefined ? { foreignCityEntryId: input.foreignCityEntryId } : {}),
    ...(input.abandonWorkerTask === true ? { abandonWorkerTask: true } : {}),
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.movementRejection) {
      return result.movementRejection;
    }
    const unit = state.units[input.unitId];
    return {
      ok: false,
      from: unit ? { q: unit.position.q, r: unit.position.r } : { q: input.to.q, r: input.to.r },
      to: { q: input.to.q, r: input.to.r },
      path: [],
      reason: result.reason === 'unknown-unit' ? 'missing-unit' : 'unreachable',
      message: result.detail ?? result.reason,
      revealedTiles: [],
      discoveredWonders: [],
    };
  }
  if (result.outcome.kind !== 'unit:move') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for unit:move`);
  }

  commitAcceptedCommand(deps, result, command);

  const { outcome } = result;
  return {
    ok: true,
    state: result.state,
    from: { q: outcome.from.q, r: outcome.from.r },
    to: { q: outcome.to.q, r: outcome.to.r },
    path: outcome.path.map(coord => ({ q: coord.q, r: coord.r })),
    revealedTiles: outcome.revealedTiles.map(coord => ({ q: coord.q, r: coord.r })),
    discoveredWonders: outcome.discoveredWonders.map(discovery => ({
      wonderId: discovery.wonderId,
      position: { q: discovery.position.q, r: discovery.position.r },
      isFirstDiscoverer: discovery.isFirstDiscoverer,
    })),
    ...(outcome.villageOutcome !== undefined
      ? {
          villageOutcome: {
            outcome: outcome.villageOutcome.outcome,
            message: outcome.villageOutcome.message,
            position: { q: outcome.villageOutcome.position.q, r: outcome.villageOutcome.position.r },
          },
        }
      : {}),
    ...(outcome.stopReason !== undefined ? { stopReason: outcome.stopReason } : {}),
  };
}

export function dispatchPlayerEmbarkCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerEmbarkDispatchInput,
): TransportActionResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createEmbarkUnitCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    unitId: input.unitId,
    transportId: input.transportId,
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.transportRejection) {
      return {
        ok: false,
        state,
        reason: result.transportRejection.reason,
        message: result.transportRejection.message,
      };
    }
    return {
      ok: false,
      state,
      reason: result.reason === 'unknown-unit' ? 'missing-unit' : 'wrong-owner',
      message: result.detail ?? result.reason,
    };
  }
  if (result.outcome.kind !== 'unit:embark') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for unit:embark`);
  }

  commitAcceptedCommand(deps, result, command);
  return {
    ok: true,
    state: result.state,
    message: result.outcome.message,
  };
}

export function dispatchPlayerDisembarkCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerDisembarkDispatchInput,
): TransportActionResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createDisembarkUnitCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    transportId: input.transportId,
    unitId: input.unitId,
    to: input.to,
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.transportRejection) {
      return {
        ok: false,
        state,
        reason: result.transportRejection.reason,
        message: result.transportRejection.message,
      };
    }
    return {
      ok: false,
      state,
      reason: result.reason === 'unknown-unit' ? 'missing-unit' : 'wrong-owner',
      message: result.detail ?? result.reason,
    };
  }
  if (result.outcome.kind !== 'unit:disembark') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for unit:disembark`);
  }

  commitAcceptedCommand(deps, result, command);
  return {
    ok: true,
    state: result.state,
    message: result.outcome.message,
  };
}
