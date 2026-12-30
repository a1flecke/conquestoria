import { withMajorCiv, withUnit } from '@/domain/civs';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import {
  applyAutoExploreOrder,
  applyRestOrder,
  applyUnitPromotion,
  applyWorkerAction,
  buildUnitOccupancy,
  canSpendUnitAction,
  detachCargoForEmbarkedAssault,
  findPath,
  getBlockingMapEntityAt,
  getDeniedTerritoryOwners,
  getRestAvailability,
  hasHostileUnitAtCoord,
  performEstablishOutpost,
  restUnit,
  updateAndRefreshVisibility,
} from '@/domain/units';
import { getEmbarkedAssaultTarget } from '@/systems/attack-targeting';
import { getAmphibiousAssaultMultiplier } from '@/systems/combat-context';
import { canInspectCityForViewer } from '@/domain/visibility';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import {
  rebaseAircraft,
  resolveAirStrike,
  resolvePatrolMission,
  resolveReconMission,
  startIntercept,
} from '@/systems/air-operations-system';
import { executeAirAssault, executeParadrop } from '@/systems/airborne-system';
import { applyCampDestructionAtTarget } from '@/systems/barbarian-system';
import {
  beginMajorCityAssault,
  canUnitOccupyCity,
  majorCityCaptureEvents,
  recordCityCaptureCareerEvents,
  resolveMajorCityCapture,
} from '@/systems/city-capture-system';
import {
  issueBreach,
  issueLastStand,
  issueRally,
  issueSeizeTheMoment,
} from '@/systems/great-general-abilities';
import { describeGeneralAbilityMoment } from '@/systems/great-general-ability-presentation';
import { emitMinorCivLeagueNotices } from '@/systems/minor-civ-league-presentation';
import { applyDiplomaticReaction, conquestMinorCiv } from '@/systems/minor-civ-system';
import { applyPillageToState } from '@/systems/pillage-system';
import { assaultPirateEnclave } from '@/systems/pirate-actions';
import { usePropagandistAction } from '@/systems/propagandist-system';
import { minorCivQuestTransitionEvents } from '@/systems/quest-chain-system';
import { preach, PREACH_FAILURE_MESSAGES } from '@/systems/religion-system';
import { executeStrategicLaunch } from '@/systems/strategic-launch-execution-system';
import {
  fortifyUnitInState,
  removePlayerUnitFromState,
  skipUnitInState,
  unfortifyUnitInState,
} from '@/systems/unit-lifecycle-system';
import { applyUnitUpgradeToState } from '@/systems/unit-upgrade-system';
import type { MovementCommandPort } from '@/domain/units';
import { rejectCommand } from './city-tech-reducers';
import type { CommandResult } from './types';
import type {
  UnitActionCommand,
  UnitActionOutcome,
  UnitCommandAction,
} from './unit-action-types';

type ReducerGameState = CommandResult['state'];

function rejectUnitAction(
  state: ReducerGameState,
  actionKind: UnitCommandAction['kind'],
  reason: string,
  message?: string,
): Extract<CommandResult, { ok: false }> {
  return rejectCommand(state, 'illegal-unit-action', {
    detail: message ?? reason,
    unitActionRejection: { actionKind, reason, ...(message !== undefined ? { message } : {}) },
  });
}

export function reduceUnitAction(
  state: ReducerGameState,
  command: UnitActionCommand,
  movementPort: MovementCommandPort,
): CommandResult<UnitActionOutcome> {
  const { actor, action } = command;
  const eventBuffer = new GameEventBuffer();

  const accept = (
    nextRawState: ReducerGameState,
    outcome: Omit<UnitActionOutcome, 'kind' | 'actionKind'>,
  ): CommandResult<UnitActionOutcome> => {
    const nextSequence = (state.commandSequence ?? 0) + 1;
    const nextState: ReducerGameState = {
      ...nextRawState,
      commandSequence: nextSequence,
    };
    return {
      ok: true,
      state: nextState,
      commandSequence: nextSequence,
      events: eventBuffer.drain(),
      outcome: {
        kind: 'unit:action',
        actionKind: action.kind,
        ...outcome,
      },
    };
  };

  // World actor may execute barbarian pillage only.
  if (actor.kind === 'world') {
    if (action.kind !== 'pillage') {
      return rejectCommand(state, 'unauthorized-actor', {
        detail: `World actor cannot execute unit action ${action.kind}.`,
      });
    }
    const unit = state.units[action.unitId];
    if (!unit || unit.owner !== 'barbarian') {
      return rejectCommand(state, 'unauthorized-actor', {
        detail: 'World actor pillage requires a barbarian unit.',
      });
    }
    const result = applyPillageToState(state, action.unitId);
    if (!result.ok) {
      return rejectUnitAction(state, 'pillage', result.reason ?? 'nothing-to-pillage');
    }
    eventBuffer.enqueue(result.events);
    return accept(result.state, {
      ...(result.goldAwarded !== undefined ? { goldAwarded: result.goldAwarded } : {}),
    });
  }

  const actorCivId = actor.civId;
  const actorCiv = state.civilizations[actorCivId];
  if (!actorCiv || actorCiv.isEliminated) {
    return rejectCommand(state, 'unauthorized-actor', {
      detail: `Civilization ${actorCivId} is not active.`,
    });
  }

  switch (action.kind) {
    case 'upgrade': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'upgrade', 'missing-unit', 'Unit not found.');
      }
      const result = applyUnitUpgradeToState(state, action.unitId, action.targetType);
      if (!result.upgraded) {
        return rejectUnitAction(state, 'upgrade', result.reason ?? 'upgrade-unavailable', result.reason);
      }
      return accept(result.state, {});
    }

    case 'disband': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'disband', 'missing-unit', 'Unit not found.');
      }
      const removed = removePlayerUnitFromState(state, actorCivId, action.unitId, eventBuffer);
      if (removed === state) {
        return rejectUnitAction(state, 'disband', 'missing-unit', 'Unit not found.');
      }
      const refreshed = updateAndRefreshVisibility(removed, actorCivId);
      return accept(refreshed, { unitConsumed: true });
    }

    case 'skip': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'skip', 'missing-unit', 'Unit not found.');
      }
      const skipped = skipUnitInState(state, actorCivId, action.unitId);
      if (skipped === state) {
        return rejectUnitAction(state, 'skip', 'missing-unit', 'Unit not found.');
      }
      return accept(skipped, {});
    }

    case 'fortify': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'fortify', 'missing-unit', 'Unit not found.');
      }
      const next = action.fortified
        ? fortifyUnitInState(state, actorCivId, action.unitId)
        : unfortifyUnitInState(state, actorCivId, action.unitId);
      if (next === state) {
        return rejectUnitAction(state, 'fortify', 'missing-unit', 'Unit not found.');
      }
      return accept(next, {});
    }

    case 'rest': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'rest', 'missing-unit');
      }
      if (action.allowPostMove) {
        if (unit.hasActed || !getRestAvailability(unit.landSupply).canRest) {
          return rejectUnitAction(state, 'rest', 'rest-unavailable');
        }
        return accept(withUnit(state, restUnit(unit)), {});
      }
      const rest = applyRestOrder(state, action.unitId);
      if (!rest.ok) {
        return rejectUnitAction(state, 'rest', 'rest-unavailable', rest.reason);
      }
      return accept(rest.state, {});
    }

    case 'worker-action': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'worker-action', 'missing-unit');
      }
      const unitTileKey = hexKey(unit.position);
      if (action.expectedTileKey !== undefined && unitTileKey !== action.expectedTileKey) {
        return rejectUnitAction(state, 'worker-action', 'replacement-changed');
      }
      if (action.expectedExistingImprovement !== undefined) {
        const tile = state.map.tiles[unitTileKey];
        if (!tile || tile.improvement !== action.expectedExistingImprovement) {
          return rejectUnitAction(state, 'worker-action', 'replacement-changed');
        }
      }
      const result = applyWorkerAction(
        state,
        action.unitId,
        action.action,
        action.allowReplacement ? { allowReplacement: true } : undefined,
      );
      if (!result.ok) {
        return rejectUnitAction(state, 'worker-action', result.reason);
      }
      for (const event of result.events) {
        if (event.type === 'improvement:started') {
          eventBuffer.emit('improvement:started', event.payload);
        } else if (event.type === 'road:started') {
          eventBuffer.emit('road:started', event.payload);
        } else {
          eventBuffer.emit('unit:destroyed', event.payload);
        }
      }
      return accept(result.state, {
        message: result.message,
        unitConsumed: result.workerConsumed,
        workerLost: result.workerLost,
      });
    }

    case 'pillage': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'pillage', 'missing-unit');
      }
      if (action.expectedTileKey !== undefined && hexKey(unit.position) !== action.expectedTileKey) {
        return rejectUnitAction(state, 'pillage', 'confirmation-changed');
      }
      const result = applyPillageToState(state, action.unitId);
      if (!result.ok) {
        return rejectUnitAction(state, 'pillage', result.reason ?? 'nothing-to-pillage');
      }
      eventBuffer.enqueue(result.events);
      return accept(result.state, {
        ...(result.goldAwarded !== undefined ? { goldAwarded: result.goldAwarded } : {}),
      });
    }

    case 'establish-outpost': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'establish-outpost', 'unavailable-expedition');
      }
      const result = performEstablishOutpost(state, { civId: actorCivId, unitId: action.unitId });
      if (!result.ok) {
        return rejectUnitAction(state, 'establish-outpost', result.reason);
      }
      return accept(result.state, { unitConsumed: true });
    }

    case 'choose-promotion': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'choose-promotion', 'not-owner');
      }
      const result = applyUnitPromotion(state, action.unitId, action.promotionId, actorCivId);
      if (!result.ok) {
        return rejectUnitAction(state, 'choose-promotion', result.reason);
      }
      return accept(result.state, {});
    }

    case 'preach': {
      const unit = state.units[action.unitId];
      if (unit?.type !== 'missionary' || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'preach', 'missing-unit', 'Preach is no longer available.');
      }
      const result = preach(state, action.unitId, action.cityId);
      if (!result.ok) {
        const message = canInspectCityForViewer(state, actorCivId, action.cityId)
          ? PREACH_FAILURE_MESSAGES[result.reason]
          : 'Preach is no longer available.';
        return rejectUnitAction(state, 'preach', result.reason, message);
      }
      eventBuffer.enqueue(result.events);
      return accept(result.state, {
        unitConsumed: result.unitConsumed,
        converted: result.converted,
      });
    }

    case 'propagandist': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId || !canInspectCityForViewer(state, actorCivId, action.cityId)) {
        return rejectUnitAction(state, 'propagandist', 'unavailable-to-viewer');
      }
      const result = usePropagandistAction(state, action.unitId, action.action, action.cityId);
      if (!result.ok) {
        return rejectUnitAction(state, 'propagandist', result.reason);
      }
      return accept(result.state, { message: result.message });
    }

    case 'set-automation': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'set-automation', 'missing-unit');
      }
      const auto = action.automation;
      if (auto.mode === 'none') {
        if (!unit.automation) {
          return rejectUnitAction(state, 'set-automation', 'no-automation');
        }
        const { automation: _removed, ...withoutAutomation } = unit;
        return accept(withUnit(state, withoutAutomation), {});
      }
      if (auto.mode === 'journey') {
        const domain = UNIT_DEFINITIONS[unit.type].domain ?? 'land';
        const completedTechs = actorCiv.techState.completed;
        const path = findPath(unit.position, auto.destination, state.map, domain, {
          unit,
          completedTechs,
          deniedOwnerIds: getDeniedTerritoryOwners(state, unit),
        });
        if (!path || path.length < 2) {
          return rejectUnitAction(state, 'set-automation', 'no-path', 'No path to that destination.');
        }
        return accept(
          withUnit(state, { ...unit, automation: { mode: 'journey', destination: { q: auto.destination.q, r: auto.destination.r } } }),
          {},
        );
      }
      if (auto.mode === 'hold-siege') {
        const city = state.cities[auto.cityId];
        if (!city) {
          return rejectUnitAction(state, 'set-automation', 'missing-city');
        }
        return accept(
          withUnit(state, { ...unit, automation: { mode: 'hold-siege', cityId: auto.cityId, startedTurn: state.turn } }),
          {},
        );
      }
      // auto-explore
      const withAutomation = {
        ...unit,
        automation: {
          mode: 'auto-explore' as const,
          startedTurn: state.turn,
          lastTargets: unit.automation?.mode === 'auto-explore' ? unit.automation.lastTargets : [],
        },
      };
      let nextState = withUnit(state, withAutomation);
      if (auto.executeImmediately && withAutomation.movementPointsLeft > 0 && !withAutomation.hasActed) {
        const explored = applyAutoExploreOrder(nextState, action.unitId, {
          movementPort,
        });
        if (explored) {
          if (explored.ok) eventBuffer.enqueue(explored.events);
          if (explored.state !== nextState) {
            nextState = explored.state;
          }
        }
      }
      return accept(nextState, {});
    }

    case 'general-ability': {
      const general = state.units[action.generalUnitId];
      if (!general || general.owner !== actorCivId) {
        return rejectUnitAction(state, 'general-ability', 'missing-general');
      }
      const after = action.ability === 'rally'
        ? issueRally(state, action.generalUnitId)
        : action.ability === 'seize'
          ? issueSeizeTheMoment(state, action.generalUnitId, [...action.targetUnitIds])
          : action.ability === 'breach'
            ? issueBreach(state, action.generalUnitId, action.targetCityId)
            : issueLastStand(state, action.generalUnitId, action.targetCoord);
      if (after === state) {
        return rejectUnitAction(state, 'general-ability', 'ability-unavailable');
      }
      const moment = describeGeneralAbilityMoment(action.ability, state, after, action.generalUnitId);
      if (moment) {
        if (actor.kind === 'ai') {
          eventBuffer.emit('general:ai-command-used', {
            moment: { ...moment, generalName: '', summary: '' },
          });
        } else {
          eventBuffer.emit('general:command-used', { moment });
        }
      }
      return accept(after, {});
    }

    case 'air-operation': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'air-operation', 'missing-unit');
      }
      switch (action.op) {
        case 'intercept': {
          const result = startIntercept(state, action.unitId);
          if (!result.ok) {
            return rejectUnitAction(state, 'air-operation', result.reason);
          }
          return accept(result.state, {});
        }
        case 'rebase': {
          const result = rebaseAircraft(state, action.unitId, action.base);
          if (!result.ok) {
            return rejectUnitAction(state, 'air-operation', result.reason);
          }
          return accept(result.state, {});
        }
        case 'strike': {
          const result = resolveAirStrike(state, action.unitId, action.target, eventBuffer);
          if (!result.ok) {
            return rejectUnitAction(state, 'air-operation', result.reason);
          }
          if (result.spyIdentification) {
            eventBuffer.emit('combat:spy-identified', result.spyIdentification);
          }
          return accept(result.state, {});
        }
        case 'recon': {
          const result = resolveReconMission(state, action.unitId, action.target);
          if (!result.ok) {
            return rejectUnitAction(state, 'air-operation', result.reason);
          }
          return accept(result.state, {});
        }
        case 'patrol': {
          const result = resolvePatrolMission(state, action.unitId, action.target);
          if (!result.ok) {
            return rejectUnitAction(state, 'air-operation', result.reason);
          }
          return accept(result.state, {});
        }
        case 'paradrop': {
          const result = executeParadrop(state, action.unitId, action.target, eventBuffer);
          if (!result.ok) {
            return rejectUnitAction(state, 'air-operation', result.reason);
          }
          return accept(result.state, {
            ...(result.flak ? { flak: { damage: result.flak.damage, providerLabel: result.flak.providerLabel } } : {}),
            interception: Boolean(result.interception),
          });
        }
        case 'air-assault': {
          const result = executeAirAssault(state, action.unitId, action.target, eventBuffer);
          if (!result.ok) {
            return rejectUnitAction(state, 'air-operation', result.reason);
          }
          return accept(result.state, {
            ...(result.flak ? { flak: { damage: result.flak.damage, providerLabel: result.flak.providerLabel } } : {}),
            interception: Boolean(result.interception),
          });
        }
      }
    }

    case 'strategic-launch': {
      const targetCivId = state.cities[action.targetCityId]?.owner;
      const result = executeStrategicLaunch(state, actorCivId, action.targetCityId);
      if (!result.ok || !targetCivId) {
        return rejectUnitAction(state, 'strategic-launch', result.ok ? 'missing-target' : result.reason);
      }
      eventBuffer.emit('city:strategic-strike', {
        cityId: action.targetCityId,
        recipientCivId: targetCivId,
        actorCivId,
        goldLost: result.goldLost,
        garrisonHpLost: result.garrison?.hpLost,
        garrisonObservedByActor: result.garrison?.observedByActor,
      });
      return accept(result.state, {
        targetCivId,
        goldLost: result.goldLost,
        ...(result.garrison ? {
          garrisonHpLost: result.garrison.hpLost,
          garrisonObservedByActor: result.garrison.observedByActor,
        } : {}),
      });
    }

    case 'assault-camp': {
      const attacker = state.units[action.attackerId];
      const camp = state.barbarianCamps[action.campId];
      if (!attacker || attacker.owner !== actorCivId || !camp) {
        return rejectUnitAction(state, 'assault-camp', 'camp-unavailable', 'That camp is no longer within reach.');
      }
      const blockingEntity = getBlockingMapEntityAt(state, attacker, camp.position);
      const distance = mapDistance(state.map, attacker.position, camp.position);
      const occupancy = buildUnitOccupancy(state.units);
      const hasDefender = hasHostileUnitAtCoord(occupancy, camp.position, attacker.owner);
      if (
        !canSpendUnitAction(attacker, state.turn)
        || blockingEntity?.reason !== 'barbarian-camp'
        || blockingEntity.entityId !== action.campId
        || distance !== 1
        || hasDefender
      ) {
        return rejectUnitAction(state, 'assault-camp', 'camp-unavailable', 'That camp is no longer within reach.');
      }
      const spentState = withUnit(state, { ...attacker, hasActed: true, hasMoved: true, movementPointsLeft: 0 });
      const destroyedCamp = applyCampDestructionAtTarget(spentState, actorCivId, camp.position, state.turn);
      let settled = destroyedCamp.campId ? destroyedCamp.state : spentState;
      if (destroyedCamp.campId) {
        eventBuffer.enqueue(minorCivQuestTransitionEvents(destroyedCamp.questTransitions));
        settled = Object.keys(settled.minorCivs).reduce(
          (next, mcId) => applyDiplomaticReaction(next, 'camp_destroyed_nearby', actorCivId, mcId),
          settled,
        );
      }
      return accept(settled, {
        campId: destroyedCamp.campId,
        goldAwarded: destroyedCamp.reward,
      });
    }

    case 'conquer-minor-civ': {
      const minorCiv = state.minorCivs[action.minorCivId];
      if (!minorCiv || minorCiv.isDestroyed) {
        return rejectUnitAction(state, 'conquer-minor-civ', 'minor-civ-unavailable');
      }
      let working = state;
      if (action.unitId) {
        const unit = working.units[action.unitId];
        if (unit && unit.owner === actorCivId) {
          working = withUnit(working, { ...unit, movementPointsLeft: 0 });
        }
      }
      const conquered = conquestMinorCiv(working, action.minorCivId, actorCivId);
      emitMinorCivLeagueNotices(working, conquered.state, eventBuffer);
      eventBuffer.enqueue(minorCivQuestTransitionEvents(conquered.transitions));
      if (conquered.conquered) {
        eventBuffer.emit('minor-civ:destroyed', { minorCivId: action.minorCivId, conquerorId: actorCivId });
      }
      return accept(conquered.state, { conquered: conquered.conquered });
    }

    case 'begin-city-assault': {
      const city = state.cities[action.cityId];
      const attacker = state.units[action.attackerId];
      if (!city || !attacker || attacker.owner !== actorCivId || !canUnitOccupyCity(attacker)) {
        return rejectUnitAction(state, 'begin-city-assault', 'assault-unavailable');
      }
      let working = state;
      let attackerMultiplier = action.attackerMultiplier;
      if (action.embarkedAssault && !action.precedingCombat) {
        const legality = getEmbarkedAssaultTarget(working, action.attackerId, city.position, { viewerId: actorCivId });
        if (!legality.ok || legality.targetType !== 'city') {
          return rejectUnitAction(state, 'begin-city-assault', 'coastal-assault-unavailable', 'That coastal assault is no longer possible.');
        }
        attackerMultiplier = getAmphibiousAssaultMultiplier(working, attacker, city.position);
        const detached = detachCargoForEmbarkedAssault(working, action.attackerId);
        if (!detached.ok) {
          return rejectUnitAction(state, 'begin-city-assault', 'coastal-assault-unavailable', 'That coastal assault is no longer possible.');
        }
        working = detached.state;
      }
      const begun = beginMajorCityAssault(working, action.attackerId, action.cityId, {
        actor: actor.kind === 'human' ? 'player' : 'ai',
        civId: actorCivId,
        precedingCombat: action.precedingCombat,
        attackerMultiplier,
        movementPort,
      });
      if (!begun.ok) {
        // Note: a repelled assault still damages/spends the attacker, so commit begun.state when it changed.
        if (begun.state !== working) {
          return accept(begun.state, {
            assaultFailureReason: begun.reason,
            ...(begun.attackerHpLost !== undefined ? { attackerHpLost: begun.attackerHpLost } : {}),
          });
        }
        return rejectUnitAction(state, 'begin-city-assault', begun.reason);
      }
      eventBuffer.enqueue(begun.events);
      return accept(begun.state, { pendingCityCapture: begun.pending });
    }

    case 'finalize-city-capture': {
      const cityBefore = state.cities[action.pending.cityId];
      if (!cityBefore) {
        return rejectUnitAction(state, 'finalize-city-capture', 'missing-city');
      }
      const previousOwner = cityBefore.owner;
      const cityName = cityBefore.name;
      const resolved = resolveMajorCityCapture(
        state,
        action.pending.cityId,
        actorCivId,
        action.disposition,
        state.turn,
      );
      eventBuffer.enqueue(resolved.events);
      let nextState = recordCityCaptureCareerEvents(
        resolved.state,
        action.pending.cityId,
        cityName,
        actorCivId,
        action.pending.attackerId,
      );
      eventBuffer.enqueue(majorCityCaptureEvents(state, { ...resolved, state: nextState }, action.pending.cityId, actorCivId, previousOwner));
      if (resolved.outcome === 'occupied' && action.navalRaidingBonus) {
        nextState = withMajorCiv(nextState, actorCivId, current => ({
          ...current,
          gold: current.gold + 30,
        }));
      }
      return accept(nextState, {
        captureDisposition: resolved.outcome,
        goldAwarded: resolved.goldAwarded,
      });
    }

    case 'assault-pirate-hq': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectUnitAction(state, 'assault-pirate-hq', 'missing-unit', 'The assault is no longer available.');
      }
      const result = assaultPirateEnclave(state, action.factionId, action.unitId);
      if (!result.ok) {
        return rejectUnitAction(state, 'assault-pirate-hq', 'pirate-assault-unavailable', result.reason ?? 'The assault is no longer available.');
      }
      if (result.destroyed) {
        eventBuffer.emit('pirate:headquarters-destroyed', {
          factionId: action.factionId,
          viewerIds: [actorCivId],
        });
      }
      const bountyAwarded = result.events.find(event => event.type === 'faction-destroyed')?.bountyAwarded ?? 0;
      return accept(result.state, {
        destroyed: Boolean(result.destroyed),
        ...(result.damageToHeadquarters !== undefined ? { damageToHeadquarters: result.damageToHeadquarters } : {}),
        bountyAwarded,
      });
    }
  }
}
