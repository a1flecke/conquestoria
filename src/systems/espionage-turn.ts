import type { Result } from '@/kernel/result';
import { withEspionageCiv } from '@/systems/espionage-record';
import { draftOf } from '@/kernel/immutability';
import { requireIndex } from '@/systems/record-entry';
import { getMajorCiv, withMajorCiv } from '@/systems/civilization-liveness';
import type {
  EspionageCivState,
  GameEvents,
  GameState,
  HexCoord,
  FalseReportKind,
  Spy,
  SpyMissionType,
  SpyPromotion,
} from '@/core/types';
import type { AdvisorType } from '@/core/types/council';
import type { EventBus } from '@/kernel/event-bus';
import { createRng } from '@/kernel/deterministic-rng';
import { mapDistance, parseHexKey } from '@/kernel/hex-utils';
import { seeTilesWithOtherEyes } from './last-seen-presentation';
import { modifyRelationship } from './diplomacy-state';
import { transferCapturedCityOwnership } from './city-capture-system';
import { removeRouteById } from './trade-route-lifecycle';
import { applyResearchCompletionConsequences } from './tech-completion-system';
import { createUnit } from './unit-lifecycle';
import { resolveCivDefinition } from './civ-registry';
import { applySatelliteSurveillance } from './fog-of-war';
import { buildWorldRaceIntelSnapshot } from './world-race-system';
import { recordDominationPoliticalReport } from './domination-intel';
import { applyInteractionReputation, getCrisisInteractionDefinition } from './crisis-interaction-definitions';
import { EXPULSION_COOLDOWN, ESPIONAGE_TECH_MAX_SPIES, getMissionXp, missionRequiresPlacedSpy } from './espionage-catalog';
import { getEspionageModifierBreakdown, getSpySuccessChance } from './espionage-probability';
import {
  attemptSweep,
  autoExposeConfirmedIncidents,
  expelSpy,
  handleSpyCaptured,
  handleSpyExpelled,
  recordOperationIncident,
  traceOperationIncidents,
  turnCapturedSpy,
} from './espionage-counterintel';
import { ARMS_SMUGGLING_SPAWN, EXPOSE_SCANDAL_PENALTY, buildOperationEffect, isOperationMission, resolveMissionResult } from './espionage-missions';
import { isLegalSpawnTile } from './unit-spawn-placement';
import {
  checkAndApplyPromotion,
  falsifyFigure,
  falsifyRelationships,
  falsifyResources,
  falsifyUnitSightings,
  finishDebrief,
  recordFalseReport,
} from './espionage-spy-lifecycle';
import { createSimulationRng } from '@/kernel/simulation-rng';

/**
 * Espionage turn orchestration (#1009): the per-civ spy tick (`processSpyTurn`)
 * and the full state-level `processEspionageTurn`. This is the only espionage
 * module that mutates `GameState` and emits bus events; the phase order, RNG
 * seeds and draw order are byte-identical to the pre-split implementation.
 */
// --- Turn events (returned from processSpyTurn for bus emission) ---

export interface SpyTurnEvent {
  type: 'mission_succeeded' | 'mission_failed' | 'spy_expelled' | 'spy_captured' | 'spy_arrived' | 'spy_promoted';
  spyId: string;
  missionType?: SpyMissionType;
  promotion?: SpyPromotion;
  result?: Record<string, unknown>;
}

/**
 * #1201: an authoritative state transition a mission earned. `processEspionageTurn`
 * applies these itself, through the canonical city/trade transitions, before the
 * matching domain event is emitted — so the event can never claim a city flip or
 * courier interception that the espionage turn did not actually perform.
 */
export type EspionageConsequence =
  | { kind: 'transfer-city'; event: GameEvents['espionage:city-flipped'] }
  | { kind: 'remove-trade-route'; event: GameEvents['espionage:courier-intercepted'] };

export function processSpyTurn(
  state: EspionageCivState,
  seed: string,
  xpMultiplier: number = 1,
  modifierContext?: { gameState: GameState; civId: string },
): { state: EspionageCivState; events: SpyTurnEvent[] } {
  const rng = createRng(seed);
  let newState = { ...state, spies: { ...state.spies } };
  const events: SpyTurnEvent[] = [];

  for (const [spyId, spy] of Object.entries(newState.spies)) {
    let updated = { ...spy };

    if (updated.status === 'captured') {
      newState.spies[spyId] = updated;
      continue;
    }

    if (updated.status === 'cooldown') {
      updated.cooldownTurns = Number.isFinite(updated.cooldownTurns) ? updated.cooldownTurns - 1 : 0;
      if (updated.cooldownTurns <= 0) {
        updated.status = 'idle';
        updated.cooldownTurns = 0;
      }
      newState.spies[spyId] = updated;
      continue;
    }

    if (updated.status === 'on_mission' && updated.currentMission) {
      const mission = { ...updated.currentMission };
      mission.turnsRemaining = Number.isFinite(mission.turnsRemaining) ? mission.turnsRemaining - 1 : 0;

      if (mission.turnsRemaining <= 0) {
        // Resolve mission
        const counterIntel = modifierContext
          ? (modifierContext.gameState.espionage?.[mission.targetCivId]?.counterIntelligence[mission.targetCityId] ?? 0)
          : (newState.counterIntelligence[mission.targetCityId] ?? 0);
        const modifierBreakdown = modifierContext && updated.targetCivId
          ? getEspionageModifierBreakdown(modifierContext.gameState, {
            actingCivId: modifierContext.civId,
            targetCivId: updated.targetCivId,
            targetCityId: mission.targetCityId,
            missionType: mission.type,
          })
          : null;
        const successChance = getSpySuccessChance(
          updated.experience, counterIntel, mission.type, updated.promotion,
          modifierBreakdown?.missionSuccessDelta ?? 0,
        );
        const roll = rng();

        if (roll < successChance) {
          // Success
          const safeXp = Number.isFinite(updated.experience) ? Math.max(0, updated.experience) : 0;
          const safeMult = Number.isFinite(xpMultiplier) ? Math.max(0, xpMultiplier) : 1;
          updated.experience = Math.min(100, safeXp + Math.round(getMissionXp(mission.type) * safeMult));
          updated.status = 'stationed';
          updated.currentMission = null;
          events.push({
            type: 'mission_succeeded',
            spyId,
            missionType: mission.type,
            result: {},
          });
          const afterPromo = checkAndApplyPromotion(updated, mission.type);
          if (afterPromo.promotion && !updated.promotion) {
            updated = afterPromo;
            events.push({ type: 'spy_promoted', spyId, promotion: afterPromo.promotion });
          }
        } else {
          // Failure — determine expulsion vs capture; detection modifiers (e.g. Secret Police)
          // raise the capture threshold above the 0.3 baseline.
          const captureThreshold = Math.min(0.95, 0.3 + (modifierBreakdown?.detectionDelta ?? 0));
          const captureRoll = rng();
          if (captureRoll < captureThreshold) {
            // Captured
            updated.status = 'captured';
            updated.currentMission = null;
            events.push({ type: 'spy_captured', spyId, missionType: mission.type });
          } else {
            // Expelled
            updated.status = 'cooldown';
            updated.cooldownTurns = EXPULSION_COOLDOWN;
            updated.targetCivId = null;
            updated.targetCityId = null;
            updated.infiltrationCityId = null;
            updated.cityVisionTurnsLeft = 0;
            updated.position = null;
            updated.currentMission = null;
            events.push({ type: 'spy_expelled', spyId, missionType: mission.type });
          }
        }
      } else {
        updated.currentMission = mission;
      }

      newState.spies[spyId] = updated;
      continue;
    }

    newState.spies[spyId] = updated;
  }

  return { state: newState, events };
}

function pruneDetectedThreats(
  state: EspionageCivState,
  turn: number,
): EspionageCivState {
  const detectedThreats = Object.fromEntries(
    Object.entries(state.detectedThreats ?? {})
      .filter(([, threat]) => threat.expiresOnTurn >= turn),
  );

  if (Object.keys(detectedThreats).length === Object.keys(state.detectedThreats ?? {}).length) {
    return state;
  }

  return {
    ...state,
    detectedThreats,
  };
}

/**
 * Named per-phase helpers for `processEspionageTurn` (#1009).
 *
 * Each phase is a direct extraction of one block of the pre-split orchestrator
 * and is called in the original order. No phase adds, removes or reorders a
 * state transition, bus event or RNG draw -- the decomposition is purely
 * structural so each turn responsibility is named and independently legible.
 */

/**
 * Turn captured spies whose captor has the tech to do so. This is the only place a spy is turned: a capture never
 * turns the spy on the spot, so a human captor gets the expel / execute / interrogate choice first, and the captor
 * is told once. A Security Bureau anywhere in the *spy owner's* empire makes each capture 50% likely to resist,
 * decided once per capture so later turns cannot re-roll it.
 */
function turnEligibleCapturedSpiesForCiv(state: GameState, civId: string, bus: EventBus): GameState {
  const ownerHasSecurityBureau = (state.civilizations[civId]?.cities ?? [])
    .some(cityId => state.cities[cityId]?.owner === civId && state.cities[cityId].buildings.includes('security-bureau'));
  for (const spy of Object.values(requireIndex(state.espionage!, civId).spies)) {
    const captorId = spy.targetCivId;
    if (captorId && state.civilizations[captorId]?.isEliminated) continue;
    const captorTechs = captorId ? state.civilizations[captorId]?.techState.completed ?? [] : [];
    const canTurnCapturedSpy = captorTechs.includes('counter-intelligence') || captorTechs.includes('digital-surveillance');
    if (spy.status !== 'captured' || spy.turnedBy || !captorId || !canTurnCapturedSpy) continue;
    const capture = spy.capturedOnTurn ?? -1;
    if (spy.resistedTurningOnCapture === capture) continue;
    if (ownerHasSecurityBureau && createSimulationRng(state, { domain: 'spy-turn-resist', actorId: spy.id })() < 0.5) {
      state = withSpy(state, civId, { ...spy, resistedTurningOnCapture: capture });
      continue;
    }
    state = { ...state, espionage: turnCapturedSpy(state.espionage!, { captorId, spyOwner: civId, spyId: spy.id, turn: state.turn }) };
    bus.emit('espionage:spy-detected', {
      detectingCivId: captorId,
      spyOwner: civId,
      spyId: spy.id,
      cityId: spy.targetCityId ?? '',
    });
  }
  return state;
}

function withSpy(state: GameState, civId: string, spy: Spy): GameState {
  const civEsp = requireIndex(state.espionage!, civId);
  return { ...state, espionage: { ...state.espionage, [civId]: { ...civEsp, spies: { ...civEsp.spies, [spy.id]: spy } } } };
}

/**
 * Finish every debrief due this turn (`startDebrief`). One draw per debrief decides it; the owner hears either that a
 * double agent was exposed, or that the debrief found nothing (which is not proof the spy is clean). The captor
 * learns its agent was burned.
 */
function resolveDueDebriefsForCiv(state: GameState, civId: string, bus: EventBus): GameState {
  for (const spy of Object.values(requireIndex(state.espionage!, civId).spies)) {
    if (spy.debriefUntilTurn === undefined || spy.debriefUntilTurn > state.turn) continue;
    const roll = createSimulationRng(state, { domain: 'spy-debrief', actorId: spy.id })();
    const outcome = finishDebrief(requireIndex(state.espionage!, civId), spy.id, state.turn, roll);
    state = { ...state, espionage: { ...state.espionage, [civId]: outcome.state } };
    if (outcome.exposed) {
      bus.emit('espionage:double-agent-exposed', {
        ownerCivId: civId, captorCivId: outcome.exposed.captorCivId, spyId: spy.id, spyName: spy.name,
        falseReportCount: outcome.exposed.falseReportCount, turnsTurned: outcome.exposed.turnsTurned,
      });
    } else {
      bus.emit('espionage:debrief-clean', { civId, spyId: spy.id, spyName: spy.name });
    }
  }
  return state;
}

/**
 * Apply every `processSpyTurn` event for one civilization: bus emission, state
 * mutation, bilateral diplomacy and earned-intel persistence. Returns the
 * possibly-reassigned `state` and the civ's final `EspionageCivState`.
 */
function applySpyTurnEvents(
  initialState: GameState,
  civId: string,
  civEspBefore: EspionageCivState,
  initialEsp: EspionageCivState,
  events: SpyTurnEvent[],
  bus: EventBus,
  consequences: EspionageConsequence[],
): { state: GameState; espionageCiv: EspionageCivState } {
  let state = initialState;
  let updatedEsp = initialEsp;
  for (const evt of events) {
    const spy = updatedEsp.spies[evt.spyId];

    switch (evt.type) {
      case 'spy_arrived':
        bus.emit('espionage:spy-arrived', {
          civId, spyId: evt.spyId, targetCityId: spy?.targetCityId ?? '',
        });
        break;

      case 'mission_succeeded': {
        const result = spy?.targetCivId && spy.targetCityId
          ? resolveMissionResult(evt.missionType!, spy.targetCivId, spy.targetCityId, state, civId, evt.spyId)
          : {};
        // A double agent's reports home lie (its other missions still work). Only the persisted report is skewed;
        // `noteFalseReport` remembers which one so a debrief that exposes the spy can strike it.
        const lying = civEspBefore.spies[evt.spyId]?.feedsFalseIntel === true;
        const lieRng = createSimulationRng(state, { domain: 'double-agent-report', actorId: evt.spyId, eventId: evt.missionType });
        const noteFalseReport = (kind: FalseReportKind, key: string): void => {
          if (!lying) return;
          updatedEsp = recordFalseReport(updatedEsp, evt.spyId, { kind, key, turn: state.turn });
          state = withEspionageCiv(state, civId, updatedEsp);
        };

        bus.emit('espionage:mission-succeeded', {
          civId, spyId: evt.spyId, missionType: evt.missionType!,
          result: result as Record<string, unknown>,
        });

        // Apply scout_area results — reveal tiles for spying civ
        if (evt.missionType === 'scout_area' && result.tilesToReveal) {
          state = seeTilesWithOtherEyes(state, civId, result.tilesToReveal);
        }

        // steal_tech: add the tech to the spying civ and record dedup
        if (evt.missionType === 'steal_tech' && result.stolenTechId) {
          const stolenId = result.stolenTechId as string;
          let completedStolenTech = false;
          const thief = requireIndex(state.civilizations, civId);
          if (!thief.techState.completed.includes(stolenId)) {
            state = withMajorCiv(state, civId, current => ({
              ...current, techState: { ...current.techState, completed: [...current.techState.completed, stolenId] },
            }));
            bus.emit('tech:completed', { civId, techId: stolenId });
            completedStolenTech = true;
          }
          const thisSpy = updatedEsp.spies[evt.spyId];
          if (thisSpy?.targetCivId) {
            const prevStolen = thisSpy.stolenTechFrom?.[thisSpy.targetCivId] ?? [];
            updatedEsp = {
              ...updatedEsp,
              spies: {
                ...updatedEsp.spies,
                [evt.spyId]: {
                  ...thisSpy,
                  stolenTechFrom: {
                    ...thisSpy.stolenTechFrom,
                    [thisSpy.targetCivId]: [...prevStolen, stolenId],
                  },
                },
              },
            };
            state = withEspionageCiv(state, civId, updatedEsp);
          }
          if (completedStolenTech) {
            state = applyResearchCompletionConsequences(state, civId, stolenId, bus);
          }
        }

        // sabotage_production: reduce target city's production progress
        if (evt.missionType === 'sabotage_production' && result.productionLost) {
          const spyTarget = updatedEsp.spies[evt.spyId];
          if (spyTarget?.targetCityId) {
            const tc = state.cities[spyTarget.targetCityId];
            if (tc) {
              const productionProgress = Math.max(0, tc.productionProgress - (result.productionLost as number));
              const activeLegendaryWonder = tc.productionQueue[0]?.startsWith('legendary:')
                ? tc.productionQueue[0].slice('legendary:'.length)
                : null;
              const updatedProjects = activeLegendaryWonder && state.legendaryWonderProjects
                ? Object.fromEntries(
                  Object.entries(state.legendaryWonderProjects).map(([projectId, project]) => [
                    projectId,
                    project.cityId === tc.id && project.wonderId === activeLegendaryWonder
                      ? { ...project, investedProduction: productionProgress }
                      : project,
                  ]),
                )
                : state.legendaryWonderProjects;
              state = {
                ...state,
                cities: { ...state.cities, [spyTarget.targetCityId]: { ...tc, productionProgress } },
                ...(updatedProjects ? { legendaryWonderProjects: updatedProjects } : {}),
              };
            }
          }
        }

        // sabotage_relief (#526 MR7): places the sabotage on the target civ's outbreak
        // crisis, then rolls ONE detection check reusing the same 0.3 baseline capture
        // threshold every mission's fail-path detection uses (no new stealth
        // subsystem, per spec §Interactions). Discovery applies reputation
        // immediately and emits the discovery event; undiscovered stays silent
        // ("Undiscovered: no penalty").
        if (evt.missionType === 'sabotage_relief' && result.sabotageCrisisId) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const crisisId = result.sabotageCrisisId as string;
          const crisis = state.activeCrises?.[crisisId];
          const targetCivId = originalSpy?.targetCivId;
          if (crisis && !crisis.sabotage && targetCivId) {
            const untilTurn = state.turn + 4;
            const detectRng = createSimulationRng(state, {
              domain: 'sabotage-relief-detect',
              actorId: evt.spyId,
              eventId: crisisId,
            });
            const discovered = detectRng() < 0.3;
            state = {
              ...state,
              activeCrises: {
                ...state.activeCrises,
                [crisisId]: { ...crisis, sabotage: { byCivId: civId, untilTurn, discovered } },
              },
            };
            if (discovered) {
              state = applyInteractionReputation(
                state, civId, targetCivId, getCrisisInteractionDefinition('sabotage_relief')!,
              );
              bus.emit('espionage:sabotage-relief-discovered', { crisisId, actorCivId: civId, targetCivId });
            }
          }
        }

        if (evt.missionType === 'cyber_attack' && result.productionDisabledTurns) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCity = originalSpy?.targetCityId ? state.cities[originalSpy.targetCityId] : null;
          if (targetCity) {
            state = {
              ...state,
              cities: { ...state.cities, [targetCity.id]: { ...targetCity, productionDisabledTurns: result.productionDisabledTurns as number } },
            };
          }
        }

        if (evt.missionType === 'misinformation_campaign' && result.researchPenaltyTurns && result.researchPenaltyMultiplier !== undefined) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCiv = originalSpy?.targetCivId ? state.civilizations[originalSpy.targetCivId] : null;
          if (targetCiv) {
            state = {
              ...state,
              civilizations: {
                ...state.civilizations,
                [originalSpy!.targetCivId!]: {
                  ...targetCiv,
                  researchPenaltyTurns: result.researchPenaltyTurns as number,
                  researchPenaltyMultiplier: result.researchPenaltyMultiplier as number,
                },
              },
            };
          }
        }

        // incite_unrest / fund_rebels: inject spyUnrestBonus
        if ((evt.missionType === 'incite_unrest' || evt.missionType === 'fund_rebels' || evt.missionType === 'election_interference') && result.unrestInjected) {
          const spyTarget = updatedEsp.spies[evt.spyId];
          if (spyTarget?.targetCityId) {
            const tc = state.cities[spyTarget.targetCityId];
            if (tc) {
              state = {
                ...state,
                cities: { ...state.cities, [spyTarget.targetCityId]: { ...tc, spyUnrestBonus: Math.min(50, tc.spyUnrestBonus + (result.unrestInjected as number)) } },
              };
            }
          }
        }

        if (evt.missionType === 'satellite_surveillance' && result.grantTerritoryVision) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCivId = originalSpy?.targetCivId;
          if (targetCivId && state.civilizations[civId]) {
            state = withMajorCiv(state, civId, current => ({
              ...current, satelliteSurveillanceTargets: { ...current.satelliteSurveillanceTargets, [targetCivId]: 3 },
            }));
            state = applySatelliteSurveillance(state, civId, targetCivId);
          }
        }

        // assassinate_advisor: disable an advisor on the target civ
        if (evt.missionType === 'assassinate_advisor' && result.assassinatedAdvisor && result.disabledUntilTurn) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const disabled = getMajorCiv(state.civilizations, originalSpy?.targetCivId ?? '');
          state = withMajorCiv(state, originalSpy?.targetCivId ?? '', current => ({
            ...current,
            advisorDisabledUntil: {
              ...current.advisorDisabledUntil,
              [result.assassinatedAdvisor as AdvisorType]: result.disabledUntilTurn as number,
            },
          }));
          if (disabled) {
            bus.emit('espionage:advisor-assassinated', {
              targetCivId: originalSpy?.targetCivId ?? '',
              advisorType: result.assassinatedAdvisor as AdvisorType,
              disabledUntilTurn: result.disabledUntilTurn as number,
            });
          }
        }

        // forge_documents: apply relationship penalty between two civs
        if (evt.missionType === 'forge_documents' && result.forgeCivA && result.forgeCivB) {
          const penalty = typeof result.forgeRelationshipPenalty === 'number' ? result.forgeRelationshipPenalty : -25;
          const civA = result.forgeCivA as string;
          const civB = result.forgeCivB as string;
          if (state.civilizations[civA]) {
            state = withMajorCiv(state, civA, current => ({
              ...current, diplomacy: modifyRelationship(current.diplomacy, civB, penalty),
            }));
          }
          if (state.civilizations[civB]) {
            state = withMajorCiv(state, civB, current => ({
              ...current, diplomacy: modifyRelationship(current.diplomacy, civA, penalty),
            }));
          }
          bus.emit('espionage:documents-forged', {
            civA, civB, relationshipPenalty: penalty,
          });
        }

        // flip_loyalty (#524 MR2a): record the authoritative transfer as an explicit
        // consequence; processEspionageTurn applies it after the per-civ loop through
        // city-capture-system's canonical non-combat ownership transfer, and only then
        // emits 'espionage:city-flipped' (#1201). The bilateral relationship penalty is
        // applied here inline since diplomacy-state is a leaf.
        // -30: steeper than forge_documents (-25, no territorial loss) but shallower
        // than a raze (-40, destructive), reflecting a non-destructive but direct
        // territorial loss.
        if (evt.missionType === 'flip_loyalty' && result.flippedCityId && result.flippedFromCivId) {
          const victimCivId = result.flippedFromCivId as string;
          const flippedCityId = result.flippedCityId as string;
          if (state.cities[flippedCityId] && state.cities[flippedCityId].owner === victimCivId) {
            if (state.civilizations[civId]) {
              state = withMajorCiv(state, civId, current => ({
                ...current, diplomacy: modifyRelationship(current.diplomacy, victimCivId, -30),
              }));
            }
            if (state.civilizations[victimCivId]) {
              state = withMajorCiv(state, victimCivId, current => ({
                ...current, diplomacy: modifyRelationship(current.diplomacy, civId, -30),
              }));
            }
            consequences.push({
              kind: 'transfer-city',
              event: { civId, victimCivId, cityId: flippedCityId },
            });
          }
        }

        // arms_smuggling: spawn a hostile 'rebels' unit near the target city
        if (evt.missionType === 'arms_smuggling' && result.spawnPosition) {
          const pos = result.spawnPosition as HexCoord;
          // Re-checked here: earlier consequences this turn may have changed the tile.
          if (isLegalSpawnTile(state, ARMS_SMUGGLING_SPAWN, pos)) {
            const idCounters = draftOf(state.idCounters);
            const hostileUnit = createUnit(ARMS_SMUGGLING_SPAWN.unitType, ARMS_SMUGGLING_SPAWN.ownerId, pos, idCounters);
            state = { ...state, idCounters, units: { ...state.units, [hostileUnit.id]: hostileUnit } };
            bus.emit('unit:created', { unit: hostileUnit });
          }
        }

        // intercept_courier (#442 MR1): record the removal as an explicit consequence;
        // processEspionageTurn severs it through trade-system's canonical
        // removeRouteById, then emits 'espionage:courier-intercepted' (#1201) — so the
        // event is never observable before the route is actually gone.
        if (evt.missionType === 'intercept_courier' && result.interceptedRouteId) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCivId = originalSpy?.targetCivId;
          if (targetCivId) {
            consequences.push({
              kind: 'remove-trade-route',
              event: {
                civId,
                targetCivId,
                routeId: result.interceptedRouteId,
                fromCityId: result.interceptedFromCityId!,
                toCityId: result.interceptedToCityId!,
              },
            });
          }
        }

        // bribe_official (#442 MR1): direct bilateral gold transfer — no import-cycle
        // concern (both civilizations are plain state already on GameState), so this
        // applies inline like cyber_attack/misinformation_campaign above.
        if (evt.missionType === 'bribe_official' && result.bribedGoldAmount) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCivId = originalSpy?.targetCivId;
          const amount = result.bribedGoldAmount as number;
          if (targetCivId && state.civilizations[targetCivId] && state.civilizations[civId]) {
            const targetGold = state.civilizations[targetCivId].gold;
            const actorGold = state.civilizations[civId].gold;
            state = {
              ...state,
              civilizations: {
                ...state.civilizations,
                [targetCivId]: {
                  ...state.civilizations[targetCivId],
                  gold: Math.max(0, (Number.isFinite(targetGold) ? targetGold : 0) - amount),
                },
                [civId]: {
                  ...state.civilizations[civId],
                  gold: (Number.isFinite(actorGold) ? actorGold : 0) + amount,
                },
              },
            };
            bus.emit('espionage:official-bribed', { civId, targetCivId, amount });
          }
        }

        // expose_scandal (#442 MR2): applies the bounded per-partner penalty
        // bilaterally (target <-> each partner), then emits one event naming every
        // affected partner — no import-cycle concern, everything here is plain
        // civilizations/diplomacy state already on GameState.
        if (evt.missionType === 'expose_scandal' && result.exposedPartnerCivIds) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCivId = originalSpy?.targetCivId;
          const partners = result.exposedPartnerCivIds as string[];
          if (targetCivId && state.civilizations[targetCivId] && partners.length > 0) {
            for (const partnerId of partners) {
              if (!state.civilizations[partnerId]) continue;
              state = {
                ...state,
                civilizations: {
                  ...state.civilizations,
                  [targetCivId]: {
                    ...requireIndex(state.civilizations, targetCivId),
                    diplomacy: modifyRelationship(requireIndex(state.civilizations, targetCivId).diplomacy, partnerId, EXPOSE_SCANDAL_PENALTY),
                  },
                  [partnerId]: {
                    ...state.civilizations[partnerId],
                    diplomacy: modifyRelationship(state.civilizations[partnerId].diplomacy, targetCivId, EXPOSE_SCANDAL_PENALTY),
                  },
                },
              };
            }
            bus.emit('espionage:scandal-exposed', { civId, targetCivId, partnerCivIds: partners });
          }
        }

        // signals_intercept (#442 MR2): persist the snapshot on the acting civ's own
        // EspionageCivState so it can actually be rendered (end-to-end-wiring.md
        // "computed data ... MUST be rendered — dead computed data is a bug"). Latest
        // snapshot per target civ only — a stale disposition list has no value once the
        // target's units have moved, so this overwrites rather than appends.
        if (evt.missionType === 'signals_intercept' && result.nearbyUnits) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCivId = originalSpy?.targetCivId;
          if (targetCivId) {
            updatedEsp = {
              ...updatedEsp,
              signalsIntelligence: {
                ...(updatedEsp.signalsIntelligence ?? {}),
                [targetCivId]: { turn: state.turn, units: lying ? falsifyUnitSightings(result.nearbyUnits, lieRng) : result.nearbyUnits },
              },
            };
            state = withEspionageCiv(state, civId, updatedEsp);
            noteFalseReport('signals', targetCivId);
          }
        }

        // Post-#442 audit fix: monitor_troops/gather_intel/identify_resources/
        // monitor_diplomacy compute a real MissionResult above but, before this fix,
        // never persisted or notified it -- the generic espionage:mission-succeeded
        // event has no handler anywhere (see EspionageCivState's matching field
        // comments). Each block below mirrors signals_intercept's persist-then-notify
        // shape: snapshot on the acting civ's own state (never the target's), overwrite
        // per target rather than append (a stale report has no value once the target's
        // state has moved on), then a single attacker-only notification.
        if (evt.missionType === 'monitor_troops' && result.nearbyUnits) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCivId = originalSpy?.targetCivId;
          const targetCityId = originalSpy?.targetCityId;
          if (targetCivId && targetCityId) {
            updatedEsp = {
              ...updatedEsp,
              troopObservations: {
                ...(updatedEsp.troopObservations ?? {}),
                [targetCityId]: { turn: state.turn, targetCivId, units: lying ? falsifyUnitSightings(result.nearbyUnits, lieRng) : result.nearbyUnits },
              },
            };
            state = withEspionageCiv(state, civId, updatedEsp);
            noteFalseReport('troops', targetCityId);
            bus.emit('espionage:intel-report-acquired', {
              civId, spyId: evt.spyId, missionType: evt.missionType, targetCivId,
            });
          }
        }

        if (evt.missionType === 'gather_intel' && result.techProgress) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCivId = originalSpy?.targetCivId;
          if (targetCivId) {
            // #992: rides the same report gather_intel already produces -- never a
            // separate race-specific intel channel. Reads the target's CURRENT real
            // state (national projects, production queue), same as every other field
            // on this report; omitted entirely if the target has entered no race.
            // A double agent does not report the world race at all rather than invent one.
            const worldRaceProgress = lying ? null : buildWorldRaceIntelSnapshot(state, targetCivId);
            updatedEsp = {
              ...updatedEsp,
              intelReports: {
                ...(updatedEsp.intelReports ?? {}),
                [targetCivId]: {
                  turn: state.turn,
                  completedTechCount: lying ? falsifyFigure(result.techProgress.completed.length, lieRng) : result.techProgress.completed.length,
                  currentResearch: result.techProgress.currentResearch,
                  researchProgress: result.techProgress.researchProgress,
                  treasury: lying ? falsifyFigure(result.treasury ?? 0, lieRng) : result.treasury ?? 0,
                  treaties: result.treaties ?? [],
                  ...(worldRaceProgress ? { worldRaceProgress } : {}),
                },
              },
            };
            state = withEspionageCiv(state, civId, updatedEsp);
            noteFalseReport('intel', targetCivId);
            state = recordDominationPoliticalReport(state, civId, targetCivId);
            bus.emit('espionage:intel-report-acquired', {
              civId, spyId: evt.spyId, missionType: evt.missionType, targetCivId,
            });
          }
        }

        if (evt.missionType === 'identify_resources' && result.resources) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCivId = originalSpy?.targetCivId;
          const targetCityId = originalSpy?.targetCityId;
          if (targetCivId && targetCityId) {
            updatedEsp = {
              ...updatedEsp,
              resourceReports: {
                ...(updatedEsp.resourceReports ?? {}),
                [targetCityId]: { turn: state.turn, targetCivId, resources: lying ? falsifyResources(result.resources, lieRng) : result.resources },
              },
            };
            state = withEspionageCiv(state, civId, updatedEsp);
            noteFalseReport('resources', targetCityId);
            bus.emit('espionage:intel-report-acquired', {
              civId, spyId: evt.spyId, missionType: evt.missionType, targetCivId,
            });
          }
        }

        if (evt.missionType === 'monitor_diplomacy' && result.relationships) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCivId = originalSpy?.targetCivId;
          if (targetCivId) {
            updatedEsp = {
              ...updatedEsp,
              diplomacyReports: {
                ...(updatedEsp.diplomacyReports ?? {}),
                [targetCivId]: {
                  turn: state.turn,
                  relationships: lying ? falsifyRelationships(result.relationships) : result.relationships,
                  tradePartners: lying ? [] : result.tradePartners ?? [],
                },
              },
            };
            state = withEspionageCiv(state, civId, updatedEsp);
            noteFalseReport('diplomacy', targetCivId);
            bus.emit('espionage:intel-report-acquired', {
              civId, spyId: evt.spyId, missionType: evt.missionType, targetCivId,
            });
          }
        }

        // Hostile operations (#419): announce a disruption that actually changed something, once, after its effect is applied
        // above. The effect text is built from the mission's own result; an operation that changed nothing announces nothing.
        if (isOperationMission(evt.missionType!)) {
          const originalSpy = civEspBefore.spies[evt.spyId];
          const targetCivId = originalSpy?.targetCivId;
          const cityId = originalSpy?.targetCityId ?? null;
          const effect = buildOperationEffect(evt.missionType, result);
          const cityScoped = evt.missionType !== 'misinformation_campaign' && evt.missionType !== 'steal_tech';
          if (effect && targetCivId && state.civilizations[targetCivId] && (!cityScoped || (cityId && state.cities[cityId]))) {
            const landed = {
              civId, targetCivId, missionType: evt.missionType, cityId: cityScoped ? cityId : null, effect,
            };
            // #419 PR 2: the victim's own ledger remembers it, so later evidence can reveal the actor.
            state = recordOperationIncident(state, landed);
            bus.emit('espionage:operation-landed', landed);
          }
        }

        // Resolve effects against the mission target first. Remote access grants
        // neither a new station nor passive vision at the destination.
        if (evt.missionType && !missionRequiresPlacedSpy(evt.missionType)) {
          const agent = requireIndex(updatedEsp.spies, evt.spyId);
          const station = agent.infiltrationCityId ? state.cities[agent.infiltrationCityId] : undefined;
          updatedEsp = {
            ...updatedEsp,
            spies: {
              ...updatedEsp.spies,
              [evt.spyId]: station
                ? { ...agent, status: 'stationed', targetCityId: station.id, targetCivId: station.owner }
                : { ...agent, status: 'idle', targetCityId: null, targetCivId: null },
            },
          };
        }

        break;
      }

      case 'mission_failed':
        bus.emit('espionage:mission-failed', {
          civId, spyId: evt.spyId, missionType: evt.missionType!,
        });
        break;

      case 'spy_expelled': {
        // Note: spy has already been reset by processSpyTurn, so targetCivId is null
        // We need to look at the mission's targetCivId from the event context
        // The spy's original target is in the mission that was active before processing
        const originalSpy = civEspBefore.spies[evt.spyId]; // pre-update spy
        const targetCivId = originalSpy?.targetCivId;
        if (targetCivId && state.civilizations[targetCivId]) {
          // Bilateral update: target civ's view of spy owner
          state = withMajorCiv(state, targetCivId, current => ({
            ...current, diplomacy: handleSpyExpelled(current.diplomacy, civId, state.turn),
          }));
          // Bilateral update: spy owner's view of target civ
          if (state.civilizations[civId]) {
            state = withMajorCiv(state, civId, current => ({
              ...current, diplomacy: modifyRelationship(current.diplomacy, targetCivId, -5),
            }));
          }
        }
        bus.emit('espionage:spy-expelled', {
          civId,
          spyId: evt.spyId,
          spyName: spy?.name ?? 'Your spy',
          fromCivId: targetCivId ?? '',
          cooldownTurns: spy?.cooldownTurns ?? 0,
        });
        break;
      }

      case 'spy_promoted':
        bus.emit('espionage:spy-promoted', {
          civId, spyId: evt.spyId, promotion: evt.promotion!,
        });
        break;

      case 'spy_captured': {
        const originalSpy = civEspBefore.spies[evt.spyId]; // pre-update spy
        const targetCivId = originalSpy?.targetCivId;
        if (targetCivId && state.civilizations[targetCivId]) {
          // Bilateral update: target civ's view of spy owner
          state = withMajorCiv(state, targetCivId, current => ({
            ...current, diplomacy: handleSpyCaptured(current.diplomacy, civId, state.turn),
          }));
          // Bilateral update: spy owner's view of target civ
          if (state.civilizations[civId]) {
            state = withMajorCiv(state, civId, current => ({
              ...current, diplomacy: modifyRelationship(current.diplomacy, targetCivId, -10),
            }));
          }
        }
        // The owner is told of the capture, so it may know the spy could have been turned (the debrief cue).
        // Turning itself happens at the start of the captor's next espionage turn (turnEligibleCapturedSpiesForCiv).
        if (updatedEsp.spies[evt.spyId]) {
          updatedEsp = { ...updatedEsp, spies: { ...updatedEsp.spies, [evt.spyId]: { ...requireIndex(updatedEsp.spies, evt.spyId), capturedOnTurn: state.turn } } };
          state = withEspionageCiv(state, civId, updatedEsp);
        }
        bus.emit('espionage:spy-captured', {
          capturingCivId: targetCivId ?? '', spyOwner: civId, spyId: evt.spyId,
        });
        break;
      }
    }
  }
  return { state, espionageCiv: updatedEsp };
}

/** `state` with `spy` in `civId`'s roster. */
function replaceSpy(state: GameState, civId: string, spy: Spy): GameState {
  const espionage = requireIndex(state.espionage!, civId);
  return withEspionageCiv(state, civId, { ...espionage, spies: { ...espionage.spies, [spy.id]: spy } });
}

/** Recall spies whose target city is gone, and embedded spies whose own city fell. */
function recallSpiesFromLostTargets(state: GameState, civId: string, bus: EventBus): GameState {
  for (const spy of Object.values(requireIndex(state.espionage!, civId).spies)) {
    if ((spy.status === 'stationed' || spy.status === 'on_mission') && spy.targetCityId) {
      const targetCity = state.cities[spy.targetCityId];
      if (!targetCity) {
        state = replaceSpy(state, civId, {
          ...spy,
          status: 'idle',
          targetCivId: null,
          targetCityId: null,
          infiltrationCityId: null,
          cityVisionTurnsLeft: 0,
          position: null,
          currentMission: null,
        });
        bus.emit('espionage:spy-recalled', {
          civId, spyId: spy.id, reason: 'city_destroyed',
        });
      }
    }
    // Clean up embedded spies when their own city is destroyed or captured
    if (spy.status === 'embedded' && spy.targetCityId) {
      const targetCity = state.cities[spy.targetCityId];
      if (!targetCity || targetCity.owner !== civId) {
        state = replaceSpy(state, civId, {
          ...spy,
          status: 'cooldown',
          cooldownTurns: 5,
          targetCityId: null,
          position: null,
        });
        bus.emit('espionage:spy-recalled', {
          civId, spyId: spy.id, reason: 'city_destroyed',
        });
      }
    }
  }
  return state;
}

/** Auto-exfiltrate spies whose infiltration city changed hands or was destroyed. */
function autoExfiltrateDisplacedSpies(state: GameState, civId: string, bus: EventBus): GameState {
  const toAutoExfil: Array<{ spyId: string; cityId: string }> = [];
  for (const spy of Object.values(requireIndex(state.espionage!, civId).spies)) {
    if ((spy.status === 'stationed' || spy.status === 'on_mission') && spy.infiltrationCityId) {
      const infiltCity = state.cities[spy.infiltrationCityId];
      // Trigger when city is gone OR the current owner is no longer the original target civ
      if (!infiltCity || infiltCity.owner !== spy.targetCivId) {
        toAutoExfil.push({ spyId: spy.id, cityId: spy.infiltrationCityId });
      }
    }
  }
  for (const { spyId, cityId } of toAutoExfil) {
    const spy = requireIndex(state.espionage!, civId).spies[spyId];
    if (!spy) continue;
    state = {
      ...state,
      espionage: {
        ...state.espionage,
        [civId]: {
          ...requireIndex(state.espionage!, civId),
          spies: {
            ...requireIndex(state.espionage!, civId).spies,
            [spyId]: {
              ...spy,
              status: 'cooldown',
              cooldownTurns: 5,
              infiltrationCityId: null,
              cityVisionTurnsLeft: 0,
              targetCivId: null,
              targetCityId: null,
              position: null,
              currentMission: null,
            },
          },
        },
      },
    };
    bus.emit('espionage:spy-auto-exfiltrated', { civId, spyId, cityId });
  }
  return state;
}

/** Passive capture risk for cooldown spies still embedded in a foreign city. */
function applyPassiveCaptureDetection(state: GameState, civId: string, bus: EventBus): GameState {
  const passiveRng = createSimulationRng(state, {
    domain: 'spy-passive-detect',
    actorId: civId,
  });
  const toCapture: string[] = [];
  for (const spy of Object.values(requireIndex(state.espionage!, civId).spies)) {
    if (spy.status !== 'cooldown' || !spy.infiltrationCityId || !spy.targetCivId) continue;
    const ci = state.espionage?.[spy.targetCivId]?.counterIntelligence[spy.infiltrationCityId] ?? 0;
    const baseChance = spy.cooldownMode === 'passive_observe' ? 0.04 : 0.02;
    const detectChance = baseChance + ci * 0.002;
    if (passiveRng() < detectChance) {
      toCapture.push(spy.id);
    }
  }
  for (const spyId of toCapture) {
    const spy = requireIndex(state.espionage!, civId).spies[spyId];
    if (!spy) continue;
    const capturedById = spy.targetCivId;
    state = {
      ...state,
      espionage: {
        ...state.espionage,
        [civId]: {
          ...requireIndex(state.espionage!, civId),
          spies: {
            ...requireIndex(state.espionage!, civId).spies,
            // The captor stays recorded (as for a capture on a mission), so it can turn the spy next turn.
            [spyId]: { ...spy, status: 'captured', infiltrationCityId: null, capturedOnTurn: state.turn },
          },
        },
      },
    };
    if (capturedById && state.civilizations[capturedById]) {
      state = withMajorCiv(state, capturedById, current => ({
        ...current, diplomacy: handleSpyCaptured(current.diplomacy, civId, state.turn),
      }));
      if (state.civilizations[civId]) {
        state = withMajorCiv(state, civId, current => ({
          ...current, diplomacy: modifyRelationship(current.diplomacy, capturedById, -10),
        }));
      }
    }
    bus.emit('espionage:spy-captured', { capturingCivId: capturedById ?? '', spyOwner: civId, spyId });
  }
  return state;
}

/** Stationed spies passively reveal fog around their target and report nearby troops. */
function applyStationedSpyPassiveAbilities(state: GameState, civId: string, bus: EventBus): GameState {
  for (const spy of Object.values(requireIndex(state.espionage!, civId).spies)) {
    if (spy.status === 'stationed' && spy.targetCivId && spy.targetCityId) {
      const targetCity = state.cities[spy.targetCityId];
      if (!targetCity) {
        // City was destroyed/captured — recall spy to idle
        state = replaceSpy(state, civId, {
          ...spy,
          status: 'idle',
          targetCivId: null,
          targetCityId: null,
          infiltrationCityId: null,
          cityVisionTurnsLeft: 0,
          position: null,
          currentMission: null,
        });
        bus.emit('espionage:spy-recalled', {
          civId, spyId: spy.id, reason: 'city_destroyed',
        });
        continue;
      }

      // Passive fog reveal around stationed city
      const revealRadius = 3;
      state = seeTilesWithOtherEyes(state, civId, Object.keys(state.map.tiles)
        .map(parseHexKey)
        .filter(coord => mapDistance(state.map, coord, targetCity.position) <= revealRadius));

      // Passive troop monitoring — emit event with units near city
      const nearbyUnits: Array<{ type: string; position: HexCoord }> = [];
      for (const unit of Object.values(state.units)) {
        if (unit.owner === spy.targetCivId &&
            mapDistance(state.map, unit.position, targetCity.position) <= 4) {
          nearbyUnits.push({ type: unit.type, position: unit.position });
        }
      }
      if (nearbyUnits.length > 0) {
        bus.emit('espionage:mission-succeeded', {
          civId, spyId: spy.id, missionType: 'monitor_troops' as SpyMissionType,
          result: { nearbyUnits, passive: true } as Record<string, unknown>,
        });
      }
    }
  }
  return state;
}

/** Refresh the civ's spy-slot cap from its completed espionage techs. */
function refreshMaxSpies(state: GameState, civId: string): GameState {
  // Update maxSpies based on current tech
  let maxSpies = 0;
  const civ = state.civilizations[civId];
  if (civ) {
    for (const [techId, spyCount] of Object.entries(ESPIONAGE_TECH_MAX_SPIES)) {
      if (civ.techState.completed.includes(techId)) {
        maxSpies = Math.max(maxSpies, spyCount);
      }
    }
    state = { ...state, espionage: { ...state.espionage!, [civId]: { ...requireIndex(state.espionage!, civId), maxSpies } } };
  }
  return state;
}

/** Decay every city's spy-injected unrest by 5 per turn. */
function decaySpyUnrest(state: GameState): GameState {
  // Decay spy unrest bonus 5 per turn
  const decayedCities = Object.fromEntries(
    Object.entries(state.cities).map(([cityId, city]) =>
      city.spyUnrestBonus > 0
        ? [cityId, { ...city, spyUnrestBonus: Math.max(0, city.spyUnrestBonus - 5) }]
        : [cityId, city],
    ),
  );
  state = { ...state, cities: decayedCities };
  return state;
}

/**
 * Apply the mission consequences the turn earned (#1201). Each goes through the
 * canonical transition that owns it, and its domain event is emitted only after the
 * state mutation — so an observer never sees a flip/interception event whose state
 * has not actually changed.
 */
function applyEspionageConsequences(
  state: GameState,
  consequences: EspionageConsequence[],
  bus: EventBus,
): GameState {
  for (const consequence of consequences) {
    switch (consequence.kind) {
      case 'transfer-city': {
        const { cityId, civId, victimCivId } = consequence.event;
        if (state.cities[cityId]?.owner === victimCivId) {
          state = transferCapturedCityOwnership(state, cityId, civId, state.turn);
          bus.emit('espionage:city-flipped', consequence.event);
        }
        break;
      }
      case 'remove-trade-route': {
        if (state.marketplace?.tradeRoutes.some(r => r.id === consequence.event.routeId)) {
          state = removeRouteById(state, consequence.event.routeId, bus, 'espionage');
          bus.emit('espionage:courier-intercepted', consequence.event);
        }
        break;
      }
      default: {
        const unhandled: never = consequence;
        throw new Error(`Unhandled espionage consequence: ${JSON.stringify(unhandled)}`);
      }
    }
  }
  return state;
}

/**
 * The espionage turn orchestrator (#1009): one named phase per responsibility,
 * in the exact pre-split order. It owns no rule of its own -- it sequences the
 * domain transitions above.
 */
export function processEspionageTurn(state: GameState, bus: EventBus): GameState {
  if (!state.espionage) return state;

  const turnSeed = `esp-turn-${state.gameId ?? 'legacy'}-${state.turn}`;
  // #1201: authoritative mission consequences are collected during the per-civ loop
  // and applied here, by the turn itself, after `decaySpyUnrest` (where turn-manager.ts
  // used to apply them from the emitted events).
  const consequences: EspionageConsequence[] = [];

  for (const civId of Object.keys(state.espionage!)) {
    state = turnEligibleCapturedSpiesForCiv(state, civId, bus);
    state = resolveDueDebriefsForCiv(state, civId, bus);

    state = withEspionageCiv(state, civId, pruneDetectedThreats(requireIndex(state.espionage!, civId), state.turn));
    const civEspBefore: EspionageCivState = requireIndex(state.espionage!, civId);
    const civBonus = resolveCivDefinition(state, state.civilizations[civId]?.civType ?? '')?.bonusEffect;
    const xpMultiplier = civBonus?.type === 'espionage_growth' ? 1 + civBonus.experienceBonus : 1;
    const spyTurnResult = processSpyTurn(civEspBefore, `${turnSeed}-${civId}`, xpMultiplier, { gameState: state, civId });
    const events = spyTurnResult.events;
    state = withEspionageCiv(state, civId, spyTurnResult.state);

    const eventOutcome = applySpyTurnEvents(state, civId, civEspBefore, spyTurnResult.state, events, bus, consequences);
    state = eventOutcome.state;
    state = withEspionageCiv(state, civId, eventOutcome.espionageCiv);

    state = recallSpiesFromLostTargets(state, civId, bus);
    state = autoExfiltrateDisplacedSpies(state, civId, bus);
    state = applyPassiveCaptureDetection(state, civId, bus);
    state = applyStationedSpyPassiveAbilities(state, civId, bus);
    state = refreshMaxSpies(state, civId);
  }

  state = decaySpyUnrest(state);
  state = applyEspionageConsequences(state, consequences, bus);

  // #419 PR 2: evidence that arrived this turn (a captured spy, a detected threat) reveals the actor of an earlier
  // operation exactly once. The notice goes to the victim only. A human victim's forced Go-public response is
  // resolved immediately (#419 automation); the reveal stays viewer-scoped.
  for (const victimId of Object.keys(state.espionage ?? {})) {
    const outcome = traceOperationIncidents(state, victimId);
    state = outcome.state;
    for (const traced of outcome.traced) bus.emit('espionage:incident-traced', traced);
    const victim = state.civilizations[victimId];
    if (victim?.isHuman && !victim.isEliminated) {
      const auto = autoExposeConfirmedIncidents(state, victimId);
      state = auto.state;
      for (const exposure of auto.exposures) bus.emit('espionage:went-public', exposure);
    }
  }
  return state;
}

export type SweepDenialReason = 'no-spy' | 'not-embedded' | 'already-swept';

export const SWEEP_DENIAL_MESSAGES: Record<SweepDenialReason, string> = {
  'no-spy': 'That spy is not available.',
  'not-embedded': 'Only a spy guarding one of your cities can run a sweep.',
  'already-swept': 'This spy has already run a sweep this turn.',
};

export type SweepResult = Result<{ state: GameState; expelledSpyIds: string[] }, SweepDenialReason>;

/**
 * A counter-intelligence sweep by a spy guarding one of the sweeper's cities, for the player's panel and
 * the AI alike. Every foreign spy it detects there is expelled the way a spy caught failing a mission is
 * (`processSpyTurn`'s expulsion): sent home on cooldown, with the sweeper's relations toward its owner and
 * the owner's toward the sweeper both worse, and its owner told (`espionage:spy-expelled`). Before this the
 * detected ids reached only a toast and the infiltrator kept working. One sweep per spy per turn.
 */
export function runCounterIntelSweep(
  state: GameState,
  sweeperCivId: string,
  spyId: string,
  bus?: EventBus,
): SweepResult {
  const sweeperEsp = state.espionage?.[sweeperCivId];
  const spy = sweeperEsp?.spies[spyId];
  if (!sweeperEsp || !spy) return { ok: false, reason: 'no-spy' };
  if (spy.status !== 'embedded' || !spy.targetCityId) return { ok: false, reason: 'not-embedded' };
  if (spy.lastSweepTurn === state.turn) return { ok: false, reason: 'already-swept' };

  const swept = attemptSweep(sweeperEsp, spyId, `sweep-${state.gameId ?? 'legacy'}-${spyId}-${state.turn}`, state);
  let next: GameState = { ...state, espionage: { ...state.espionage, [sweeperCivId]: swept.state } };
  const expelledSpyIds: string[] = [];
  for (const [ownerId, ownerEsp] of Object.entries(state.espionage ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (ownerId === sweeperCivId) continue;
    for (const caughtId of swept.detectedSpyIds.filter(id => ownerEsp.spies[id]).sort()) {
      const caught = requireIndex(ownerEsp.spies, caughtId);
      next = { ...next, espionage: { ...next.espionage, [ownerId]: expelSpy(requireIndex(next.espionage!, ownerId), caughtId, EXPULSION_COOLDOWN) } };
      const sweeper = next.civilizations[sweeperCivId];
      const owner = next.civilizations[ownerId];
      if (sweeper && owner) {
        next = {
          ...next,
          civilizations: {
            ...next.civilizations,
            [sweeperCivId]: { ...sweeper, diplomacy: handleSpyExpelled(sweeper.diplomacy, ownerId, state.turn) },
            [ownerId]: { ...owner, diplomacy: modifyRelationship(owner.diplomacy, sweeperCivId, -5) },
          },
        };
      }
      expelledSpyIds.push(caughtId);
      bus?.emit('espionage:spy-expelled', {
        civId: ownerId, spyId: caughtId, spyName: caught.name, fromCivId: sweeperCivId, cooldownTurns: EXPULSION_COOLDOWN,
      });
    }
  }
  return { ok: true, state: next, expelledSpyIds };
}
