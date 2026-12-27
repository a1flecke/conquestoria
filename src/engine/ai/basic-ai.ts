import type { EventBus } from '@/kernel/event-bus';
import { getCivilizationLiveness, withUnit } from '@/domain/civs';
import { withCivilizationContactsFromVisibility } from '@/systems/discovery-system';
import { updateAndRefreshVisibility } from '@/systems/last-seen-presentation';
import { initializeLegendaryWonderProjectsForAllCities } from '@/systems/legendary-wonder-system';
import { applyAiPromotions } from '@/systems/unit-promotions';
import { runCityEconomies } from './ai-city-economy-turn';
import {
  chooseReligionBoon, directWorkers, pillageUnderfoot, sendMissionaries,
} from './ai-civil-units';
import { applyAiMinorCivQuestPayments } from './ai-diplomacy';
import { conductDiplomacy } from './ai-diplomacy-turn';
import { applyAiGoPublic } from './ai-espionage-grudges';
import {
  infiltrateCities, judgeCapturedSpies, startSpyMissions, stationDefensiveSpy, sweepCities,
} from './ai-espionage-turn';
import { retireSurplusUnits } from './ai-force-lifecycle';
import { foundCities, resettlingUnitIds } from './ai-founding-turn';
import {
  appeaseCities, applyAiCityLevyPolicy, assignGovernors, chooseCityFocus, chooseGovernancePolicies, considerFederalism,
} from './ai-governance-turn';
import { unloadIdleTransports } from './ai-idle-cargo';
import { fortifyIdleAIGarrisons } from './ai-idle-rest';
import { employIdleUnits } from './ai-idle-units';
import { processMajorCivStrategicTurn } from './ai-major-turn';
import { NATIONAL_INTENT_POSTURE } from './ai-national-intent-posture';
import { getPersonality } from './ai-personality';
import { applyPirateAiResponse } from './ai-pirate-response';
import { prepareMajorCivStrategicPlan, type PreparedMajorCivPlan } from './ai-prepared-turn';
import { applyAIResearch } from './ai-research';
import { processAIResettlement } from './ai-resettlement';
import { processAIResourceMarketplace } from './ai-resource-marketplace';
import { escortSettlers } from './ai-settler-escort';
import { coordinateTactics } from './ai-tactical-coordinator';
import { applyAIExportPolicies } from './ai-trade-strategy';
import { establishOutposts, establishTradeRoutes } from './ai-trade-turn';
import { createUnitLedger, type AITurn, type GameState } from './ai-turn-agenda';
import { abandonLostLegendaryWonderRace, startReadyWonders } from './ai-wonder-race';

/**
 * #1066 follow-up: a unit a plan wants is taken off its standing order. Auto-exploration almost never runs out of
 * targets, so without this a unit it once picked up went on exploring at the start of every round and had no movement
 * left when its plan came to order it.
 */
function recallToPlans(state: GameState, { units }: AITurn): GameState {
  let next = state;
  for (const unitId of units.heldBy('plan')) {
    const unit = next.units[unitId];
    if (unit?.automation?.mode === 'auto-explore' || unit?.automation?.mode === 'journey') {
      next = withUnit(next, { ...unit, automation: undefined });
    }
  }
  return next;
}

/** What the civilization sees now, and whom it meets by it. */
function lookAround(state: GameState, civId: string, bus: EventBus): GameState {
  const seen = withCivilizationContactsFromVisibility(updateAndRefreshVisibility(state, civId), civId);
  for (const contact of seen.contacts) bus.emit('civilization:first-contact', contact);
  return seen.state;
}

/** Promotions, a wonder race already lost, and a civilization that has lost its last city: before any plan is read. */
function openTurn(state: GameState, civId: string, bus: EventBus): GameState {
  const abandonment = abandonLostLegendaryWonderRace(applyAiPromotions(state, civId), civId);
  for (const event of abandonment.lostEvents) bus.emit('wonder:legendary-lost', event);
  return abandonment.state;
}

/**
 * One AI civilization's turn. This file only says in what order things are done; each step lives in the module of its
 * domain and hands the state on.
 */
export function processPreparedAITurn(
  state: GameState,
  prepared: PreparedMajorCivPlan,
  bus: EventBus,
): { state: GameState } {
  const { civId } = prepared;
  let next = initializeLegendaryWonderProjectsForAllCities(state);
  const civ = next.civilizations[civId];
  if (!civ) return { state: next };
  const personality = getPersonality(next, civ.civType);
  next = openTurn(next, civId, bus);
  const resettling = getCivilizationLiveness(next, civId).reason === 'settler' ? resettlingUnitIds(next, civId) : [];
  const beforeResettlement = next;
  next = processAIResettlement(next, civId, bus);
  const plan = next === beforeResettlement ? prepared : prepareMajorCivStrategicPlan(next, civId);

  const units = createUnitLedger();
  units.hold(resettling, 'resettlement');
  units.hold(Object.values(plan.assignments.assignmentsByPlanId).flat(), 'plan');
  units.hold(plan.assignments.recoveryUnitIds, 'recovery');
  units.hold(Object.keys(plan.portfolio.upgradeRoutesByUnitId), 'upgrade');
  const turn: AITurn = {
    civId, bus, personality, prepared: plan, units,
    posture: NATIONAL_INTENT_POSTURE[plan.nationalIntent.current],
  };

  next = recallToPlans(next, turn);
  next = chooseCityFocus(next, turn);
  next = applyAiCityLevyPolicy(next, civId);
  next = foundCities(next, turn);
  next = chooseReligionBoon(next, turn);
  next = directWorkers(next, turn);
  next = pillageUnderfoot(next, turn, true);
  next = sendMissionaries(next, turn);

  // #2308: the army, its ships and its aircraft move first, as one. No later step sends a unit they have ordered
  // anywhere, and no plan orders it again; one that stands in a city counts as its guard, and one may be told to rest.
  const { state: escorted, escortIds } = escortSettlers(next, civId, plan, units.heldBy('resettlement', 'recovery', 'upgrade'), bus);
  units.hold(escortIds, 'escort');
  const coordinated = coordinateTactics(escorted, civId, plan, units.heldBy('resettlement', 'recovery', 'upgrade', 'escort'), bus);
  for (const id of escortIds) coordinated.claim(id);
  units.hold(coordinated.unitIds, 'army');
  next = coordinated.state;
  next = unloadIdleTransports(next, turn);
  next = employIdleUnits(next, turn);
  const strategicTurn = processMajorCivStrategicTurn(next, plan, bus, {
    excludedUnitIds: units.heldBy('resettlement'),
    coordinated,
  });
  next = pillageUnderfoot(strategicTurn.state, turn, false);

  next = processAIResourceMarketplace(next, civId);
  next = applyAIExportPolicies(next, civId);
  next = applyPirateAiResponse(next, civId, bus);
  // Pursue assigned economic chain steps before discretionary spending.
  next = applyAiMinorCivQuestPayments(next, civId, bus);
  next = establishTradeRoutes(next, turn);
  next = establishOutposts(next, turn);
  const research = applyAIResearch(next, civId, plan, personality);
  next = research.state;
  if (research.startedTechId) bus.emit('tech:started', { civId, techId: research.startedTechId });
  next = appeaseCities(next, turn);
  next = considerFederalism(next, turn);
  next = chooseGovernancePolicies(next, turn);
  next = assignGovernors(next, turn);
  next = startReadyWonders(next, turn);
  next = runCityEconomies(next, turn);

  next = lookAround(next, civId, bus);
  next = conductDiplomacy(next, turn, strategicTurn.primaryPlanMadeProgress);
  next = stationDefensiveSpy(next, turn);
  next = sweepCities(next, turn);
  next = infiltrateCities(next, turn);
  // #419 PR 3: tell the world who struck us while the evidence is fresh (same paired command the player's button uses).
  next = applyAiGoPublic(next, civId, bus);
  next = startSpyMissions(next, turn);
  next = judgeCapturedSpies(next, turn);

  next = retireSurplusUnits(next, civId, plan, bus);
  next = fortifyIdleAIGarrisons(next, civId);
  return { state: lookAround(next, civId, bus) };
}
