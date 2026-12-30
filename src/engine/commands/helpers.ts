import type { EventBus } from '@/kernel/event-bus';
import type { HexCoord } from '@/kernel/hex';
import type { PirateFactionId } from '@/core/pirate-state';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import type { MovementCommandPort } from '@/systems/movement-command-port';
import type { PirateMutationResult } from '@/systems/pirate-behavior';
import type { TransportActionResult } from '@/systems/transport-system';
import type { ExecuteUnitMoveResult } from '@/systems/unit-movement-system';
import { dispatchCommand } from './dispatch';
import {
  createBeastMoveCommand,
  createDisembarkUnitCommand,
  createEmbarkUnitCommand,
  createMoveUnitCommand,
  createPirateArmadaRelocateCommand,
  type CommandActor,
  type CommandResult,
} from './types';

type EngineGameState = Parameters<typeof dispatchCommand>[0];

function flushEvents(bus: EventBus | undefined, events: Extract<CommandResult, { ok: true }>['events']): void {
  if (!bus || events.length === 0) return;
  const buffer = new GameEventBuffer();
  buffer.enqueue(events);
  buffer.commitTo(bus);
}

function currentRevision(state: EngineGameState): { readonly turn: number; readonly commandSequence: number } {
  return {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
}

export function dispatchEngineMove(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly unitId: string;
    readonly to: Readonly<HexCoord>;
    readonly foreignCityEntryId?: string;
    readonly abandonWorkerTask?: boolean;
    readonly bus?: EventBus;
  },
): ExecuteUnitMoveResult {
  const command = createMoveUnitCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    unitId: params.unitId,
    to: params.to,
    ...(params.foreignCityEntryId !== undefined ? { foreignCityEntryId: params.foreignCityEntryId } : {}),
    ...(params.abandonWorkerTask === true ? { abandonWorkerTask: true } : {}),
  });
  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.movementRejection) return result.movementRejection;
    const unit = state.units[params.unitId];
    return {
      ok: false,
      from: unit ? { q: unit.position.q, r: unit.position.r } : { q: params.to.q, r: params.to.r },
      to: { q: params.to.q, r: params.to.r },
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
  flushEvents(params.bus, result.events);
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

export function dispatchEngineEmbark(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly unitId: string;
    readonly transportId: string;
    readonly bus?: EventBus;
  },
): TransportActionResult {
  const command = createEmbarkUnitCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    unitId: params.unitId,
    transportId: params.transportId,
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
  flushEvents(params.bus, result.events);
  return {
    ok: true,
    state: result.state,
    message: result.outcome.message,
  };
}

export function dispatchEngineDisembark(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly transportId: string;
    readonly unitId: string;
    readonly to: Readonly<HexCoord>;
    readonly bus?: EventBus;
  },
): TransportActionResult {
  const command = createDisembarkUnitCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    transportId: params.transportId,
    unitId: params.unitId,
    to: params.to,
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
  flushEvents(params.bus, result.events);
  return {
    ok: true,
    state: result.state,
    message: result.outcome.message,
  };
}

export function dispatchEngineBeastMove(
  state: EngineGameState,
  params: {
    readonly unitId: string;
    readonly to: Readonly<HexCoord>;
    readonly movementCost: number;
    readonly stoppedByZoneOfControl: boolean;
  },
): EngineGameState {
  const command = createBeastMoveCommand({
    expectedRevision: currentRevision(state),
    unitId: params.unitId,
    to: params.to,
    movementCost: params.movementCost,
    stoppedByZoneOfControl: params.stoppedByZoneOfControl,
  });
  const result = dispatchCommand(state, command);
  return result.ok ? result.state : state;
}

export function dispatchEnginePirateArmadaRelocate(
  state: EngineGameState,
  factionId: string,
): PirateMutationResult {
  const typedFactionId = factionId as PirateFactionId;
  const command = createPirateArmadaRelocateCommand({
    expectedRevision: currentRevision(state),
    factionId,
  });
  const result = dispatchCommand(state, command);
  if (!result.ok || result.outcome.kind !== 'unit:pirate-armada-relocate') {
    return {
      state,
      facts: {
        relocation: { factionId: typedFactionId, status: 'not-due' },
        movements: [],
      },
    };
  }
  return {
    state: result.state,
    facts: {
      relocation: result.outcome.relocation,
      movements: result.outcome.movements.map(m => ({
        unitId: m.unitId,
        from: { q: m.from.q, r: m.from.r },
        to: { q: m.to.q, r: m.to.r },
        path: m.path.map(p => ({ q: p.q, r: p.r })),
      })),
    },
  };
}

/**
 * Engine-layer implementation of `MovementCommandPort` injected into Layer-1 domain/systems
 * orchestrators (standing orders, caravans, minor civs, barbarians, rebels, pirates, crises).
 */
export const engineMovementCommandPort: MovementCommandPort = {
  dispatchMove(state, request) {
    return dispatchEngineMove(state, request);
  },
};
