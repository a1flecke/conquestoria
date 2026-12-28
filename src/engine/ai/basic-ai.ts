import type { EventBus } from '@/kernel/event-bus';
import { isCombatWarship } from '@/systems/blockade-system';
import { withCivilizationContactsFromVisibility } from '@/systems/discovery-system';
import { updateAndRefreshVisibility } from '@/systems/last-seen-presentation';
import { initializeLegendaryWonderProjectsForAllCities } from '@/systems/legendary-wonder-system';
import { isSpyUnitType } from '@/systems/spy-unit-types';
import { applyAiPromotions } from '@/systems/unit-promotions';
import { withUnit } from '@/domain/civs';
import { hasAITradeRole } from '@/systems/unit-strategic-roles';
import { runCityEconomies } from './ai-city-economy-turn';
import {
  chooseReligionBoon, directWorkers, pillageAfterFighting, pillageWithIdleUnits, sendMissionaries,
} from './ai-civil-units';
import { applyAiMinorCivQuestPayments } from './ai-diplomacy';
import type { AIDecisionTrace } from './ai-decision-trace';
import { conductDiplomacy, recordFor } from './ai-diplomacy-turn';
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
import { createUnitLedger, ownCiv, type AgendaItem, type AITurn, type GameState } from './ai-turn-agenda';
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
function lookAround(state: GameState, { civId, bus }: AITurn): GameState {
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

/** Every unit that already has an owner when the turn opens: the plans' soldiers, the wounded, and those with a trade. */
function claimStandingUnits(state: GameState, { civId, prepared, units }: AITurn, resettling: Iterable<string>): void {
  units.claim(resettling, 'resettlement');
  units.claim(prepared.assignments.recoveryUnitIds, 'recovery');
  units.claim(Object.keys(prepared.portfolio.upgradeRoutesByUnitId), 'upgrade');
  const planned = Object.values(prepared.assignments.assignmentsByPlanId).flat();
  // #1875: cargo travels with its hull, so whoever is aboard a plan's transport is that plan's.
  units.claim(planned.flatMap(id => [id, ...state.units[id]?.cargoUnitIds ?? []]), 'plan');
  for (const unitId of ownCiv(state, civId).units) {
    const type = state.units[unitId]?.type;
    if (!type) continue;
    if (type === 'worker' || type === 'missionary') units.claim([unitId], type);
    else if (hasAITradeRole(type)) units.claim([unitId], 'trader');
    else if (isSpyUnitType(type)) units.claim([unitId], 'spy');
  }
}

/** In a war a settler's escort goes ahead of it. */
function sendEscorts(state: GameState, { civId, bus, prepared, units }: AITurn): GameState {
  const escorted = escortSettlers(state, civId, prepared, units.held('plan'), bus);
  units.claim(escorted.escortIds, 'escort');
  return escorted.state;
}

/** #2308: the army, its ships and its aircraft move first, as one; the plans carry on with whoever it has not ordered. */
function moveArmy(state: GameState, { civId, bus, prepared, units, findings }: AITurn): GameState {
  const coordinated = coordinateTactics(state, civId, prepared, units.held('plan'), bus);
  for (const id of units.heldBy('escort')) coordinated.claim(id);
  units.claim(coordinated.unitIds, 'army');
  findings.army = coordinated;
  return coordinated.state;
}

function carryOutPlans(state: GameState, { bus, prepared, units, findings }: AITurn): GameState {
  const strategic = processMajorCivStrategicTurn(state, prepared, bus, {
    excludedUnitIds: units.held('plan', 'army', 'escort', 'upgrade'),
    coordinated: findings.army,
  });
  units.claim(strategic.upgradingUnitIds, 'upgrade');
  findings.primaryPlanMadeProgress = strategic.primaryPlanMadeProgress;
  findings.traces.push(...strategic.traces);
  return strategic.state;
}

/** The last thing done: soldiers standing in a city who had nothing to do dig in, whoever they belong to. */
function digIn(state: GameState, { civId, units }: AITurn): GameState {
  const next = fortifyIdleAIGarrisons(state, civId);
  units.claim(ownCiv(state, civId).units.filter(id => next.units[id] !== state.units[id]), 'garrison');
  return next;
}

function answerPirates(state: GameState, { civId, bus, units }: AITurn): GameState {
  units.claim(ownCiv(state, civId).units.filter(id => {
    const unit = state.units[id];
    return unit !== undefined && isCombatWarship(unit);
  }), 'raider');
  return applyPirateAiResponse(state, civId, bus, units.heldBy('resettlement', 'recovery', 'upgrade', 'homeward'));
}

function chooseResearch(state: GameState, { civId, bus, prepared, personality }: AITurn): GameState {
  const research = applyAIResearch(state, civId, prepared, personality);
  if (research.startedTechId) bus.emit('tech:started', { civId, techId: research.startedTechId });
  return research.state;
}

/** Units whose fight, march or wait is over: what is left of their turn is free for a deed on the spot. */
const DONE_WITH_THEIR_ORDERS = ['raider', 'plan', 'army', 'escort', 'home-guard', 'explorer', 'transport'] as const;

/** The order of an AI civilization's turn. Each step lives in the module of its domain and hands the state on. */
export const AI_AGENDA: readonly AgendaItem[] = [
  { name: 'recall-to-plans', run: recallToPlans, orders: ['plan'] },
  { name: 'city-focus', run: chooseCityFocus },
  { name: 'city-levy', run: (state, { civId }) => applyAiCityLevyPolicy(state, civId) },
  { name: 'found-cities', run: foundCities, orders: ['founding'] },
  { name: 'religion-boon', run: chooseReligionBoon },
  { name: 'workers', run: directWorkers, orders: ['worker'] },
  { name: 'pillage-idle', run: pillageWithIdleUnits, orders: ['raider'] },
  { name: 'missionaries', run: sendMissionaries, orders: ['missionary'] },
  { name: 'escorts', run: sendEscorts, orders: ['escort'] },
  { name: 'army', run: moveArmy, orders: ['army', 'escort'] },
  // Whom neither army nor plan has claimed finds its work before the plans go on, so nobody with a task is sent off.
  { name: 'idle-cargo', run: unloadIdleTransports, orders: ['transport', 'worker', 'missionary', 'trader', 'spy'] },
  {
    name: 'idle-units', run: employIdleUnits,
    orders: ['home-guard', 'homeward', 'recovery', 'pathfinder', 'resting', 'explorer'],
  },
  { name: 'plans', run: carryOutPlans, orders: ['plan', 'upgrade'] },
  { name: 'pillage-after-fighting', run: pillageAfterFighting, orders: DONE_WITH_THEIR_ORDERS },

  { name: 'marketplace', run: (state, { civId }) => processAIResourceMarketplace(state, civId) },
  { name: 'exports', run: (state, { civId }) => applyAIExportPolicies(state, civId) },
  { name: 'pirates', run: answerPirates, orders: DONE_WITH_THEIR_ORDERS },
  // Pursue assigned economic chain steps before discretionary spending.
  { name: 'quest-payments', run: (state, turn) => applyAiMinorCivQuestPayments(state, turn.civId, turn.bus, recordFor(state, turn)) },
  { name: 'open-trade-routes', run: establishTradeRoutes, orders: ['trader'] },
  { name: 'outposts', run: establishOutposts, orders: ['outpost', ...DONE_WITH_THEIR_ORDERS] },
  { name: 'research', run: chooseResearch },
  { name: 'appease', run: appeaseCities },
  { name: 'federalism', run: considerFederalism },
  { name: 'governance-policies', run: chooseGovernancePolicies },
  { name: 'governors', run: assignGovernors },
  { name: 'wonders', run: startReadyWonders },
  { name: 'city-economies', run: runCityEconomies },
  { name: 'look-around', run: lookAround },
  { name: 'diplomacy', run: conductDiplomacy },
  { name: 'defensive-spy', run: stationDefensiveSpy, orders: ['spy'] },
  { name: 'sweeps', run: sweepCities },
  { name: 'infiltration', run: infiltrateCities, orders: ['spy'] },
  // #419 PR 3: tell the world who struck us while the evidence is fresh (same paired command the player's button uses).
  { name: 'go-public', run: (state, { civId, bus }) => applyAiGoPublic(state, civId, bus) },
  { name: 'spy-missions', run: startSpyMissions },
  { name: 'captured-spies', run: judgeCapturedSpies },
  { name: 'retire-surplus', run: (state, { civId, prepared, bus }) => retireSurplusUnits(state, civId, prepared, bus) },
  { name: 'dig-in', run: digIn, orders: ['garrison'] },
  { name: 'last-look', run: lookAround },
];

/** Brings the civilization to the point where its agenda can run, or `null` when it is no longer in the game. */
export function openAITurn(
  state: GameState, prepared: PreparedMajorCivPlan, bus: EventBus,
): { state: GameState; turn: AITurn | null } {
  const { civId } = prepared;
  let next = initializeLegendaryWonderProjectsForAllCities(state);
  const civ = next.civilizations[civId];
  if (!civ) return { state: next, turn: null };
  const personality = getPersonality(next, civ.civType);
  next = openTurn(next, civId, bus);
  const resettling = resettlingUnitIds(next, civId);
  const beforeResettlement = next;
  next = processAIResettlement(next, civId, bus);
  const plan = next === beforeResettlement ? prepared : prepareMajorCivStrategicPlan(next, civId);
  const turn: AITurn = {
    civId, bus, personality, prepared: plan,
    units: createUnitLedger(),
    posture: NATIONAL_INTENT_POSTURE[plan.nationalIntent.current],
    findings: { army: undefined, primaryPlanMadeProgress: false, traces: [] },
  };
  claimStandingUnits(next, turn, resettling);
  return { state: next, turn };
}

/** One AI civilization's turn: its agenda, from the first step to the last. */
export function processPreparedAITurn(
  state: GameState,
  prepared: PreparedMajorCivPlan,
  bus: EventBus,
): { state: GameState; traces: readonly AIDecisionTrace[] } {
  const { state: opened, turn } = openAITurn(state, prepared, bus);
  if (!turn) return { state: opened, traces: [] };
  return {
    state: AI_AGENDA.reduce((now, step) => step.run(now, turn), opened),
    traces: turn.findings.traces,
  };
}
