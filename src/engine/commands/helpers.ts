import type { EventBus } from '@/kernel/event-bus';
import type { HexCoord } from '@/kernel/hex';
import type { PirateFactionId } from '@/core/pirate-state';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import type { CityBombardmentFailure, CityBombardmentResult } from '@/systems/city-bombardment-system';
import { applyCitySiegeOutcome } from '@/systems/city-siege-outcome';
import type { CombatCommandPort, WorldCombatRule } from '@/systems/combat-command-port';
import type { ExecuteUnitMoveResult, MovementCommandPort, TransportActionResult } from '@/domain/units';
import type { PirateMutationResult } from '@/systems/pirate-behavior';
import type { RushBuyResult } from '@/systems/rush-buy-system';
import type { UnitAttackExecutionFailure, UnitAttackExecutionResult } from '@/systems/unit-attack-execution';
import type { Result } from '@/kernel/result';
import { dispatchCommand } from './dispatch';
import {
  createAttackTargetCommand,
  createBeastMoveCommand,
  createDisembarkUnitCommand,
  createEmbarkUnitCommand,
  createFoundCityCommand,
  createMoveUnitCommand,
  createPirateArmadaRelocateCommand,
  createSelectTechCommand,
  createSetCityProductionCommand,
  type AttackTargetMode,
  type CityProductionEdit,
  type CommandActor,
  type CommandResult,
  type FoundCityFailureReason,
  type ProductionCommandFailureReason,
  type TechCommandFailureReason,
  type TechQueueEdit,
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
    events: result.events,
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

const CITY_BOMBARDMENT_FAILURES: ReadonlySet<string> = new Set<CityBombardmentFailure>([
  'missing-attacker-or-city',
  'missing-city-owner',
  'not-bombard-capable',
  'no-action-points',
  'out-of-range',
  'not-hostile',
  'not-visible',
  'no-damage',
]);

function isCityBombardmentFailure(reason: string): reason is CityBombardmentFailure {
  return CITY_BOMBARDMENT_FAILURES.has(reason);
}

function isUnitAttackExecutionFailure(reason: string): reason is UnitAttackExecutionFailure {
  return !isCityBombardmentFailure(reason)
    || reason === 'no-action-points'
    || reason === 'out-of-range'
    || reason === 'not-hostile'
    || reason === 'not-visible';
}

export function resolveAttackModeForAttacker(
  state: EngineGameState,
  attackerId: string,
): AttackTargetMode {
  const attacker = state.units[attackerId];
  if (!attacker) return 'melee';
  return getUnitAttackProfile(attacker.type).kind === 'melee' ? 'melee' : 'ranged';
}

export function dispatchEngineAttackTarget(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly attackerId: string;
    readonly targetUnitId: string;
    readonly mode?: AttackTargetMode;
    readonly authorizeWarDeclaration?: boolean;
    readonly embarkedAssault?: boolean;
    readonly worldRule?: WorldCombatRule;
    readonly stampedeTargetCivId?: string;
    readonly bus?: EventBus;
    readonly emitCombatResolved?: boolean;
  },
): UnitAttackExecutionResult {
  const mode = params.mode ?? resolveAttackModeForAttacker(state, params.attackerId);
  const command = createAttackTargetCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    attackerId: params.attackerId,
    mode,
    target: { kind: 'unit', unitId: params.targetUnitId },
    ...(params.authorizeWarDeclaration === true ? { authorizeWarDeclaration: true } : {}),
    ...(params.embarkedAssault === true ? { embarkedAssault: true } : {}),
    ...(params.worldRule !== undefined ? { worldRule: params.worldRule } : {}),
    ...(params.stampedeTargetCivId !== undefined ? { stampedeTargetCivId: params.stampedeTargetCivId } : {}),
  });
  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.attackRejection && isUnitAttackExecutionFailure(result.attackRejection.reason)) {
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
  const eventsToFlush = params.emitCombatResolved === false
    ? result.events.filter(event => event.type !== 'combat:resolved')
    : result.events;
  flushEvents(params.bus, eventsToFlush);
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

export function dispatchEngineBombardCity(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly attackerId: string;
    readonly cityId: string;
    readonly authorizeWarDeclaration?: boolean;
    readonly bus?: EventBus;
  },
): CityBombardmentResult {
  const command = createAttackTargetCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    attackerId: params.attackerId,
    mode: 'ranged',
    target: { kind: 'city', cityId: params.cityId },
    ...(params.authorizeWarDeclaration === true ? { authorizeWarDeclaration: true } : {}),
  });
  const result = dispatchCommand(state, command);
  if (!result.ok) {
    if (result.attackRejection && isCityBombardmentFailure(result.attackRejection.reason)) {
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
  flushEvents(params.bus, result.events);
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

export type EngineFoundCityResult = Result<
  {
    readonly state: EngineGameState;
    readonly cityId: string;
    readonly cityName: string;
    readonly contactsDiscovered: number;
  },
  FoundCityFailureReason | 'unauthorized',
  { readonly state: EngineGameState; readonly message: string }
>;

export function dispatchEngineFoundCity(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly settlerId: string;
    readonly bus?: EventBus;
  },
): EngineFoundCityResult {
  const command = createFoundCityCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    settlerId: params.settlerId,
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
  flushEvents(params.bus, result.events);
  return {
    ok: true,
    state: result.state,
    cityId: result.outcome.cityId,
    cityName: result.outcome.cityName,
    contactsDiscovered: result.outcome.contactsDiscovered,
  };
}

export type EngineCityProductionResult = Result<
  { readonly state: EngineGameState },
  ProductionCommandFailureReason | 'unauthorized',
  { readonly state: EngineGameState; readonly message: string }
>;

export function dispatchEngineCityProduction(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly cityId: string;
    readonly edit: Exclude<CityProductionEdit, Readonly<{ kind: 'rush-buy'; expectedOccurrence?: number }>>;
    readonly bus?: EventBus;
  },
): EngineCityProductionResult {
  const command = createSetCityProductionCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    cityId: params.cityId,
    edit: params.edit,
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
  flushEvents(params.bus, result.events);
  return { ok: true, state: result.state };
}

export function dispatchEngineRushBuy(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly cityId: string;
    readonly expectedOccurrence?: number;
    readonly bus?: EventBus;
  },
): RushBuyResult {
  const command = createSetCityProductionCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    cityId: params.cityId,
    edit: params.expectedOccurrence !== undefined
      ? { kind: 'rush-buy', expectedOccurrence: params.expectedOccurrence }
      : { kind: 'rush-buy' },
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
  flushEvents(params.bus, result.events);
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

export type EngineSelectTechResult = Result<
  {
    readonly state: EngineGameState;
    readonly currentResearch: string | null;
    readonly researchQueue: readonly string[];
  },
  TechCommandFailureReason | 'unauthorized',
  { readonly state: EngineGameState; readonly message: string }
>;

export function dispatchEngineSelectTech(
  state: EngineGameState,
  params: {
    readonly actor: CommandActor;
    readonly edit: TechQueueEdit;
    readonly bus?: EventBus;
  },
): EngineSelectTechResult {
  const command = createSelectTechCommand({
    actor: params.actor,
    expectedRevision: currentRevision(state),
    edit: params.edit,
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
  flushEvents(params.bus, result.events);
  return {
    ok: true,
    state: result.state,
    currentResearch: result.outcome.currentResearch,
    researchQueue: result.outcome.researchQueue,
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

/**
 * Engine-layer implementation of `CombatCommandPort` injected into Layer-1 domain/systems
 * orchestrators (barbarians, rebels, minor civs, pirates, crises) (#2462 M2.3).
 */
export const engineCombatCommandPort: CombatCommandPort = {
  dispatchAttackTarget(state, request) {
    return dispatchEngineAttackTarget(state, request);
  },
  applyCitySiegeOutcome(state, cityId, result) {
    return applyCitySiegeOutcome(state, cityId, result);
  },
};
