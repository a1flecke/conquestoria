import type { GameState } from '@/core/types';
import {
  ENQUEUE_DENIAL_MESSAGES,
  enqueueCityProduction,
  formatCityFoundingBlockerMessage,
  getCityFoundingBlockers,
  getQueueableProductionForCity,
  QUEUE_COMMAND_DENIAL_MESSAGES,
  removeCityProductionCommand,
  reorderCityProductionCommand,
  setIdleProduction,
} from '@/domain/cities';
import { getCivilizationLiveness, isMinorCivAtWar, withCity, withUnit } from '@/domain/civs';
import { getCityMaterialProjection } from '@/domain/production';
import { withCivilizationContactsFromVisibility } from '@/domain/visibility';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import type { Result } from '@/kernel/result';
import { published } from '@/kernel/event-bus';
import { canonicalMapCoord, hexKey } from '@/kernel/hex-utils';
import { classifyOwner, isMajorCivOwner } from '@/kernel/owner-kind';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import { resolveUnitCityBombardment } from '@/systems/city-bombardment-system';
import { foundCityInState } from '@/systems/city-founding-system';
import { applyOpportunisticWarPenaltyIfCrisisStruck } from '@/systems/crisis-interaction-system';
import { declareMajorWar } from '@/systems/diplomacy-system';
import { resolveOpponentKind } from '@/systems/diplomacy-war';
import { setMinorCivWarState } from '@/systems/minor-civ-actions';
import { emitMinorCivLeagueNotices } from '@/systems/minor-civ-league-presentation';
import { applyPlannedRelocation } from '@/systems/pirate-behavior';
import { emitMinorCivQuestTransitions } from '@/systems/quest-chain-system';
import { rushBuyActiveProduction } from '@/systems/rush-buy-system';
import {
  abandonWorkerTask,
  applyPostStepVisibilityAndDiscovery,
  buildUnitOccupancy,
  executeUnitMove,
  type ExecuteUnitMoveOptions,
  getBlockingMapEntityKeysForOwner,
  getUnitIdsAtCoord,
  loadUnitOntoTransport,
  unloadUnitFromTransport,
  updateAndRefreshVisibility,
  validateUnitMove,
} from '@/domain/units';
import {
  executeBeastUnitAttack,
  executeMinorCivScuffleAttack,
  executeStampedeTrampleAttack,
  executeStandardUnitAttack,
} from '@/systems/unit-attack-execution';
import type {
  AttackCommandRejection,
  AttackTargetCommand,
  AttackTargetOutcome,
  BeastMoveCommand,
  BeastMoveOutcome,
  CommandActor,
  CommandRejectionReason,
  CommandResult,
  DisembarkUnitCommand,
  DisembarkUnitOutcome,
  EmbarkUnitCommand,
  EmbarkUnitOutcome,
  FoundCityCommand,
  FoundCityCommandRejection,
  FoundCityOutcome,
  GameCommand,
  MoveUnitCommand,
  MoveUnitOutcome,
  PirateArmadaRelocateCommand,
  PirateArmadaRelocateOutcome,
  ProductionCommandRejection,
  SetCityProductionCommand,
  SetCityProductionOutcome,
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
    readonly attackRejection?: AttackCommandRejection;
    readonly foundCityRejection?: FoundCityCommandRejection;
    readonly productionRejection?: ProductionCommandRejection;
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
    ...(extras?.attackRejection !== undefined ? { attackRejection: extras.attackRejection } : {}),
    ...(extras?.foundCityRejection !== undefined ? { foundCityRejection: extras.foundCityRejection } : {}),
    ...(extras?.productionRejection !== undefined ? { productionRejection: extras.productionRejection } : {}),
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
    emitMinorCivQuestTransitions(eventBuffer, war.transitions);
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

  const nextSequence = (state.commandSequence ?? 0) + 1;
  const nextState: GameState = {
    ...execution.state,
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

function reduceFoundCity(state: GameState, command: FoundCityCommand): CommandResult<FoundCityOutcome> {
  const settler = state.units[command.settlerId];
  if (!settler) {
    return rejectCommand(state, 'unknown-unit', { detail: `Settler ${command.settlerId} does not exist.` });
  }
  if (settler.type !== 'settler') {
    const message = 'Unit cannot found a city.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'not-settler', message },
    });
  }
  if (typeof settler.health === 'number' && (!Number.isFinite(settler.health) || settler.health <= 0)) {
    const message = 'Settler is not alive.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'not-living', message },
    });
  }
  if (settler.airBase) {
    const message = 'Settler cannot found a city while air-based.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'air-based', message },
    });
  }
  if (settler.transportId) {
    const message = 'Settler cannot found a city while aboard a transport.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'embarked', message },
    });
  }
  if (settler.hasActed || !Number.isFinite(settler.movementPointsLeft) || settler.movementPointsLeft <= 0) {
    const message = settler.hasActed ? 'Settler has already acted.' : 'Settler has no movement remaining.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'no-action-points', message },
    });
  }
  if (!getCivilizationLiveness(state, settler.owner).living) {
    const message = 'Settler owner is not living.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'not-living', message },
    });
  }
  const blockers = getCityFoundingBlockers(state, settler.position);
  if (blockers.length > 0) {
    const message = formatCityFoundingBlockerMessage(blockers);
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'blocked-site', message },
    });
  }

  const eventBuffer = new GameEventBuffer();
  let founded;
  try {
    founded = foundCityInState(state, command.settlerId, eventBuffer);
  } catch (error) {
    eventBuffer.discard();
    const message = error instanceof Error ? error.message : 'City cannot be founded here.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'blocked-site', message },
    });
  }

  // Refresh the founding civilization's vision and first-contact records atomically inside
  // the same command transaction so human and AI city founding share identical vision/contact
  // consequences (#2465 M2.5).
  const founderId = settler.owner;
  let nextState = updateAndRefreshVisibility(founded.state, founderId);
  const synced = withCivilizationContactsFromVisibility(nextState, founderId);
  nextState = synced.state;
  for (const contact of synced.contacts) {
    eventBuffer.emit('civilization:first-contact', contact);
  }

  const nextSequence = (state.commandSequence ?? 0) + 1;
  nextState = {
    ...nextState,
    commandSequence: nextSequence,
  };
  const foundedCity = nextState.cities[founded.cityId];
  const position = foundedCity?.position ?? settler.position;

  return {
    ok: true,
    state: nextState,
    commandSequence: nextSequence,
    events: eventBuffer.drain(),
    outcome: {
      kind: 'city:found',
      settlerId: command.settlerId,
      cityId: founded.cityId,
      cityName: foundedCity?.name ?? founded.cityId,
      position: { q: position.q, r: position.r },
      contactsDiscovered: synced.contacts.length,
    },
  };
}

function isQueuedItemInvalidForCity(
  state: GameState,
  cityId: string,
  index: number,
): boolean {
  const city = state.cities[cityId];
  const itemId = city?.productionQueue[index];
  if (!city || !itemId) return false;
  if (index === 0 && !getCityMaterialProjection(state, cityId).funded) {
    return true;
  }
  if (itemId.startsWith('legendary:')) return false;
  const queueable = getQueueableProductionForCity(state, cityId);
  if (!queueable) return true;
  const offered = queueable.buildings.some(b => b.id === itemId)
    || queueable.units.some(u => u.type === itemId);
  return !offered;
}

function reduceSetCityProduction(
  state: GameState,
  command: SetCityProductionCommand,
): CommandResult<SetCityProductionOutcome> {
  const city = state.cities[command.cityId];
  if (!city) {
    return rejectCommand(state, 'unknown-city', { detail: `City ${command.cityId} does not exist.` });
  }

  const { edit } = command;
  switch (edit.kind) {
    case 'enqueue': {
      const result = enqueueCityProduction(state, command.cityId, edit.itemId);
      if (!result.ok) {
        const message = ENQUEUE_DENIAL_MESSAGES[result.reason];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: result.reason, message },
        });
      }
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: GameState = { ...result.state, commandSequence: nextSequence };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: [],
        outcome: {
          kind: 'city:set-production',
          editKind: 'enqueue',
          cityId: command.cityId,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
          idleProduction: updatedCity.idleProduction ?? null,
        },
      };
    }
    case 'reorder': {
      const result = reorderCityProductionCommand(
        state,
        command.cityId,
        edit.fromIndex,
        edit.toIndex,
        edit.expectedQueueRevision,
      );
      if (!result.ok) {
        const message = QUEUE_COMMAND_DENIAL_MESSAGES[result.reason];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: result.reason, message },
        });
      }
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: GameState = { ...result.state, commandSequence: nextSequence };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: [],
        outcome: {
          kind: 'city:set-production',
          editKind: 'reorder',
          cityId: command.cityId,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
          idleProduction: updatedCity.idleProduction ?? null,
        },
      };
    }
    case 'remove': {
      const result = removeCityProductionCommand(
        state,
        command.cityId,
        edit.index,
        edit.expectedQueueRevision,
      );
      if (!result.ok) {
        const message = QUEUE_COMMAND_DENIAL_MESSAGES[result.reason];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: result.reason, message },
        });
      }
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: GameState = { ...result.state, commandSequence: nextSequence };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: [],
        outcome: {
          kind: 'city:set-production',
          editKind: 'remove',
          cityId: command.cityId,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
          idleProduction: updatedCity.idleProduction ?? null,
        },
      };
    }
    case 'invalidate': {
      const liveRevision = city.productionMaterials?.queueRevision ?? 0;
      if (edit.expectedQueueRevision !== liveRevision) {
        const message = QUEUE_COMMAND_DENIAL_MESSAGES['stale-revision'];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: 'stale-revision', message },
        });
      }
      if (edit.index < 0 || edit.index >= city.productionQueue.length) {
        const message = QUEUE_COMMAND_DENIAL_MESSAGES['invalid-index'];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: 'invalid-index', message },
        });
      }
      if (!isQueuedItemInvalidForCity(state, command.cityId, edit.index)) {
        const message = 'That queued item is still valid and funded.';
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: 'not-invalid', message },
        });
      }
      const result = removeCityProductionCommand(
        state,
        command.cityId,
        edit.index,
        edit.expectedQueueRevision,
      );
      if (!result.ok) {
        const message = QUEUE_COMMAND_DENIAL_MESSAGES[result.reason];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: result.reason, message },
        });
      }
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: GameState = { ...result.state, commandSequence: nextSequence };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: [],
        outcome: {
          kind: 'city:set-production',
          editKind: 'invalidate',
          cityId: command.cityId,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
          idleProduction: updatedCity.idleProduction ?? null,
        },
      };
    }
    case 'set-idle': {
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: GameState = {
        ...withCity(state, setIdleProduction(city, edit.mode)),
        commandSequence: nextSequence,
      };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: [],
        outcome: {
          kind: 'city:set-production',
          editKind: 'set-idle',
          cityId: command.cityId,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
          idleProduction: updatedCity.idleProduction ?? null,
        },
      };
    }
    case 'rush-buy': {
      const eventBuffer = new GameEventBuffer();
      const rushResult = rushBuyActiveProduction(
        state,
        city.owner,
        command.cityId,
        eventBuffer,
        edit.expectedOccurrence !== undefined
          ? { expectedOccurrence: edit.expectedOccurrence }
          : undefined,
      );
      if (!rushResult.ok) {
        eventBuffer.discard();
        return rejectCommand(state, 'illegal-production', {
          detail: rushResult.message,
          productionRejection: { kind: 'rush-buy', reason: rushResult.reason, message: rushResult.message },
        });
      }
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: GameState = {
        ...rushResult.state,
        commandSequence: nextSequence,
      };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: eventBuffer.drain(),
        outcome: {
          kind: 'city:set-production',
          editKind: 'rush-buy',
          cityId: command.cityId,
          itemId: rushResult.itemId,
          label: rushResult.label,
          cost: rushResult.cost,
          status: rushResult.status,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
        },
      };
    }
  }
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
  }
}
