import { draftOf } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { getCapitalCity, requireMajorCiv, resolveCivDefinition, withMajorCiv, withUnit } from '@/domain/civs';
import { modifyRelationship, recordSpyCaught } from '@/systems/diplomacy-state';
import { getInfiltrationTargetCity, hasSpyInsideCity } from '@/systems/espionage-infiltration-target';
import { withEspionageCiv } from '@/systems/espionage-record';
import { getRemoteMissionTargetDenial, startMissionForCiv } from '@/systems/espionage-remote-targets';
import {
  attemptInfiltration,
  embedSpy,
  executeSpy,
  expelSpy,
  getMissionStartDenial,
  getSpyCaptureRelationshipPenalty,
  isOperationEffectFullyActive,
  isSpyUnitType,
  resolveMissionResult,
  runCounterIntelSweep,
  startDebrief,
  startInterrogation,
} from '@/systems/espionage-system';
import { seeTilesWithOtherEyes } from '@/domain/visibility';
import { createUnit } from '@/systems/unit-lifecycle';
import { removeUnits } from '@/systems/unit-removal-system';
import { findSpyReturnTile } from '@/systems/unit-spawn-placement';
import {
  chooseAiSpyTarget,
  emitAiMissionStarted,
  rankAiMissions,
  shouldAiStationDefensiveSpy,
} from './ai-spy-decisions';
import { moveIdleSpies } from './ai-spy-travel';
import { ownCiv, type AITurn, type GameState, type UnitType } from './ai-turn-agenda';

/**
 * Turns between an AI guard's counter-intelligence sweeps of its city. A sweep catches each infiltrator at
 * 40% or more, so sweeping every turn left a rival's spy almost no time in an AI city; one sweep in five
 * turns is still well above the passive detection a spy otherwise risks.
 */
export const AI_SWEEP_INTERVAL_TURNS = 5;

export function stationDefensiveSpy(state: GameState, { civId }: AITurn): GameState {
  let next = state;
  if (shouldAiStationDefensiveSpy(next, civId)) {
    const capital = getCapitalCity(next, civId);
    const espState = next.espionage?.[civId];
    const idleSpy = espState ? Object.values(espState.spies).find(spy => spy.status === 'idle') : undefined;
    if (capital && idleSpy) {
      next = withEspionageCiv(next, civId, embedSpy(
        requireIndex(next.espionage!, civId),
        idleSpy.id,
        capital.id,
        capital.position,
      ));
      // Remove unit from map — embedded spy goes off-map ('consumed': its espionage record IS the spy now)
      next = removeUnits(next, [idleSpy.id], { reason: 'consumed' }).state;
    }
  }
  return next;
}

/** A spy guarding one of the civ's cities sweeps it every AI_SWEEP_INTERVAL_TURNS, through the player's own command. */
export function sweepCities(state: GameState, { civId, bus }: AITurn): GameState {
  let next = state;
  for (const guard of Object.values(next.espionage?.[civId]?.spies ?? {}).sort((a, b) => a.id.localeCompare(b.id))) {
    if (guard.status !== 'embedded') continue;
    if (guard.lastSweepTurn !== undefined && next.turn - guard.lastSweepTurn < AI_SWEEP_INTERVAL_TURNS) continue;
    const sweep = runCounterIntelSweep(next, civId, guard.id, bus);
    if (sweep.ok) next = sweep.state;
  }
  return next;
}

export function infiltrateCities(state: GameState, { civId, bus, prepared }: AITurn): GameState {
  let next = state;
  if (!next.espionage?.[civId]) return next;
  // 1) Move idle spy units toward nearest enemy city
  next = moveIdleSpies(next, civId, prepared.perception.knownCities, bus);

  // 2) Attempt infiltration when a spy stands next to an enemy city
  const spyIdsThisTurn = ownCiv(next, civId).units.filter(
    id => next.units[id] && isSpyUnitType(next.units[id].type),
  );
  for (const spyUnitId of spyIdsThisTurn) {
    const spyUnit = next.units[spyUnitId];
    if (!spyUnit) continue;
    const cityHere = getInfiltrationTargetCity(next, spyUnit);
    if (!cityHere) continue;
    const civEspNow = next.espionage?.[civId];
    if (!civEspNow) continue;
    const spyRec = civEspNow.spies[spyUnitId];
    if (!spyRec || spyRec.status !== 'idle') continue;
    if (hasSpyInsideCity(civEspNow, cityHere.id)) continue;
    const cityCI = next.espionage?.[cityHere.owner]?.counterIntelligence[cityHere.id] ?? 0;
    const infSeed = `ai-infiltrate-${next.gameId ?? 'legacy'}-${spyUnitId}-${next.turn}`;
    const result = attemptInfiltration(civEspNow, spyUnitId, spyUnit.type as UnitType, cityHere.id, cityHere.position, cityCI, infSeed);
    const spyAfterAttempt = requireIndex(result.civEsp.spies, spyUnitId);
    next = withEspionageCiv(next, civId, {
      ...result.civEsp,
      spies: { ...result.civEsp.spies, [spyUnitId]: { ...spyAfterAttempt, targetCivId: cityHere.owner } },
    });
    if (result.removeUnitFromMap) {
      // An era-1 scout also reports the land around the city, exactly as the player's does.
      if (result.era1ScoutResult !== undefined) {
        const tilesToReveal = resolveMissionResult('scout_area', cityHere.owner, cityHere.id, next, civId, spyUnitId).tilesToReveal ?? [];
        next = seeTilesWithOtherEyes(next, civId, tilesToReveal);
      }
      next = removeUnits(next, [spyUnitId], { reason: 'consumed' }).state;
      bus.emit('espionage:spy-infiltrated', { civId, spyId: spyUnitId, cityId: cityHere.id });
    } else if (result.caught) {
      // Caught, not killed: the record stays (status 'captured'), so the unit is consumed, not destroyed.
      next = removeUnits(next, [spyUnitId], { reason: 'consumed' }).state;
      bus.emit('espionage:spy-caught-infiltrating', {
        capturingCivId: cityHere.owner, spyOwner: civId, spyId: spyUnitId, cityId: cityHere.id,
      });
    } else {
      // Failed but not caught: the spy lies low where it stands, next to the city.
      next = withUnit(next, { ...spyUnit, hasActed: true, movementPointsLeft: 0 });
    }
  }

  // 2b) A spy the civ was told was captured, and that is back at work, may have been turned: debrief it before
  // trusting it again. Uses only what the owner was told (`capturedOnTurn`), never whether it really was turned.
  for (const spy of Object.values(requireIndex(next.espionage!, civId).spies).sort((a, b) => a.id.localeCompare(b.id))) {
    if (spy.capturedOnTurn === undefined || spy.capturedOnTurn <= (spy.lastDebriefTurn ?? -1)) continue;
    const debrief = startDebrief(requireIndex(next.espionage!, civId), spy.id, next.turn);
    if (debrief.ok) next = withEspionageCiv(next, civId, debrief.state);
  }

  // 3) Stationed-inside (infiltrationCityId) spies issue missions
  const civEspForMission = next.espionage?.[civId];
  if (civEspForMission) {
    // #419 PR 3: an infiltrated spy now follows the same personality/intent ranking as every other AI mission
    // (it used to pick uniformly at random, so a peaceful AI ran cyber attacks as often as a gather_intel).
    // rankAiMissions already excludes sabotage_relief (human-initiated only, #526 MR7); scout_area is a
    // map-reveal mission that is pointless for a spy already inside a city. The first mission the start gate
    // accepts is used, so a refused top choice falls through instead of idling the spy.
    const infiltrationMissions = rankAiMissions(next, civId).filter(m => m !== 'scout_area');
    if (infiltrationMissions.length > 0) {
      for (const spy of Object.values(civEspForMission.spies)) {
        if (spy.status !== 'stationed' || !spy.infiltrationCityId) continue;
        const city = next.cities[spy.infiltrationCityId];
        if (!city) continue;
        for (const missionType of infiltrationMissions) {
          if (getMissionStartDenial(civEspForMission, spy.id, missionType, city.owner, city.id)
            || getRemoteMissionTargetDenial(next, civId, missionType, city.owner, city.id)) continue;
          // #419: a full-strength lockout/penalty cannot be improved by repeating
          // the operation, so try the next-best mission instead of wasting this spy.
          if (isOperationEffectFullyActive(next, missionType, city.owner, city.id)) continue;
          const started = startMissionForCiv(
            next, civId, spy.id, missionType, undefined, city.owner, city.id,
          );
          if (!started.ok) continue; // not eligible for this mission — try the next best
          next = withEspionageCiv(next, civId, started.state);
          emitAiMissionStarted(bus, civId, spy.id, started.state);
          break;
        }
      }
    }
  }
  return next;
}

export function startSpyMissions(state: GameState, { civId, bus, prepared }: AITurn): GameState {
  let next = state;
  // Start missions for spies that are actually free to run one (#1722). `embedded`,
  // `captured` and `cooldown` spies can start nothing, so ranking a mission for them only
  // repeated a placed-spy request every round that could never be accepted.
  const espState = next.espionage?.[civId];
  if (espState) {
    const rankedMissions = rankAiMissions(next, civId);
    for (const spy of Object.values(espState.spies)) {
      if (spy.currentMission) continue;
      if (!['idle', 'stationed'].includes(spy.status)) continue;
      const target = spy.targetCivId && spy.targetCityId
        ? { civId: spy.targetCivId, cityId: spy.targetCityId }
        : chooseAiSpyTarget(next, civId, prepared.perception);
      if (!target) continue;
      for (const missionType of rankedMissions) {
        // A placed-spy mission needs the spy already inside a foreign city; a remote-capable
        // one can be run from home. Walking the ranking is what lets a mobile spy work at all
        // when its favourite mission is placed -- a refused top choice falls through instead
        // of idling the spy.
        if (getMissionStartDenial(espState, spy.id, missionType, target.civId, target.cityId)
          || getRemoteMissionTargetDenial(next, civId, missionType, target.civId, target.cityId)) continue;
        // Repeating a fully active lockout/penalty only overwrites the timer with the same value.
        if (isOperationEffectFullyActive(next, missionType, target.civId, target.cityId)) continue;
        // #1780: the same remote-target gate as the player's panel (met empire, found city).
        const started = startMissionForCiv(
          next,
          civId,
          spy.id,
          missionType,
          resolveCivDefinition(next, next.civilizations[civId]?.civType ?? '')?.bonusEffect,
          target.civId,
          target.cityId,
        );
        if (!started.ok) continue;
        next = withEspionageCiv(next, civId, started.state);
        emitAiMissionStarted(bus, civId, spy.id, started.state);
        break;
      }
    }
  }
  return next;
}

export function judgeCapturedSpies(state: GameState, { civId, bus }: AITurn): GameState {
  let next = state;
  const civ = ownCiv(next, civId);
  const captureRng = createSimulationRng(next, {
    domain: 'ai-capture',
    actorId: civId,
  });
  for (const [victimCivId, victimEsp] of Object.entries(next.espionage ?? {}).sort(([left], [right]) => left.localeCompare(right))) {
    if (victimCivId === civId) continue;
    const capturedByMe = Object.values(victimEsp.spies)
      .filter(s => s.status === 'captured' && s.targetCivId === civId)
      .sort((left, right) => left.id.localeCompare(right.id));
    for (const capturedSpy of capturedByMe) {
      const rel = civ.diplomacy.relationships[victimCivId] ?? 50;
      const atWar = civ.diplomacy.atWarWith.includes(victimCivId)
        || next.civilizations[victimCivId]?.diplomacy.atWarWith.includes(civId) === true;
      let verdict: 'expel' | 'execute' | 'interrogate';
      if (atWar) {
        verdict = captureRng() < 0.5 ? 'execute' : 'interrogate';
      } else if (rel < 30) {
        verdict = captureRng() < 0.4 ? 'interrogate' : 'expel';
      } else {
        verdict = 'expel';
      }

      const distanceToCity = capturedSpy.infiltrationCityId ? 0 : 1;
      const relPenalty = getSpyCaptureRelationshipPenalty(distanceToCity);

      if (verdict === 'expel') {
        const updatedOwnerEsp = expelSpy(requireIndex(next.espionage!, victimCivId), capturedSpy.id, 15);
        let expelledSpyId = capturedSpy.id;
        const capital = getCapitalCity(next, victimCivId);
        const homeTile = capital
          ? findSpyReturnTile(next, victimCivId, capturedSpy.unitType, capital.position)
          : null;
        if (homeTile) {
          const idCounters = draftOf(next.idCounters);
          const newUnit = createUnit(capturedSpy.unitType, victimCivId, homeTile, idCounters);
          expelledSpyId = newUnit.id;
          next = {
            ...withMajorCiv(withUnit(next, newUnit), victimCivId, current => ({
              ...current,
              units: [...current.units, newUnit.id],
            })),
            idCounters,
          };
          const { [capturedSpy.id]: _old, ...rest } = updatedOwnerEsp.spies;
          next = {
            ...next,
            espionage: {
              ...next.espionage,
              [victimCivId]: {
                ...updatedOwnerEsp,
                spies: { ...rest, [newUnit.id]: { ...requireIndex(updatedOwnerEsp.spies, capturedSpy.id), id: newUnit.id } },
              },
            },
          };
        } else {
          next = { ...next, espionage: { ...next.espionage, [victimCivId]: updatedOwnerEsp } };
        }
        // Bilateral diplomacy: captor's view of victim AND victim's view of captor
        next = {
          ...next,
          civilizations: {
            ...next.civilizations,
            [civId]: {
              ...ownCiv(next, civId),
              diplomacy: recordSpyCaught(modifyRelationship(ownCiv(next, civId).diplomacy, victimCivId, relPenalty), victimCivId, next.turn),
            },
            [victimCivId]: {
              ...requireMajorCiv(next.civilizations, victimCivId, 'ai turn'),
              diplomacy: recordSpyCaught(modifyRelationship(requireMajorCiv(next.civilizations, victimCivId, 'ai turn').diplomacy, civId, relPenalty), civId, next.turn),
            },
          },
        };
        bus.emit('espionage:spy-expelled', {
          civId: victimCivId,
          spyId: expelledSpyId,
          spyName: capturedSpy.name,
          fromCivId: civId,
          cooldownTurns: 15,
        });
      } else if (verdict === 'execute') {
        next = {
          ...next,
          espionage: {
            ...next.espionage,
            [victimCivId]: executeSpy(requireIndex(next.espionage!, victimCivId), capturedSpy.id),
          },
          // Bilateral diplomacy
          civilizations: {
            ...next.civilizations,
            [civId]: {
              ...ownCiv(next, civId),
              diplomacy: recordSpyCaught(modifyRelationship(ownCiv(next, civId).diplomacy, victimCivId, relPenalty * 2), victimCivId, next.turn),
            },
            [victimCivId]: {
              ...requireMajorCiv(next.civilizations, victimCivId, 'ai turn'),
              diplomacy: recordSpyCaught(modifyRelationship(requireMajorCiv(next.civilizations, victimCivId, 'ai turn').diplomacy, civId, relPenalty * 2), civId, next.turn),
            },
          },
        };
        bus.emit('espionage:spy-executed', {
          executingCivId: civId, spyOwner: victimCivId, spyId: capturedSpy.id, spyName: capturedSpy.name,
        });
      } else {
        // Interrogate: set spy status to 'interrogated' on victim's espionage record
        const victimOwnerEsp = requireIndex(next.espionage!, victimCivId);
        next = {
          ...next,
          espionage: {
            ...next.espionage,
            [civId]: startInterrogation(requireIndex(next.espionage!, civId), capturedSpy.id, victimCivId),
            [victimCivId]: {
              ...victimOwnerEsp,
              spies: {
                ...victimOwnerEsp.spies,
                [capturedSpy.id]: { ...capturedSpy, status: 'interrogated', currentMission: null },
              },
            },
          },
        };
      }
    }
  }
  return next;
}
