import { requireIndex } from '@/kernel/record-entry';
import {
  endMinorCivQuestForWar,
  getCivilizationLiveness,
  isMinorCivAtWar,
  requireMajorCiv,
  withMajorCiv,
  withMinorCiv,
} from '@/domain/civs';
import type { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { modifyRelationship } from './diplomacy-state';
import { applyVassalageWarConsequences } from './diplomacy-system';
import { getActiveVassalIds } from './diplomacy-vassal-rules';
import { declareWar, makePeace } from './diplomacy-war';
import { hasAccessibleLuxury } from './quest-objective-system';
import { applyQuestGameplayAction, type ChainTransition } from './quest-chain-system';
import { resolveCivilizationEra } from '@/domain/research';
import { reconcileMinorCivLeagues } from './minor-civ-league-system';

const REPARATIONS_BASE_COST = 40;
const REPARATIONS_ERA_COST = 10;
const REPARATIONS_PRESSURE_REDUCTION = 20;
const REPARATIONS_RELATIONSHIP_REPAIR = 8;

export interface MinorCivActionResult {
  state: GameState;
  ok: boolean;
  reason?: string;
  transitions: ChainTransition[];
}

function validatePair(state: GameState, majorCivId: string, minorCivId: string): string | null {
  if (!state.civilizations[majorCivId] || !getCivilizationLiveness(state, majorCivId).living) return 'Civilization not found.';
  const minorCiv = state.minorCivs[minorCivId];
  if (!minorCiv || minorCiv.isDestroyed) return 'City-state not found.';
  if (isMinorCivAtWar(state, majorCivId, minorCivId)) return 'This action is unavailable while at war.';
  return null;
}

export function performMinorCivGift(
  state: GameState,
  majorCivId: string,
  minorCivId: string,
): MinorCivActionResult {
  const invalid = validatePair(state, majorCivId, minorCivId);
  if (invalid) return { state, ok: false, reason: invalid, transitions: [] };
  const quest = requireIndex(state.minorCivs, minorCivId).activeQuests[majorCivId];
  const amount = quest?.target.type === 'gift_gold' ? quest.target.amount : 25;
  if (!Number.isFinite(amount) || amount <= 0) {
    return { state, ok: false, reason: 'Invalid gift amount.', transitions: [] };
  }
  const actorGold = requireMajorCiv(state.civilizations, majorCivId, 'performMinorCivGift').gold;
  if (!Number.isFinite(actorGold) || actorGold < amount) {
    return { state, ok: false, reason: `Requires ${amount} gold.`, transitions: [] };
  }

  if (!Number.isFinite(state.turn)) {
    return { state, ok: false, reason: 'Gift timing is unavailable.', transitions: [] };
  }
  if (quest?.target.type === 'gift_gold') {
    const result = applyQuestGameplayAction(state, {
      type: 'gift_gold', actorCivId: majorCivId, minorCivId, amount, turn: state.turn,
    });
    return { ...result, ok: true };
  }

  let nextState = state;
  nextState = withMajorCiv(nextState, majorCivId, current => ({ ...current, gold: current.gold - amount }));
  nextState = withMinorCiv(nextState, minorCivId, {
    diplomacy: modifyRelationship(requireIndex(nextState.minorCivs, minorCivId).diplomacy, majorCivId, 10),
  });
  return { state: nextState, ok: true, transitions: [] };
}

export function performMinorCivFestival(
  state: GameState,
  majorCivId: string,
  minorCivId: string,
): MinorCivActionResult {
  const invalid = validatePair(state, majorCivId, minorCivId);
  if (invalid) return { state, ok: false, reason: invalid, transitions: [] };
  if (!Number.isFinite(state.turn)) {
    return { state, ok: false, reason: 'Festival timing is unavailable.', transitions: [] };
  }
  const quest = requireIndex(state.minorCivs, minorCivId).activeQuests[majorCivId];
  if (quest?.target.type !== 'sponsor_festival') {
    return { state, ok: false, reason: 'No festival is currently requested.', transitions: [] };
  }
  if (!Number.isFinite(quest.target.amount) || quest.target.amount <= 0) {
    return { state, ok: false, reason: 'Invalid festival cost.', transitions: [] };
  }
  if (!hasAccessibleLuxury(state, majorCivId)) {
    return { state, ok: false, reason: 'Requires access to a luxury resource.', transitions: [] };
  }
  const actorGold = requireMajorCiv(state.civilizations, majorCivId, 'performMinorCivFestival').gold;
  if (!Number.isFinite(actorGold) || actorGold < quest.target.amount) {
    return { state, ok: false, reason: `Requires ${quest.target.amount} gold.`, transitions: [] };
  }
  const result = applyQuestGameplayAction(state, {
    type: 'sponsor_festival', actorCivId: majorCivId, minorCivId, turn: state.turn,
  });
  return { ...result, ok: true };
}

function grievanceStatusForPressure(pressure: number, era: number) {
  if (era <= 1) return 'wary';
  if (pressure >= 70) return 'coalition-talks';
  if (pressure >= 45) return 'mobilizing';
  return 'wary';
}

export function minorCivReparationsCost(state: GameState, civId: string): number {
  return REPARATIONS_BASE_COST + resolveCivilizationEra(state.civilizations[civId]?.techState.completed ?? []) * REPARATIONS_ERA_COST;
}

export function performMinorCivReparations(
  state: GameState,
  majorCivId: string,
  minorCivId: string,
): MinorCivActionResult {
  const invalid = validatePair(state, majorCivId, minorCivId);
  if (invalid) return { state, ok: false, reason: invalid, transitions: [] };
  if (!Number.isFinite(state.turn)) {
    return { state, ok: false, reason: 'Reparations timing is unavailable.', transitions: [] };
  }
  const grievance = requireIndex(state.minorCivs, minorCivId).regionalGrievanceByCiv?.[majorCivId];
  if (!grievance || !Number.isFinite(grievance.pressure) || grievance.pressure < 20) {
    return { state, ok: false, reason: 'No active regional grievance.', transitions: [] };
  }
  const cost = minorCivReparationsCost(state, majorCivId);
  const actorGold = requireMajorCiv(state.civilizations, majorCivId, 'performMinorCivReparations').gold;
  if (!Number.isFinite(actorGold) || actorGold < cost) {
    return { state, ok: false, reason: `Requires ${cost} gold.`, transitions: [] };
  }

  let nextState = state;
  nextState = withMajorCiv(nextState, majorCivId, current => ({ ...current, gold: current.gold - cost }));
  const nextMinor = requireIndex(nextState.minorCivs, minorCivId);
  const nextPressure = Math.max(0, grievance.pressure - REPARATIONS_PRESSURE_REDUCTION);
  const reparationsCause = {
    type: 'reparations' as const,
    turn: nextState.turn,
    actorCivId: majorCivId,
    pressure: -REPARATIONS_PRESSURE_REDUCTION,
  };
  nextState = withMinorCiv(nextState, minorCivId, {
    diplomacy: modifyRelationship(nextMinor.diplomacy, majorCivId, REPARATIONS_RELATIONSHIP_REPAIR),
    regionalGrievanceByCiv: {
      ...nextMinor.regionalGrievanceByCiv,
      [majorCivId]: {
        ...grievance,
        pressure: nextPressure,
        status: grievanceStatusForPressure(nextPressure, resolveCivilizationEra(requireMajorCiv(nextState.civilizations, majorCivId, 'performMinorCivReparations').techState.completed)),
        lastUpdatedTurn: nextState.turn,
        causes: [...grievance.causes, reparationsCause].slice(-8),
      },
    },
  });
  return { state: reconcileMinorCivLeagues(nextState), ok: true, transitions: [] };
}

export function setMinorCivWarState(
  state: GameState,
  majorCivId: string,
  minorCivId: string,
  atWar: boolean,
  bus?: EventBus,
): MinorCivActionResult {
  const majorCiv = state.civilizations[majorCivId];
  const minorCiv = state.minorCivs[minorCivId];
  if (!majorCiv || !getCivilizationLiveness(state, majorCivId).living || !minorCiv || minorCiv.isDestroyed) {
    return { state, ok: false, reason: 'Diplomatic party not found.', transitions: [] };
  }
  if (majorCiv.diplomacy.vassalage.overlord) return { state, ok: false, reason: 'Your overlord controls war and peace.', transitions: [] };
  const majorAtWar = majorCiv.diplomacy.atWarWith.includes(minorCivId);
  const minorAtWar = minorCiv.diplomacy.atWarWith.includes(majorCivId);
  if ((atWar && majorAtWar && minorAtWar) || (!atWar && !majorAtWar && !minorAtWar)) {
    return { state, ok: true, transitions: [] };
  }

  let nextState = state;
  let minorDiplomacy = requireIndex(nextState.minorCivs, minorCivId).diplomacy;
  if (atWar) {
    if (!majorAtWar) {
      nextState = withMajorCiv(nextState, majorCivId, major => ({ ...major, diplomacy: declareWar(major.diplomacy, minorCivId, state.turn) }));
    }
    if (!minorAtWar) minorDiplomacy = declareWar(minorDiplomacy, majorCivId, state.turn);
  } else {
    if (majorAtWar) {
      nextState = withMajorCiv(nextState, majorCivId, major => ({ ...major, diplomacy: makePeace(major.diplomacy, minorCivId, state.turn) }));
    }
    if (minorAtWar) minorDiplomacy = makePeace(minorDiplomacy, majorCivId, state.turn);
    // #1054: the war branch below runs applyVassalageWarConsequences, which drags
    // this civ's vassals into its city-state wars. The peace branch has to undo
    // that or they are stranded — a vassal is blocked from setMinorCivWarState
    // too ("Your overlord controls war and peace"), so it can never sue itself.
    for (const vassalId of getActiveVassalIds(state, majorCivId)) {
      const vassalAtWar = Boolean(nextState.civilizations[vassalId]?.diplomacy.atWarWith.includes(minorCivId));
      const minorAtWarWithVassal = minorDiplomacy.atWarWith.includes(vassalId);
      if (!vassalAtWar && !minorAtWarWithVassal) continue;
      if (vassalAtWar) {
        nextState = withMajorCiv(nextState, vassalId, vassal => ({ ...vassal, diplomacy: makePeace(vassal.diplomacy, minorCivId, state.turn) }));
      }
      if (minorAtWarWithVassal) {
        minorDiplomacy = makePeace(minorDiplomacy, vassalId, state.turn);
      }
      bus?.emit('diplomacy:vassal-auto-peace', { vassalId, overlordId: majorCivId, targetCivId: minorCivId });
    }
    nextState = withMinorCiv(nextState, minorCivId, { diplomacy: minorDiplomacy });
    return { state: reconcileMinorCivLeagues(nextState), ok: true, transitions: [] };
  }

  nextState = withMinorCiv(nextState, minorCivId, { diplomacy: minorDiplomacy });
  const ended = endMinorCivQuestForWar(requireIndex(nextState.minorCivs, minorCivId), majorCivId, state.turn);
  nextState = withMinorCiv(nextState, minorCivId, ended.minor);
  const transitions: ChainTransition[] = ended.brokenChainId
    ? [{ type: 'alliance-broken', majorCivId, minorCivId, chainId: ended.brokenChainId }] : [];
  const beforeVassalPropagation = requireIndex(nextState.minorCivs, minorCivId);
  nextState = applyVassalageWarConsequences(state, nextState, bus);
  const afterVassalPropagation = requireIndex(nextState.minorCivs, minorCivId);
  for (const vassalId of getActiveVassalIds(nextState, majorCivId)) {
    const prevChain = beforeVassalPropagation.chainStatusByCiv[vassalId];
    if (prevChain?.status === 'allied' && afterVassalPropagation.chainStatusByCiv[vassalId]?.status === 'broken') {
      transitions.push({ type: 'alliance-broken', majorCivId: vassalId, minorCivId, chainId: prevChain.chainId });
    }
  }
  return { state: reconcileMinorCivLeagues(nextState), ok: true, transitions };
}
