import { requireIndex } from '@/kernel/record-entry';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { getCapitalCity } from '@/domain/civs';
import { dispatchEngineEspionageAction } from '@/engine/commands';
import { getInfiltrationTargetCity, hasSpyInsideCity } from '@/systems/espionage-infiltration-target';
import { getRemoteMissionTargetDenial } from '@/systems/espionage-remote-targets';
import {
  getMissionStartDenial,
  isOperationEffectFullyActive,
  isSpyUnitType,
} from '@/systems/espionage-system';
import {
  chooseAiSpyTarget,
  rankAiMissions,
  shouldAiStationDefensiveSpy,
} from './ai-spy-decisions';
import { moveIdleSpies } from './ai-spy-travel';
import { ownCiv, type AITurn, type GameState } from './ai-turn-agenda';

/**
 * Turns between an AI guard's counter-intelligence sweeps of its city. A sweep catches each infiltrator at
 * 40% or more, so sweeping every turn left a rival's spy almost no time in an AI city; one sweep in five
 * turns is still well above the passive detection a spy otherwise risks.
 */
export const AI_SWEEP_INTERVAL_TURNS = 5;

function actorForCiv(state: GameState, civId: string): { readonly kind: 'ai' | 'automation'; readonly civId: string } {
  return { kind: state.civilizations[civId]?.isHuman ? 'automation' : 'ai', civId };
}

export function stationDefensiveSpy(state: GameState, { civId }: AITurn): GameState {
  let next = state;
  if (shouldAiStationDefensiveSpy(next, civId)) {
    const capital = getCapitalCity(next, civId);
    const espState = next.espionage?.[civId];
    const idleSpy = espState ? Object.values(espState.spies).find(spy => spy.status === 'idle') : undefined;
    if (capital && idleSpy) {
      const embedded = dispatchEngineEspionageAction(next, {
        actor: actorForCiv(next, civId),
        action: { kind: 'embed', spyId: idleSpy.id, cityId: capital.id },
      });
      if (embedded.ok) next = embedded.state;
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
    const sweep = dispatchEngineEspionageAction(next, {
      actor: actorForCiv(next, civId),
      action: { kind: 'sweep', spyId: guard.id },
      bus,
    });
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
    const attempt = dispatchEngineEspionageAction(next, {
      actor: actorForCiv(next, civId),
      action: { kind: 'infiltrate', spyId: spyUnitId },
      bus,
    });
    if (attempt.ok) next = attempt.state;
  }

  // 2b) A spy the civ was told was captured, and that is back at work, may have been turned: debrief it before
  // trusting it again. Uses only what the owner was told (`capturedOnTurn`), never whether it really was turned.
  for (const spy of Object.values(requireIndex(next.espionage!, civId).spies).sort((a, b) => a.id.localeCompare(b.id))) {
    if (spy.capturedOnTurn === undefined || spy.capturedOnTurn <= (spy.lastDebriefTurn ?? -1)) continue;
    const debrief = dispatchEngineEspionageAction(next, {
      actor: actorForCiv(next, civId),
      action: { kind: 'debrief', spyId: spy.id },
      bus,
    });
    if (debrief.ok) next = debrief.state;
  }

  // 3) Stationed-inside (infiltrationCityId) spies issue missions
  const civEspForMission = next.espionage?.[civId];
  if (civEspForMission) {
    const infiltrationMissions = rankAiMissions(next, civId).filter(m => m !== 'scout_area');
    if (infiltrationMissions.length > 0) {
      for (const spy of Object.values(civEspForMission.spies)) {
        if (spy.status !== 'stationed' || !spy.infiltrationCityId) continue;
        const city = next.cities[spy.infiltrationCityId];
        if (!city) continue;
        for (const missionType of infiltrationMissions) {
          const liveEsp = next.espionage?.[civId];
          if (!liveEsp) break;
          if (getMissionStartDenial(liveEsp, spy.id, missionType, city.owner, city.id)
            || getRemoteMissionTargetDenial(next, civId, missionType, city.owner, city.id)) continue;
          if (isOperationEffectFullyActive(next, missionType, city.owner, city.id)) continue;
          const started = dispatchEngineEspionageAction(next, {
            actor: actorForCiv(next, civId),
            action: {
              kind: 'start-mission',
              spyId: spy.id,
              mission: missionType,
              targetCivId: city.owner,
              targetCityId: city.id,
            },
            bus,
          });
          if (!started.ok) continue;
          next = started.state;
          break;
        }
      }
    }
  }
  return next;
}

export function startSpyMissions(state: GameState, { civId, bus, prepared }: AITurn): GameState {
  let next = state;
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
        const liveEsp = next.espionage?.[civId];
        if (!liveEsp) break;
        if (getMissionStartDenial(liveEsp, spy.id, missionType, target.civId, target.cityId)
          || getRemoteMissionTargetDenial(next, civId, missionType, target.civId, target.cityId)) continue;
        if (isOperationEffectFullyActive(next, missionType, target.civId, target.cityId)) continue;
        const started = dispatchEngineEspionageAction(next, {
          actor: actorForCiv(next, civId),
          action: {
            kind: 'start-mission',
            spyId: spy.id,
            mission: missionType,
            targetCivId: target.civId,
            targetCityId: target.cityId,
          },
          bus,
        });
        if (!started.ok) continue;
        next = started.state;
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

      const judged = dispatchEngineEspionageAction(next, {
        actor: actorForCiv(next, civId),
        action: {
          kind: 'capture-verdict',
          spyId: capturedSpy.id,
          spyOwner: victimCivId,
          verdict,
        },
        bus,
      });
      if (judged.ok) next = judged.state;
    }
  }
  return next;
}
