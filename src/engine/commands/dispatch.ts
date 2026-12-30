import type { GameState } from '@/core/types';
import { isMinorCivAtWar, withUnit } from '@/domain/civs';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import type { Result } from '@/kernel/result';
import { published } from '@/kernel/event-bus';
import { canonicalMapCoord, hexKey } from '@/kernel/hex-utils';
import { classifyOwner, isMajorCivOwner } from '@/kernel/owner-kind';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import { resolveUnitCityBombardment } from '@/systems/city-bombardment-system';
import { applyOpportunisticWarPenaltyIfCrisisStruck } from '@/systems/crisis-interaction-system';
import { declareMajorWar } from '@/domain/diplomacy';
import { resolveOpponentKind } from '@/domain/diplomacy';
import { setMinorCivWarState } from '@/systems/minor-civ-actions';
import { applyDiplomaticReaction } from '@/systems/minor-civ-system';
import { emitMinorCivLeagueNotices } from '@/systems/minor-civ-league-presentation';
import { applyPlannedRelocation } from '@/systems/pirate-behavior';
import { minorCivQuestTransitionEvents } from '@/systems/quest-chain-system';
import {
  abandonWorkerTask,
  applyPostStepVisibilityAndDiscovery,
  buildUnitOccupancy,
  executeUnitMove,
  type ExecuteUnitMoveOptions,
  getBlockingMapEntityKeysForOwner,
  getUnitIdsAtCoord,
  loadUnitOntoTransport,
  type MovementCommandPort,
  unloadUnitFromTransport,
  validateUnitMove,
} from '@/domain/units';
import {
  executeBeastUnitAttack,
  executeMinorCivScuffleAttack,
  executeStampedeTrampleAttack,
  executeStandardUnitAttack,
} from '@/systems/unit-attack-execution';
import {
  reduceFoundCity,
  reduceSelectTech,
  reduceSetCityProduction,
  rejectCommand,
} from './city-tech-reducers';
import {
  reduceDiplomacyAction,
  reduceResolveCrisisChoice,
} from './diplomacy-crisis-reducers';
import { reduceUnitAction } from './unit-action-reducers';
import { reduceEmpireAction } from './empire-action-reducers';
import { reduceEspionageAction } from './espionage-action-reducers';
import { reduceRoundAdvance } from './round-advance-reducer';
import {
  createMoveUnitCommand,
  type AttackTargetCommand,
  AttackTargetOutcome,
  BeastMoveCommand,
  BeastMoveOutcome,
  CommandActor,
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
} from './types';
import { validateGameCommand } from './validators';

function toMoveOptions(
  actor: CommandActor,
  foreignCityEntryId: string | undefined,
): ExecuteUnitMoveOptions {
  const entryOption = foreignCityEntryId !== undefined ? { foreignCityEntryId } : {};
  switch (actor.kind) {
    case 'human':
      return { actor: 'player', civId: actor.civId, ...entryOption };
    case 'ai':
      return { actor: 'ai', civId: actor.civId, ...entryOption };
    case 'automation':
      return { actor: 'automation', civId: actor.civId, ...entryOption };
    case 'world':
      return { actor: 'world' };
  }
}

function reduceMoveUnit(state: GameState, command: MoveUnitCommand): CommandResult<MoveUnitOutcome> {
  const moveOptions = toMoveOptions(command.actor, command.foreignCityEntryId);
  const destination = { q: command.to.q, r: command.to.r };

  let sourceState = state;
  if (command.abandonWorkerTask === true) {
    const preflight = validateUnitMove(state, command.unitId, destination, moveOptions);
    if (!preflight.ok) {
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
  const events = moveResult.events;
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

  let nextState = unloaded.state;
  let revealedTiles: readonly { readonly q: number; readonly r: number }[] = [];
  let discoveredWonders: DisembarkUnitOutcome['discoveredWonders'] = [];
  let events: CommandResult<DisembarkUnitOutcome>['events'] = [];
  const landedUnit = nextState.units[command.unitId];
  if (landedUnit && nextState.civilizations[landedUnit.owner]) {
    const sight = applyPostStepVisibilityAndDiscovery(nextState, landedUnit.owner);
    nextState = sight.state;
    events = sight.events;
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
    events,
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

function applyAuthorizedWarDeclaration(
  state: GameState,
  actorCivId: string,
  targetOwnerId: string,
  eventBuffer: GameEventBuffer,
): Result<{ readonly state: GameState; readonly declaredWarOnCivId?: string }, 'not-hostile', { readonly message: string }> {
  if (classifyOwner(targetOwnerId) === 'minor') {
    if (isMinorCivAtWar(state, actorCivId, targetOwnerId)) {
      return { ok: true, state };
    }
    const war = setMinorCivWarState(state, actorCivId, targetOwnerId, true);
    if (!war.ok) {
      return { ok: false, reason: 'not-hostile', message: `Cannot declare war on city-state ${targetOwnerId}.` };
    }
    const nextState = published(eventBuffer, { state: war.state, events: war.events });
    eventBuffer.enqueue(minorCivQuestTransitionEvents(war.transitions));
    return { ok: true, state: nextState, declaredWarOnCivId: targetOwnerId };
  }

  const targetCiv = state.civilizations[targetOwnerId];
  const attackerCiv = state.civilizations[actorCivId];
  if (!targetCiv || targetCiv.isEliminated || !attackerCiv || !isMajorCivOwner(targetOwnerId) || targetOwnerId === actorCivId) {
    return { ok: true, state };
  }
  const alreadyAtWar = attackerCiv.diplomacy.atWarWith.includes(targetOwnerId)
    || targetCiv.diplomacy.atWarWith.includes(actorCivId);
  if (alreadyAtWar) {
    return { ok: true, state };
  }

  const declaredState = published(eventBuffer, declareMajorWar(state, actorCivId, targetOwnerId));
  if (declaredState === state) {
    return { ok: false, reason: 'not-hostile', message: `Cannot declare war on ${targetOwnerId}.` };
  }
  eventBuffer.emit('diplomacy:war-declared', {
    attackerId: actorCivId,
    defenderId: targetOwnerId,
    opponentKind: resolveOpponentKind(targetOwnerId),
  });
  const afterPenalty = published(eventBuffer, applyOpportunisticWarPenaltyIfCrisisStruck(declaredState, actorCivId, targetOwnerId));
  emitMinorCivLeagueNotices(state, afterPenalty, eventBuffer);
  return { ok: true, state: afterPenalty, declaredWarOnCivId: targetOwnerId };
}

function reduceAttackTarget(state: GameState, command: AttackTargetCommand): CommandResult<AttackTargetOutcome> {
  const eventBuffer = new GameEventBuffer();
  let workingState = state;
  let declaredWarOnCivId: string | undefined;

  if (command.target.kind === 'city') {
    const cityId = command.target.cityId;
    if (command.authorizeWarDeclaration === true && command.actor.kind === 'human') {
      const targetCity = state.cities[cityId];
      if (targetCity) {
        const war = applyAuthorizedWarDeclaration(workingState, command.actor.civId, targetCity.owner, eventBuffer);
        if (!war.ok) {
          eventBuffer.discard();
          return rejectCommand(state, 'illegal-attack', {
            detail: war.message,
            attackRejection: { reason: 'not-hostile', message: war.message },
          });
        }
        workingState = war.state;
        declaredWarOnCivId = war.declaredWarOnCivId;
      }
    }

    const bombardment = resolveUnitCityBombardment(workingState, {
      attackerUnitId: command.attackerId,
      cityId,
      source: command.actor.kind === 'ai' ? 'ai' : 'player',
      requireVisibility: true,
    });
    if (!bombardment.ok) {
      eventBuffer.discard();
      return rejectCommand(state, 'illegal-attack', {
        detail: `City bombardment rejected (${bombardment.reason}).`,
        attackRejection: {
          reason: bombardment.reason,
          message: `City bombardment rejected (${bombardment.reason}).`,
        },
      });
    }

    if (bombardment.cityEvent) {
      eventBuffer.emit('city:bombarded', bombardment.cityEvent);
    }
    if (bombardment.batteryEvent) {
      eventBuffer.emit('city:coastal-battery-fired', bombardment.batteryEvent);
    }

    const nextSequence = (state.commandSequence ?? 0) + 1;
    const nextState: GameState = {
      ...bombardment.state,
      commandSequence: nextSequence,
    };
    const events = eventBuffer.drain();

    return {
      ok: true,
      state: nextState,
      commandSequence: nextSequence,
      events,
      outcome: {
        kind: 'unit:attack-target',
        targetKind: 'city',
        mode: 'ranged',
        attackerId: command.attackerId,
        cityId,
        hpLost: bombardment.hpLost,
        counterFireDamage: bombardment.counterFireDamage,
        attackerDied: bombardment.attackerDied,
        ...(bombardment.cityEvent !== undefined ? { cityEvent: bombardment.cityEvent } : {}),
        ...(bombardment.batteryEvent !== undefined ? { batteryEvent: bombardment.batteryEvent } : {}),
        ...(declaredWarOnCivId !== undefined ? { declaredWarOnCivId } : {}),
      },
    };
  }

  const targetUnitId = command.target.unitId;
  const attackerUnit = state.units[command.attackerId];
  if (command.mode === 'ranged' && attackerUnit && getUnitAttackProfile(attackerUnit.type).kind === 'melee') {
    eventBuffer.discard();
    return rejectCommand(state, 'illegal-attack', {
      detail: 'Melee unit cannot execute a ranged attack.',
      attackRejection: {
        reason: 'unsupported-target',
        message: 'Melee unit cannot execute a ranged attack.',
      },
    });
  }

  if (command.authorizeWarDeclaration === true && command.actor.kind === 'human') {
    const defender = state.units[targetUnitId];
    if (defender) {
      const war = applyAuthorizedWarDeclaration(workingState, command.actor.civId, defender.owner, eventBuffer);
      if (!war.ok) {
        eventBuffer.discard();
        return rejectCommand(state, 'illegal-attack', {
          detail: war.message,
          attackRejection: { reason: 'not-hostile', message: war.message },
        });
      }
      workingState = war.state;
      declaredWarOnCivId = war.declaredWarOnCivId;
    }
  }

  const execution = (() => {
    if (command.actor.kind === 'world') {
      if (command.worldRule === 'beast') {
        return executeBeastUnitAttack(workingState, {
          attackerId: command.attackerId,
          targetUnitId,
          bus: eventBuffer,
        });
      }
      if (command.worldRule === 'stampede-trample') {
        return executeStampedeTrampleAttack(workingState, {
          attackerId: command.attackerId,
          targetUnitId,
          targetCivId: command.stampedeTargetCivId ?? '',
        });
      }
      if (command.worldRule === 'minor-civ-scuffle') {
        return executeMinorCivScuffleAttack(workingState, {
          attackerId: command.attackerId,
          targetUnitId,
          bus: eventBuffer,
        });
      }
      return executeStandardUnitAttack(workingState, {
        attackerId: command.attackerId,
        targetUnitId,
        requireVisibility: false,
        bus: eventBuffer,
      });
    }
    return executeStandardUnitAttack(workingState, {
      attackerId: command.attackerId,
      targetUnitId,
      viewerId: command.actor.civId,
      requireVisibility: true,
      embarkedAssault: command.embarkedAssault,
      bus: eventBuffer,
    });
  })();

  if (!execution.ok) {
    eventBuffer.discard();
    return rejectCommand(state, 'illegal-attack', {
      detail: execution.message,
      attackRejection: { reason: execution.reason, message: execution.message },
    });
  }

  let settledState = execution.state;
  if (command.actor.kind === 'human' && execution.campDestroyed) {
    const actorCivId = command.actor.civId;
    settledState = Object.keys(settledState.minorCivs).reduce(
      (next, mcId) => applyDiplomaticReaction(next, 'camp_destroyed_nearby', actorCivId, mcId),
      settledState,
    );
  }

  const nextSequence = (state.commandSequence ?? 0) + 1;
  const nextState: GameState = {
    ...settledState,
    commandSequence: nextSequence,
  };
  const events = eventBuffer.drain();

  return {
    ok: true,
    state: nextState,
    commandSequence: nextSequence,
    events,
    outcome: {
      kind: 'unit:attack-target',
      targetKind: 'unit',
      mode: command.mode,
      attackerId: command.attackerId,
      targetUnitId,
      combatResult: execution.combatResult,
      presentation: execution.presentation,
      attackerDefeated: execution.attackerDefeated,
      defenderDefeated: execution.defenderDefeated,
      attackerCaptured: execution.attackerCaptured,
      defenderCaptured: execution.defenderCaptured,
      ...(execution.attackerCaptureKind !== undefined ? { attackerCaptureKind: execution.attackerCaptureKind } : {}),
      ...(execution.defenderCaptureKind !== undefined ? { defenderCaptureKind: execution.defenderCaptureKind } : {}),
      rewards: execution.rewards,
      pirateEvents: execution.pirateEvents,
      beastsSlain: execution.beastsSlain,
      ...(execution.campDestroyed !== undefined ? { campDestroyed: execution.campDestroyed } : {}),
      ...(execution.spyIdentifications !== undefined ? { spyIdentifications: execution.spyIdentifications } : {}),
      ...(declaredWarOnCivId !== undefined ? { declaredWarOnCivId } : {}),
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
  'unit:attack-target': reduceAttackTarget,
  'city:found': reduceFoundCity,
  'city:set-production': reduceSetCityProduction,
  'tech:select': reduceSelectTech,
  'crisis:resolve-choice': reduceResolveCrisisChoice,
  'diplomacy:action': reduceDiplomacyAction,
  'unit:action': (state, command) => reduceUnitAction(state, command, internalMovementPort),
  'empire:action': reduceEmpireAction,
  'espionage:action': reduceEspionageAction,
  'round:advance': reduceRoundAdvance,
};

const internalMovementPort: MovementCommandPort = {
  dispatchMove(moveState, request) {
    const result = dispatchCommand(moveState, createMoveUnitCommand({
      actor: request.actor,
      expectedRevision: { turn: moveState.turn, commandSequence: moveState.commandSequence ?? 0 },
      unitId: request.unitId,
      to: request.to,
      ...(request.foreignCityEntryId !== undefined ? { foreignCityEntryId: request.foreignCityEntryId } : {}),
    }));
    if (!result.ok) {
      if (result.movementRejection) return result.movementRejection;
      const unit = moveState.units[request.unitId];
      return {
        ok: false,
        from: unit ? { q: unit.position.q, r: unit.position.r } : { q: request.to.q, r: request.to.r },
        to: { q: request.to.q, r: request.to.r },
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
  },
};

/**
 * Pure, synchronous, deterministic command reducer (#2460 M2.1, #2461 M2.2, #2462 M2.3).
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
    case 'unit:attack-target':
      return COMMAND_HANDLERS['unit:attack-target'](state, validated.command);
    case 'city:found':
      return COMMAND_HANDLERS['city:found'](state, validated.command);
    case 'city:set-production':
      return COMMAND_HANDLERS['city:set-production'](state, validated.command);
    case 'tech:select':
      return COMMAND_HANDLERS['tech:select'](state, validated.command);
    case 'crisis:resolve-choice':
      return COMMAND_HANDLERS['crisis:resolve-choice'](state, validated.command);
    case 'diplomacy:action':
      return COMMAND_HANDLERS['diplomacy:action'](state, validated.command);
    case 'unit:action':
      return COMMAND_HANDLERS['unit:action'](state, validated.command);
    case 'empire:action':
      return COMMAND_HANDLERS['empire:action'](state, validated.command);
    case 'espionage:action':
      return COMMAND_HANDLERS['espionage:action'](state, validated.command);
    case 'round:advance':
      return COMMAND_HANDLERS['round:advance'](state, validated.command);
  }
}
