import { getCapitalCity, requireMajorCiv, resolveCivDefinition, withMajorCiv, withUnit } from '@/domain/civs';
import { createUnit, findSpyReturnTile, removeUnits } from '@/domain/units';
import { seeTilesWithOtherEyes } from '@/domain/visibility';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import type { HexCoord } from '@/kernel/hex';
import { draftOf } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
import { modifyRelationship, recordSpyCaught } from '@/domain/diplomacy';
import { getInfiltrationTargetCity } from '@/systems/espionage-infiltration-target';
import { startMissionForCiv } from '@/systems/espionage-remote-targets';
import {
  attemptInfiltration,
  embedSpy,
  executeSpy,
  expelSpy,
  getSpyCaptureRelationshipPenalty,
  goPublicAboutIncident,
  recallSpy,
  resolveMissionResult,
  runCounterIntelSweep,
  setDisguise,
  startDebrief,
  startInterrogation,
  unembedSpy,
} from '@/systems/espionage-system';
import { rejectCommand } from './city-tech-reducers';
import type {
  EspionageActionCommand,
  EspionageActionOutcome,
  EspionageCommandAction,
} from './empire-action-types';
import type { CommandResult } from './types';

type ReducerGameState = CommandResult['state'];

function rejectEspionageAction(
  state: ReducerGameState,
  actionKind: EspionageCommandAction['kind'],
  reason: string,
  message?: string,
): Extract<CommandResult, { ok: false }> {
  return rejectCommand(state, 'illegal-espionage-action', {
    detail: message ?? reason,
    espionageActionRejection: { actionKind, reason, ...(message !== undefined ? { message } : {}) },
  });
}

export function reduceEspionageAction(
  state: ReducerGameState,
  command: EspionageActionCommand,
): CommandResult<EspionageActionOutcome> {
  if (command.actor.kind === 'world') {
    return rejectCommand(state, 'unauthorized-actor', {
      detail: 'World actor cannot execute espionage actions.',
    });
  }
  const actorCivId = command.actor.civId;
  const actorCiv = state.civilizations[actorCivId];
  if (!actorCiv || actorCiv.isEliminated) {
    return rejectCommand(state, 'unauthorized-actor', {
      detail: `Civilization ${actorCivId} is not active.`,
    });
  }
  const { action } = command;
  const eventBuffer = new GameEventBuffer();

  const accept = (
    nextRawState: ReducerGameState,
    outcome: Omit<EspionageActionOutcome, 'kind' | 'actionKind'>,
  ): CommandResult<EspionageActionOutcome> => {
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
        kind: 'espionage:action',
        actionKind: action.kind,
        ...outcome,
      },
    };
  };

  switch (action.kind) {
    case 'set-disguise': {
      const unit = state.units[action.spyId];
      const civEsp = state.espionage?.[actorCivId];
      const spy = civEsp?.spies[action.spyId];
      if (!unit || unit.hasActed || unit.owner !== actorCivId || !civEsp || !spy || spy.status !== 'idle') {
        return rejectEspionageAction(state, 'set-disguise', 'spy-unavailable');
      }
      const withEsp: ReducerGameState = {
        ...state,
        espionage: { ...state.espionage, [actorCivId]: setDisguise(civEsp, action.spyId, action.disguise) },
      };
      const next = action.disguise !== null
        ? withUnit(withEsp, { ...unit, hasActed: true, movementPointsLeft: 0 })
        : withEsp;
      return accept(next, {});
    }

    case 'infiltrate': {
      const unit = state.units[action.spyId];
      const civEsp = state.espionage?.[actorCivId];
      if (!unit || unit.owner !== actorCivId || !civEsp) {
        return rejectEspionageAction(state, 'infiltrate', 'spy-unavailable');
      }
      const targetCity = getInfiltrationTargetCity(state, unit);
      if (!targetCity) {
        return rejectEspionageAction(state, 'infiltrate', 'no-target-city');
      }
      const alreadyInside = Object.values(civEsp.spies).some(
        s => s.infiltrationCityId === targetCity.id && (s.status === 'stationed' || s.status === 'on_mission'),
      );
      if (alreadyInside) {
        return rejectEspionageAction(state, 'infiltrate', 'already-inside');
      }
      const cityCI = state.espionage[targetCity.owner]?.counterIntelligence[targetCity.id] ?? 0;
      const seedPrefix = command.actor.kind === 'ai' ? 'ai-infiltrate' : 'infiltrate';
      const seed = `${seedPrefix}-${state.gameId ?? 'legacy'}-${action.spyId}-${state.turn}`;
      const result = attemptInfiltration(
        civEsp, action.spyId, unit.type, targetCity.id, targetCity.position, cityCI, seed,
      );
      const spyAfterAttempt = result.civEsp.spies[action.spyId];
      const civEspWithTarget = spyAfterAttempt
        ? {
            ...result.civEsp,
            spies: { ...result.civEsp.spies, [action.spyId]: { ...spyAfterAttempt, targetCivId: targetCity.owner } },
          }
        : result.civEsp;

      let scoutedTiles: HexCoord[] = [];
      let spyLeavesMap = false;
      let nextBase: ReducerGameState = {
        ...state,
        espionage: { ...state.espionage, [actorCivId]: civEspWithTarget },
      };

      if (result.removeUnitFromMap) {
        spyLeavesMap = true;
        scoutedTiles = result.era1ScoutResult !== undefined
          ? resolveMissionResult('scout_area', targetCity.owner, targetCity.id, state, actorCivId, action.spyId).tilesToReveal ?? []
          : [];
        eventBuffer.emit('espionage:spy-infiltrated', {
          civId: actorCivId,
          spyId: action.spyId,
          cityId: targetCity.id,
        });
      } else if (result.caught) {
        spyLeavesMap = true;
        eventBuffer.emit('espionage:spy-caught-infiltrating', {
          capturingCivId: targetCity.owner,
          spyOwner: actorCivId,
          spyId: action.spyId,
          cityId: targetCity.id,
        });
      } else {
        nextBase = withUnit(nextBase, { ...unit, hasActed: true, movementPointsLeft: 0 });
      }

      const afterAttempt = seeTilesWithOtherEyes(nextBase, actorCivId, scoutedTiles);
      const finalState = spyLeavesMap
        ? removeUnits(afterAttempt, [action.spyId], { reason: 'consumed' }).state
        : afterAttempt;
      return accept(finalState, {
        infiltrated: result.removeUnitFromMap,
        caught: result.caught,
        scoutedCount: scoutedTiles.length,
        cooldownTurns: result.civEsp.spies[action.spyId]?.cooldownTurns ?? 3,
        cityName: targetCity.name,
      });
    }

    case 'embed': {
      const civEsp = state.espionage?.[actorCivId];
      if (!civEsp) {
        return rejectEspionageAction(state, 'embed', 'spy-unavailable');
      }
      const unit = state.units[action.spyId];
      const city = action.cityId !== undefined
        ? state.cities[action.cityId]
        : unit
          ? Object.values(state.cities).find(
              c => c.owner === actorCivId && c.position.q === unit.position.q && c.position.r === unit.position.r,
            )
          : undefined;
      if (!city || city.owner !== actorCivId) {
        return rejectEspionageAction(state, 'embed', 'invalid-city');
      }
      if (action.cityId === undefined && (!unit || unit.owner !== actorCivId)) {
        return rejectEspionageAction(state, 'embed', 'spy-unavailable');
      }
      const withEsp: ReducerGameState = {
        ...state,
        espionage: {
          ...state.espionage,
          [actorCivId]: embedSpy(civEsp, action.spyId, city.id, city.position),
        },
      };
      const finalState = unit ? removeUnits(withEsp, [action.spyId], { reason: 'consumed' }).state : withEsp;
      return accept(finalState, { cityName: city.name });
    }

    case 'start-mission': {
      const bonusEffect = resolveCivDefinition(state, actorCiv.civType)?.bonusEffect;
      const started = startMissionForCiv(
        state,
        actorCivId,
        action.spyId,
        action.mission,
        bonusEffect,
        action.targetCivId,
        action.targetCityId,
      );
      if (!started.ok) {
        return rejectEspionageAction(state, 'start-mission', started.reason);
      }
      const next: ReducerGameState = {
        ...state,
        espionage: { ...state.espionage, [actorCivId]: started.state },
      };
      if (command.actor.kind === 'ai') {
        const mission = started.state.spies[action.spyId]?.currentMission;
        if (mission) {
          eventBuffer.emit('espionage:mission-started', {
            civId: actorCivId,
            spyId: action.spyId,
            missionType: mission.type,
          });
        }
      }
      return accept(next, {});
    }

    case 'recall': {
      const civEsp = state.espionage?.[actorCivId];
      if (!civEsp || !civEsp.spies[action.spyId]) {
        return rejectEspionageAction(state, 'recall', 'spy-not-found');
      }
      const next: ReducerGameState = {
        ...state,
        espionage: { ...state.espionage, [actorCivId]: recallSpy(civEsp, action.spyId) },
      };
      return accept(next, {});
    }

    case 'debrief': {
      const civEsp = state.espionage?.[actorCivId];
      if (!civEsp) {
        return rejectEspionageAction(state, 'debrief', 'spy-not-found');
      }
      const result = startDebrief(civEsp, action.spyId, state.turn);
      if (!result.ok) {
        return rejectEspionageAction(state, 'debrief', result.reason);
      }
      const next: ReducerGameState = {
        ...state,
        espionage: { ...state.espionage, [actorCivId]: result.state },
      };
      return accept(next, {});
    }

    case 'exfiltrate': {
      const ownerEsp = state.espionage?.[actorCivId];
      const spy = ownerEsp?.spies[action.spyId];
      if (!ownerEsp || !spy || spy.status !== 'stationed') {
        return rejectEspionageAction(state, 'exfiltrate', 'spy-unavailable');
      }
      const capital = getCapitalCity(state, actorCivId);
      if (!capital) {
        return rejectEspionageAction(state, 'exfiltrate', 'no-capital', 'Cannot exfiltrate — no capital found.');
      }
      const spawnPos = findSpyReturnTile(state, actorCivId, spy.unitType, capital.position);
      if (!spawnPos) {
        return rejectEspionageAction(state, 'exfiltrate', 'no-spawn-tile', 'Cannot exfiltrate — no free tile near capital.');
      }
      const idCounters = draftOf(state.idCounters);
      const newUnit = createUnit(spy.unitType, actorCivId, spawnPos, idCounters);
      const updatedSpy = {
        ...spy,
        id: newUnit.id,
        status: 'cooldown' as const,
        cooldownTurns: 8,
        infiltrationCityId: null,
        cityVisionTurnsLeft: 0,
        targetCivId: null,
        cooldownMode: undefined,
      };
      const { [action.spyId]: _old, ...rest } = ownerEsp.spies;
      const next: ReducerGameState = {
        ...withMajorCiv(withUnit(state, newUnit), actorCivId, current => ({ ...current, units: [...current.units, newUnit.id] })),
        idCounters,
        espionage: { ...state.espionage, [actorCivId]: { ...ownerEsp, spies: { ...rest, [newUnit.id]: updatedSpy } } },
      };
      return accept(next, {});
    }

    case 'toggle-cooldown-mode': {
      const civEsp = state.espionage?.[actorCivId];
      const spy = civEsp?.spies[action.spyId];
      if (!civEsp || !spy || spy.status !== 'cooldown') {
        return rejectEspionageAction(state, 'toggle-cooldown-mode', 'spy-unavailable');
      }
      const nextMode: 'stay_low' | 'passive_observe' =
        (spy.cooldownMode ?? 'stay_low') === 'passive_observe' ? 'stay_low' : 'passive_observe';
      const next: ReducerGameState = {
        ...state,
        espionage: {
          ...state.espionage,
          [actorCivId]: {
            ...civEsp,
            spies: { ...civEsp.spies, [action.spyId]: { ...spy, cooldownMode: nextMode } },
          },
        },
      };
      return accept(next, {});
    }

    case 'unembed': {
      const ownerEsp = state.espionage?.[actorCivId];
      const spy = ownerEsp?.spies[action.spyId];
      if (!ownerEsp || !spy || spy.status !== 'embedded' || !spy.targetCityId) {
        return rejectEspionageAction(state, 'unembed', 'spy-unavailable');
      }
      const city = state.cities[spy.targetCityId];
      if (!city) {
        return rejectEspionageAction(state, 'unembed', 'missing-city');
      }
      const spawnPos = findSpyReturnTile(state, actorCivId, spy.unitType, city.position);
      if (!spawnPos) {
        return rejectEspionageAction(state, 'unembed', 'no-spawn-tile', `Cannot recall — no free tile near ${city.name}.`);
      }
      const idCounters = draftOf(state.idCounters);
      const newUnit = createUnit(spy.unitType, actorCivId, spawnPos, idCounters);
      const unembedded = unembedSpy(ownerEsp, action.spyId);
      const rekeyed = { ...requireIndex(unembedded.spies, action.spyId), id: newUnit.id };
      const { [action.spyId]: _old, ...rest } = unembedded.spies;
      const next: ReducerGameState = {
        ...withMajorCiv(withUnit(state, newUnit), actorCivId, current => ({ ...current, units: [...current.units, newUnit.id] })),
        idCounters,
        espionage: { ...state.espionage, [actorCivId]: { ...unembedded, spies: { ...rest, [newUnit.id]: rekeyed } } },
      };
      return accept(next, { cityName: city.name });
    }

    case 'sweep': {
      const result = runCounterIntelSweep(state, actorCivId, action.spyId);
      if (!result.ok) {
        return rejectEspionageAction(state, 'sweep', result.reason);
      }
      eventBuffer.enqueue(result.events);
      return accept(result.state, { expelledSpyIds: result.expelledSpyIds });
    }

    case 'go-public': {
      const result = goPublicAboutIncident(state, actorCivId, action.incidentId);
      if (!result.ok) {
        return rejectEspionageAction(state, 'go-public', result.reason);
      }
      eventBuffer.emit('espionage:went-public', {
        civId: actorCivId,
        culpritCivId: result.culpritCivId,
        partnerCivIds: result.partnerCivIds,
        missionType: result.missionType,
      });
      return accept(result.state, {});
    }

    case 'capture-verdict': {
      const captorEsp = state.espionage?.[actorCivId];
      const ownerEsp = state.espionage?.[action.spyOwner];
      const spy = ownerEsp?.spies[action.spyId];
      if (!captorEsp || !ownerEsp || !spy) {
        return rejectEspionageAction(state, 'capture-verdict', 'spy-not-found');
      }
      const distanceToCity = spy.infiltrationCityId ? 0 : 1;
      const relPenalty = getSpyCaptureRelationshipPenalty(distanceToCity);

      if (action.verdict === 'expel') {
        const updatedOwnerEsp = expelSpy(ownerEsp, action.spyId, 15);
        const capital = getCapitalCity(state, action.spyOwner);
        const homeTile = capital
          ? findSpyReturnTile(state, action.spyOwner, spy.unitType, capital.position)
          : null;
        let expelledSpyId = action.spyId;
        let working = state;
        if (homeTile) {
          const idCounters = draftOf(working.idCounters);
          const newUnit = createUnit(spy.unitType, action.spyOwner, homeTile, idCounters);
          const { [action.spyId]: _old, ...rest } = updatedOwnerEsp.spies;
          working = {
            ...withMajorCiv(withUnit(working, newUnit), action.spyOwner, current => ({
              ...current,
              units: [...current.units, newUnit.id],
            })),
            idCounters,
            espionage: {
              ...working.espionage,
              [action.spyOwner]: {
                ...updatedOwnerEsp,
                spies: { ...rest, [newUnit.id]: { ...requireIndex(updatedOwnerEsp.spies, action.spyId), id: newUnit.id } },
              },
            },
          };
          expelledSpyId = newUnit.id;
        } else {
          working = {
            ...working,
            espionage: { ...working.espionage, [action.spyOwner]: updatedOwnerEsp },
          };
        }
        const expelTurn = working.turn;
        const settled: ReducerGameState = {
          ...working,
          civilizations: {
            ...working.civilizations,
            [actorCivId]: {
              ...requireMajorCiv(working.civilizations, actorCivId, 'expel captured spy'),
              diplomacy: recordSpyCaught(modifyRelationship(
                requireMajorCiv(working.civilizations, actorCivId, 'expel captured spy').diplomacy, action.spyOwner, relPenalty,
              ), action.spyOwner, expelTurn),
            },
            [action.spyOwner]: {
              ...requireMajorCiv(working.civilizations, action.spyOwner, 'expel captured spy'),
              diplomacy: recordSpyCaught(modifyRelationship(
                requireMajorCiv(working.civilizations, action.spyOwner, 'expel captured spy').diplomacy, actorCivId, relPenalty,
              ), actorCivId, expelTurn),
            },
          },
        };
        eventBuffer.emit('espionage:spy-expelled', {
          civId: action.spyOwner,
          spyId: expelledSpyId,
          spyName: spy.name,
          fromCivId: actorCivId,
          cooldownTurns: 15,
        });
        return accept(settled, { spyName: spy.name });
      }

      if (action.verdict === 'execute') {
        const executeTurn = state.turn;
        const settled: ReducerGameState = {
          ...state,
          espionage: {
            ...state.espionage,
            [action.spyOwner]: executeSpy(ownerEsp, action.spyId),
          },
          civilizations: {
            ...state.civilizations,
            [actorCivId]: {
              ...requireMajorCiv(state.civilizations, actorCivId, 'execute captured spy'),
              diplomacy: recordSpyCaught(modifyRelationship(
                requireMajorCiv(state.civilizations, actorCivId, 'execute captured spy').diplomacy, action.spyOwner, relPenalty * 2,
              ), action.spyOwner, executeTurn),
            },
            [action.spyOwner]: {
              ...requireMajorCiv(state.civilizations, action.spyOwner, 'execute captured spy'),
              diplomacy: recordSpyCaught(modifyRelationship(
                requireMajorCiv(state.civilizations, action.spyOwner, 'execute captured spy').diplomacy, actorCivId, relPenalty * 2,
              ), actorCivId, executeTurn),
            },
          },
        };
        eventBuffer.emit('espionage:spy-executed', {
          executingCivId: actorCivId,
          spyOwner: action.spyOwner,
          spyId: action.spyId,
          spyName: spy.name,
        });
        return accept(settled, { spyName: spy.name });
      }

      // interrogate
      const settled: ReducerGameState = {
        ...state,
        espionage: {
          ...state.espionage,
          [actorCivId]: startInterrogation(captorEsp, action.spyId, action.spyOwner),
          [action.spyOwner]: {
            ...ownerEsp,
            spies: {
              ...ownerEsp.spies,
              [action.spyId]: { ...spy, status: 'interrogated', currentMission: null },
            },
          },
        },
      };
      return accept(settled, { spyName: spy.name });
    }
  }
}
