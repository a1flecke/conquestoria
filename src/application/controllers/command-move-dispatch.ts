import type { HexCoord } from '@/kernel/hex';
import type { EventBus } from '@/kernel/event-bus';
import type { GameSession } from '@/application/ports';
import {
  createAttackTargetCommand,
  createDisembarkUnitCommand,
  createEmbarkUnitCommand,
  createFoundCityCommand,
  createMoveUnitCommand,
  createSelectTechCommand,
  createSetCityProductionCommand,
  dispatchCommand,
  resolveAttackModeForAttacker,
  type AcceptedCommandRecord,
  type CityProductionEdit,
  type CommandRevision,
  type EngineCityProductionResult,
  type EngineFoundCityResult,
  type EngineSelectTechResult,
  type TechQueueEdit,
} from '@/engine/commands';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import type { CityBombardmentFailure, CityBombardmentResult } from '@/systems/city-bombardment-system';
import type { ExecuteUnitMoveResult, TransportActionResult } from '@/domain/units';
import type { RushBuyResult } from '@/systems/rush-buy-system';
import type { UnitAttackExecutionFailure, UnitAttackExecutionResult } from '@/systems/unit-attack-execution';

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

export interface PlayerAttackDispatchInput {
  readonly attackerId: string;
  readonly targetUnitId: string;
  readonly expectedRevision?: CommandRevision;
  readonly authorizeWarDeclaration?: boolean;
  readonly embarkedAssault?: boolean;
}

export interface PlayerBombardCityDispatchInput {
  readonly attackerId: string;
  readonly cityId: string;
  readonly expectedRevision?: CommandRevision;
  readonly authorizeWarDeclaration?: boolean;
}

export interface PlayerFoundCityDispatchInput {
  readonly settlerId: string;
  readonly expectedRevision?: CommandRevision;
}

export interface PlayerCityProductionDispatchInput {
  readonly cityId: string;
  readonly edit: Exclude<CityProductionEdit, Readonly<{ kind: 'rush-buy'; expectedOccurrence?: number }>>;
  readonly expectedRevision?: CommandRevision;
}

export interface PlayerRushBuyDispatchInput {
  readonly cityId: string;
  /** #2405/#2465: carry the originally quoted occurrence so a delayed click never buys a replacement item. */
  readonly expectedOccurrence: number;
  readonly expectedRevision?: CommandRevision;
}

export interface PlayerSelectTechDispatchInput {
  readonly edit: TechQueueEdit;
  readonly expectedRevision?: CommandRevision;
}

const CITY_BOMBARDMENT_FAILURE_REASONS: ReadonlySet<string> = new Set<CityBombardmentFailure>([
  'missing-attacker-or-city',
  'missing-city-owner',
  'not-bombard-capable',
  'no-action-points',
  'out-of-range',
  'not-hostile',
  'not-visible',
  'no-damage',
]);

function isCityBombardmentFailureReason(reason: string): reason is CityBombardmentFailure {
  return CITY_BOMBARDMENT_FAILURE_REASONS.has(reason);
}

function isUnitAttackFailureReason(reason: string): reason is UnitAttackExecutionFailure {
  return !isCityBombardmentFailureReason(reason)
    || reason === 'no-action-points'
    || reason === 'out-of-range'
    || reason === 'not-hostile'
    || reason === 'not-visible';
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

export function commitAcceptedCommand(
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
    events: result.events,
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

export function dispatchPlayerAttackCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerAttackDispatchInput,
): UnitAttackExecutionResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createAttackTargetCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    attackerId: input.attackerId,
    mode: resolveAttackModeForAttacker(state, input.attackerId),
    target: { kind: 'unit', unitId: input.targetUnitId },
    ...(input.authorizeWarDeclaration === true ? { authorizeWarDeclaration: true } : {}),
    ...(input.embarkedAssault === true ? { embarkedAssault: true } : {}),
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.attackRejection && isUnitAttackFailureReason(result.attackRejection.reason)) {
      return {
        ok: false,
        reason: result.attackRejection.reason,
        message: result.attackRejection.message,
      };
    }
    return {
      ok: false,
      reason: result.reason === 'unknown-unit' ? 'no-target' : 'not-hostile',
      message: result.detail ?? result.reason,
    };
  }
  if (result.outcome.kind !== 'unit:attack-target' || result.outcome.targetKind !== 'unit') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for unit:attack-target (unit)`);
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
    // Flush inside batch so RenderLoop still holds pre-combat units for death snapshots
    // while session.getState() reflects the committed outcome (#1015, #2462).
    eventBuffer.commitTo(deps.bus);
  });
  deps.onAcceptedCommand?.(structuredClone(acceptedRecord));

  const { outcome } = result;
  return {
    ok: true,
    state: result.state,
    combatResult: outcome.combatResult,
    presentation: outcome.presentation,
    attackerDefeated: outcome.attackerDefeated,
    defenderDefeated: outcome.defenderDefeated,
    attackerCaptured: outcome.attackerCaptured,
    defenderCaptured: outcome.defenderCaptured,
    ...(outcome.attackerCaptureKind !== undefined ? { attackerCaptureKind: outcome.attackerCaptureKind } : {}),
    ...(outcome.defenderCaptureKind !== undefined ? { defenderCaptureKind: outcome.defenderCaptureKind } : {}),
    rewards: outcome.rewards,
    pirateEvents: outcome.pirateEvents,
    beastsSlain: outcome.beastsSlain,
    ...(outcome.campDestroyed !== undefined ? { campDestroyed: outcome.campDestroyed } : {}),
    ...(outcome.spyIdentifications !== undefined ? { spyIdentifications: outcome.spyIdentifications } : {}),
  };
}

export function dispatchPlayerBombardCityCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerBombardCityDispatchInput,
): CityBombardmentResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createAttackTargetCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    attackerId: input.attackerId,
    mode: 'ranged',
    target: { kind: 'city', cityId: input.cityId },
    ...(input.authorizeWarDeclaration === true ? { authorizeWarDeclaration: true } : {}),
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.attackRejection && isCityBombardmentFailureReason(result.attackRejection.reason)) {
      return {
        ok: false,
        state,
        reason: result.attackRejection.reason,
      };
    }
    return {
      ok: false,
      state,
      reason: result.reason === 'unknown-unit' || result.reason === 'unknown-city'
        ? 'missing-attacker-or-city'
        : 'not-hostile',
    };
  }
  if (result.outcome.kind !== 'unit:attack-target' || result.outcome.targetKind !== 'city') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for unit:attack-target (city)`);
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
    // Flush inside batch so RenderLoop still holds pre-bombardment snapshots if counterfire
    // destroys the attacker, while session.getState() reflects updated HP and availability.
    eventBuffer.commitTo(deps.bus);
  });
  deps.onAcceptedCommand?.(structuredClone(acceptedRecord));

  const { outcome } = result;
  return {
    ok: true,
    state: result.state,
    hpLost: outcome.hpLost,
    counterFireDamage: outcome.counterFireDamage,
    attackerDied: outcome.attackerDied,
    ...(outcome.cityEvent !== undefined ? { cityEvent: outcome.cityEvent } : {}),
    ...(outcome.batteryEvent !== undefined ? { batteryEvent: outcome.batteryEvent } : {}),
  };
}

export function dispatchPlayerFoundCityCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerFoundCityDispatchInput,
): EngineFoundCityResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createFoundCityCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    settlerId: input.settlerId,
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.foundCityRejection) {
      return {
        ok: false,
        state,
        reason: result.foundCityRejection.reason,
        message: result.foundCityRejection.message,
      };
    }
    return {
      ok: false,
      state,
      reason: 'unauthorized',
      message: result.detail ?? result.reason,
    };
  }
  if (result.outcome.kind !== 'city:found') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for city:found`);
  }

  commitAcceptedCommand(deps, result, command);
  return {
    ok: true,
    state: result.state,
    cityId: result.outcome.cityId,
    cityName: result.outcome.cityName,
    contactsDiscovered: result.outcome.contactsDiscovered,
  };
}

export function dispatchPlayerCityProductionCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerCityProductionDispatchInput,
): EngineCityProductionResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createSetCityProductionCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    cityId: input.cityId,
    edit: input.edit,
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.productionRejection) {
      return {
        ok: false,
        state,
        reason: result.productionRejection.reason,
        message: result.productionRejection.message,
      };
    }
    return {
      ok: false,
      state,
      reason: result.reason === 'unknown-city' ? 'city-not-found' : 'unauthorized',
      message: result.detail ?? result.reason,
    };
  }
  if (result.outcome.kind !== 'city:set-production' || result.outcome.editKind === 'rush-buy') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for city:set-production`);
  }

  commitAcceptedCommand(deps, result, command);
  return { ok: true, state: result.state };
}

export function dispatchPlayerRushBuyCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerRushBuyDispatchInput,
): RushBuyResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createSetCityProductionCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    cityId: input.cityId,
    edit: { kind: 'rush-buy', expectedOccurrence: input.expectedOccurrence },
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.productionRejection?.kind === 'rush-buy') {
      return {
        ok: false,
        state,
        reason: result.productionRejection.reason,
        message: result.productionRejection.message,
        events: [],
      };
    }
    return {
      ok: false,
      state,
      reason: 'invalid-active-item',
      message: result.detail ?? result.reason,
      events: [],
    };
  }
  if (result.outcome.kind !== 'city:set-production' || result.outcome.editKind !== 'rush-buy') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for city:set-production (rush-buy)`);
  }

  commitAcceptedCommand(deps, result, command);
  return {
    ok: true,
    state: result.state,
    itemId: result.outcome.itemId,
    label: result.outcome.label,
    cost: result.outcome.cost,
    status: result.outcome.status,
    events: result.events,
  };
}

export function dispatchPlayerSelectTechCommand(
  deps: PlayerMoveDispatchDeps,
  input: PlayerSelectTechDispatchInput,
): EngineSelectTechResult {
  const state = deps.session.getState();
  const expectedRevision = input.expectedRevision ?? {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const command = createSelectTechCommand({
    actor: { kind: 'human', civId: state.currentPlayer },
    expectedRevision,
    edit: input.edit,
  });

  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.techRejection) {
      return {
        ok: false,
        state,
        reason: result.techRejection.reason,
        message: result.techRejection.message,
      };
    }
    return {
      ok: false,
      state,
      reason: 'unauthorized',
      message: result.detail ?? result.reason,
    };
  }
  if (result.outcome.kind !== 'tech:select') {
    throw new Error(`Unexpected command outcome ${result.outcome.kind} for tech:select`);
  }

  commitAcceptedCommand(deps, result, command);
  return {
    ok: true,
    state: result.state,
    currentResearch: result.outcome.currentResearch,
    researchQueue: result.outcome.researchQueue,
  };
}
