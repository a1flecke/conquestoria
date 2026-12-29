import type { HexCoord } from '@/kernel/hex';
import type { EventBus } from '@/kernel/event-bus';
import type { GameSession } from '@/application/ports';
import {
  createMoveUnitCommand,
  dispatchCommand,
  type AcceptedCommandRecord,
  type CommandRevision,
} from '@/engine/commands';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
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
 * session's active playthrough (#2460 M2.1).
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

/**
 * Application-boundary bridge from human map/keyboard move intents into the pure
 * `dispatchCommand` reducer (#2460 M2.1).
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

  const acceptedRecord: AcceptedCommandRecord = {
    command,
    resultingSequence: result.commandSequence,
    turn: result.state.turn,
  };
  const eventBuffer = new GameEventBuffer();
  eventBuffer.enqueue(result.events);
  deps.session.batch(() => {
    deps.session.commit(result.state);
    recordAcceptedCommandForSession(deps.session, result.state.playthroughId, acceptedRecord);
  });
  deps.onAcceptedCommand?.(structuredClone(acceptedRecord));
  eventBuffer.commitTo(deps.bus);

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
