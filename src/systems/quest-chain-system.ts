import { draftOf } from '@/kernel/immutability';
import { requireIndex, withoutEntry } from '@/kernel/record-entry';
import { isMinorCivAtWar, requireMajorCiv, withMajorCiv, withMinorCiv, withUnit } from '@/domain/civs';
import type {
  GameState,
  HexCoord,
  MinorCivRelationshipStatus,
  Quest,
  QuestAction,
  QuestReward,
  UnitType,
} from '@/core/types';
import type { PendingEvent } from '@/kernel/event-bus';
import { modifyRelationship } from '@/domain/diplomacy';
import { createUnitForCiv, findLegalSpawnTile, spawnNeighbours } from '@/domain/units';
import { MINOR_CIV_DEFINITIONS } from '@/domain/civs';
import {
  getQuestChain,
  getQuestChainForArchetype,
  getQuestStepVariant,
  type QuestChainDefinition,
} from './quest-chain-definitions';
import { resolveCivilizationEra } from '@/domain/research';
import { applyResearchGain } from '@/domain/cities';
import {
  createQuestTarget,
  applyQuestObjectiveAction,
  isQuestObjectiveComplete,
  isQuestTargetFeasible,
} from './quest-objective-system';

export type ChainTransition =
  | { type: 'issued'; majorCivId: string; minorCivId: string; quest: Quest }
  | { type: 'pending'; majorCivId: string; minorCivId: string; chainId: string; stepIndex: 0 | 1 | 2 }
  | { type: 'progressed'; majorCivId: string; minorCivId: string; quest: Quest }
  | { type: 'completed'; majorCivId: string; minorCivId: string; quest: Quest; reward: QuestReward; completedTechId?: string }
  | { type: 'expired'; majorCivId: string; minorCivId: string; quest: Quest }
  | { type: 'retargeted'; majorCivId: string; minorCivId: string; quest: Quest }
  | { type: 'cancelled'; majorCivId: string; minorCivId: string; chainId: string; stepIndex: 0 | 1 | 2 }
  | { type: 'allied'; majorCivId: string; minorCivId: string; chainId: string }
  | { type: 'alliance-broken'; majorCivId: string; minorCivId: string; chainId: string };

export interface ChainTransitionResult {
  state: GameState;
  transitions: ChainTransition[];
}

/**
 * The payload is the transition without its `type`: a listener builds its notice event as `{ type: <event>, ...payload }`,
 * so a transition kind left in the payload would replace the event type (#1934 found every progressed, retargeted,
 * pending, cancelled and alliance-broken notice reported as an expiry this way). It carries no `GameState` either: a
 * listener reads the state the session holds when the event is delivered.
 */
function payloadOf<T extends ChainTransition>(transition: T): Omit<T, 'type'> {
  const { type: _kind, ...payload } = transition;
  return payload;
}

export function minorCivQuestTransitionEvents(transitions: readonly ChainTransition[]): PendingEvent[] {
  const events: PendingEvent[] = [];
  for (const transition of transitions) {
    switch (transition.type) {
      case 'issued': events.push({ type: 'minor-civ:quest-issued', data: payloadOf(transition) }); break;
      case 'pending': events.push({ type: 'minor-civ:quest-chain-pending', data: payloadOf(transition) }); break;
      case 'progressed': events.push({ type: 'minor-civ:quest-progressed', data: payloadOf(transition) }); break;
      case 'completed': {
        const { completedTechId, ...completed } = payloadOf(transition);
        events.push({ type: 'minor-civ:quest-completed', data: completed });
        // The reward's science finished a tech: announced like research (its consequences were applied with the reward).
        if (completedTechId) events.push({ type: 'tech:completed', data: { civId: transition.majorCivId, techId: completedTechId } });
        break;
      }
      case 'expired': events.push({ type: 'minor-civ:quest-expired', data: payloadOf(transition) }); break;
      case 'retargeted': events.push({ type: 'minor-civ:quest-retargeted', data: payloadOf(transition) }); break;
      case 'cancelled': events.push({ type: 'minor-civ:quest-cancelled', data: payloadOf(transition) }); break;
      case 'allied': events.push({ type: 'minor-civ:allied', data: payloadOf(transition) }); break;
      case 'alliance-broken': events.push({ type: 'minor-civ:alliance-broken', data: payloadOf(transition) }); break;
    }
  }
  return events;
}

function getChainForMinor(state: GameState, minorCivId: string): QuestChainDefinition | null {
  const minorCiv = state.minorCivs[minorCivId];
  const definition = MINOR_CIV_DEFINITIONS.find(candidate => candidate.id === minorCiv?.definitionId);
  return definition ? getQuestChainForArchetype(definition.archetype) : null;
}

function issueChainStep(
  state: GameState,
  minorCivId: string,
  majorCivId: string,
  chain: QuestChainDefinition,
  stepIndex: 0 | 1 | 2,
  currentTurn: number,
  pendingWindow?: { statusTurn: number; pendingExpiresOnTurn: number },
): ChainTransitionResult {
  const minorCiv = requireIndex(state.minorCivs, minorCivId);
  const step = chain.steps[stepIndex];
  const variant = getQuestStepVariant(chain, stepIndex, resolveCivilizationEra(requireMajorCiv(state.civilizations, majorCivId, 'issueChainStep').techState.completed));
  for (const option of [variant.preferred, ...variant.fallbacks]) {
    const target = createQuestTarget(
      { state, minorCivId, majorCivId, currentTurn, duration: step.duration },
      option,
    );
    if (!target) continue;
    const idCounters = draftOf(state.idCounters);
    const quest: Quest = {
      id: `quest-${idCounters.nextQuestId++}`,
      type: target.type,
      description: option.description,
      target,
      cityId: target.type === 'defeat_units' ? target.cityId : undefined,
      reward: { ...step.reward },
      progress: 0,
      status: 'active',
      turnIssued: currentTurn,
      expiresOnTurn: currentTurn + step.duration,
      chainId: chain.id,
      stepIndex,
    };
    const nextState = withMinorCiv({ ...state, idCounters }, minorCivId, {
      activeQuests: { ...minorCiv.activeQuests, [majorCivId]: quest },
      chainStatusByCiv: withoutEntry(minorCiv.chainStatusByCiv, majorCivId),
    });
    return { state: nextState, transitions: [{ type: 'issued', majorCivId, minorCivId, quest }] };
  }

  const nextState = withMinorCiv(state, minorCivId, {
    chainStatusByCiv: {
      ...minorCiv.chainStatusByCiv,
      [majorCivId]: {
        chainId: chain.id,
        status: 'pending',
        statusTurn: pendingWindow?.statusTurn ?? currentTurn,
        pendingStepIndex: stepIndex,
        pendingExpiresOnTurn: pendingWindow?.pendingExpiresOnTurn ?? currentTurn + 10,
      },
    },
    activeQuests: withoutEntry(minorCiv.activeQuests, majorCivId),
  });
  return {
    state: nextState,
    transitions: [{ type: 'pending', majorCivId, minorCivId, chainId: chain.id, stepIndex }],
  };
}

/**
 * Where a free-unit reward appears: the first of the civ's cities (roster order) whose centre or a
 * neighbour can legally hold the new unit — the centre first, where it may join the civ's own
 * garrison exactly as a trained unit does, then the neighbours. Never water, a camp, an enclave,
 * a foreign city or a tile holding another owner's units. `null` grants no unit.
 */
function findRewardSpawnPosition(state: GameState, civId: string, unitType: UnitType): HexCoord | null {
  const query = { ownerId: civId, unitType, stacking: 'same-owner' as const };
  for (const cityId of state.civilizations[civId]?.cities ?? []) {
    const city = state.cities[cityId];
    if (!city || city.owner !== civId) continue;
    const position = findLegalSpawnTile(state, query, [city.position, ...spawnNeighbours(state, city.position)]);
    if (position) return position;
  }
  return null;
}

function applyReward(
  state: GameState,
  minorCivId: string,
  majorCivId: string,
  reward: QuestReward,
): GameState {
  const minorCiv = state.minorCivs[minorCivId];
  const civ = state.civilizations[majorCivId];
  if (!minorCiv || minorCiv.isDestroyed || !civ || civ.isEliminated) return state;
  let nextState = withMinorCiv(state, minorCivId, {
    diplomacy: modifyRelationship(minorCiv.diplomacy, majorCivId, reward.relationshipBonus),
  });
  const { gold } = reward;
  if (gold) nextState = withMajorCiv(nextState, majorCivId, current => ({ ...current, gold: (Number.isFinite(current.gold) ? current.gold : 0) + gold }));
  if (reward.freeUnit) {
    const position = findRewardSpawnPosition(nextState, majorCivId, reward.freeUnit);
    if (position) {
      const idCounters = draftOf(nextState.idCounters);
      const unit = createUnitForCiv(nextState, reward.freeUnit, majorCivId, position, idCounters);
      nextState = { ...withUnit(nextState, unit), idCounters };
      nextState = withMajorCiv(nextState, majorCivId, current => ({ ...current, units: [...current.units, unit.id] }));
    }
  }
  // Last, because it replaces the civ record: a tech the science finishes is settled like a researched one (its
  // announcement rides on the quest's `completed` transition, emitted where the caller has a bus).
  if (reward.science && civ.techState.currentResearch) {
    return applyResearchGain(nextState, majorCivId, reward.science).state;
  }
  return nextState;
}

function completeQuest(
  state: GameState,
  minorCivId: string,
  majorCivId: string,
  quest: Quest,
  currentTurn: number,
): ChainTransitionResult {
  let nextState = applyReward(state, minorCivId, majorCivId, quest.reward);
  const completedQuest = { ...quest, status: 'completed' as const };
  const techsBefore = new Set(state.civilizations[majorCivId]?.techState.completed ?? []);
  const completedTechId = nextState.civilizations[majorCivId]?.techState.completed.find(id => !techsBefore.has(id));
  const transitions: ChainTransition[] = [
    { type: 'completed', majorCivId, minorCivId, quest: completedQuest, reward: quest.reward, ...(completedTechId ? { completedTechId } : {}) },
  ];
  const rewarded = requireIndex(nextState.minorCivs, minorCivId);
  nextState = withMinorCiv(nextState, minorCivId, { activeQuests: withoutEntry(rewarded.activeQuests, majorCivId) });

  if (!quest.chainId) {
    const relationship = rewarded.diplomacy.relationships[majorCivId] ?? 0;
    const chain = getChainForMinor(nextState, minorCivId);
    if (relationship >= 30 && chain && !isMinorCivAtWar(nextState, majorCivId, minorCivId)) {
      nextState = withMinorCiv(nextState, minorCivId, { chainStatusByCiv: withoutEntry(rewarded.chainStatusByCiv, majorCivId) });
      const issued = issueChainStep(nextState, minorCivId, majorCivId, chain, 0, currentTurn);
      return { state: issued.state, transitions: [...transitions, ...issued.transitions] };
    }
    nextState = withMinorCiv(nextState, minorCivId, {
      questCooldownUntilByCiv: { ...rewarded.questCooldownUntilByCiv, [majorCivId]: currentTurn + 3 },
    });
    return { state: nextState, transitions };
  }

  const chain = getQuestChain(quest.chainId);
  if (!chain) return { state: nextState, transitions };
  if (quest.stepIndex < 2) {
    const issued = issueChainStep(
      nextState,
      minorCivId,
      majorCivId,
      chain,
      (quest.stepIndex + 1) as 1 | 2,
      currentTurn,
    );
    return { state: issued.state, transitions: [...transitions, ...issued.transitions] };
  }

  const minorCiv = requireIndex(nextState.minorCivs, minorCivId);
  const { relationships } = minorCiv.diplomacy;
  nextState = withMinorCiv(nextState, minorCivId, {
    diplomacy: {
      ...minorCiv.diplomacy,
      relationships: { ...relationships, [majorCivId]: Math.max(60, relationships[majorCivId] ?? 0) },
    },
    chainStatusByCiv: {
      ...minorCiv.chainStatusByCiv,
      [majorCivId]: { chainId: chain.id, status: 'allied', statusTurn: currentTurn, earnedTurn: currentTurn },
    },
    lastNotifiedStatusByCiv: { ...minorCiv.lastNotifiedStatusByCiv, [majorCivId]: 'allied' },
  });
  transitions.push({ type: 'allied', majorCivId, minorCivId, chainId: chain.id });
  return { state: nextState, transitions };
}

export function applyQuestGameplayAction(state: GameState, action: QuestAction): ChainTransitionResult {
  if (action.turn !== state.turn) return { state, transitions: [] };
  if (state.civilizations[action.actorCivId]?.isEliminated) return { state, transitions: [] };
  let nextState = state;
  const transitions: ChainTransition[] = [];
  for (const minorCivId of Object.keys(state.minorCivs).sort()) {
    const minorCiv = nextState.minorCivs[minorCivId];
    if (!minorCiv || minorCiv.isDestroyed) continue;
    const quest = minorCiv.activeQuests[action.actorCivId];
    if (!quest || quest.status !== 'active') continue;
    const appliedState = applyQuestObjectiveAction(nextState, minorCivId, quest, action);
    if (!appliedState) continue;
    nextState = appliedState;
    const activeQuest = requireIndex(requireIndex(nextState.minorCivs, minorCivId).activeQuests, action.actorCivId);
    if (isQuestObjectiveComplete(activeQuest)) {
      const completed = completeQuest(nextState, minorCivId, action.actorCivId, activeQuest, action.turn);
      nextState = completed.state;
      transitions.push(...completed.transitions);
    } else {
      transitions.push({ type: 'progressed', majorCivId: action.actorCivId, minorCivId, quest: { ...activeQuest } });
    }
  }
  return { state: nextState, transitions };
}

export function reconcileMinorCivQuestTurn(
  state: GameState,
  minorCivId: string,
  majorCivId: string,
  currentTurn: number,
): ChainTransitionResult {
  if (!Number.isFinite(currentTurn)) return { state, transitions: [] };
  const minorCiv = state.minorCivs[minorCivId];
  const majorCiv = state.civilizations[majorCivId];
  if (!minorCiv || minorCiv.isDestroyed || !majorCiv || majorCiv.isEliminated) return { state, transitions: [] };
  const quest = minorCiv.activeQuests[majorCivId];
  if (quest?.expiresOnTurn !== null && quest?.expiresOnTurn !== undefined && (!Number.isFinite(quest.expiresOnTurn) || currentTurn > quest.expiresOnTurn)) {
    const nextState = withMinorCiv(state, minorCivId, {
      activeQuests: withoutEntry(minorCiv.activeQuests, majorCivId),
      chainStatusByCiv: withoutEntry(minorCiv.chainStatusByCiv, majorCivId),
      diplomacy: modifyRelationship(minorCiv.diplomacy, majorCivId, -5),
      questCooldownUntilByCiv: { ...minorCiv.questCooldownUntilByCiv, [majorCivId]: currentTurn + 3 },
    });
    return { state: nextState, transitions: [{ type: 'expired', majorCivId, minorCivId, quest }] };
  }

  if (quest?.chainId) {
    const remainingTurns = quest.expiresOnTurn === null ? 20 : Math.max(0, quest.expiresOnTurn - currentTurn);
    if (!isQuestTargetFeasible(state, majorCivId, minorCivId, quest, remainingTurns)) {
      const chain = getQuestChain(quest.chainId);
      if (!chain) return { state, transitions: [] };
      const variant = getQuestStepVariant(chain, quest.stepIndex, resolveCivilizationEra(requireMajorCiv(state.civilizations, majorCivId, 'reconcileMinorCivQuestTurn').techState.completed));
      for (const option of [variant.preferred, ...variant.fallbacks]) {
        const target = createQuestTarget(
          { state, minorCivId, majorCivId, currentTurn, duration: Math.max(1, remainingTurns) },
          option,
        );
        if (!target) continue;
        const retargeted: Quest = {
          ...quest,
          type: target.type,
          description: option.description,
          target,
          cityId: target.type === 'defeat_units' ? target.cityId : undefined,
          progress: 0,
        };
        const nextState = withMinorCiv(state, minorCivId, { activeQuests: { ...minorCiv.activeQuests, [majorCivId]: retargeted } });
        return { state: nextState, transitions: [{ type: 'retargeted', majorCivId, minorCivId, quest: retargeted }] };
      }
      const pendingState = withMinorCiv(state, minorCivId, {
        activeQuests: withoutEntry(minorCiv.activeQuests, majorCivId),
        chainStatusByCiv: {
          ...minorCiv.chainStatusByCiv,
          [majorCivId]: {
            chainId: chain.id,
            status: 'pending',
            statusTurn: currentTurn,
            pendingStepIndex: quest.stepIndex,
            pendingExpiresOnTurn: currentTurn + 10,
          },
        },
      });
      return {
        state: pendingState,
        transitions: [{ type: 'pending', majorCivId, minorCivId, chainId: chain.id, stepIndex: quest.stepIndex }],
      };
    }
  }

  const pending = minorCiv.chainStatusByCiv[majorCivId];
  if (pending?.status === 'pending') {
    if (currentTurn > pending.pendingExpiresOnTurn) {
      const nextState = withMinorCiv(state, minorCivId, {
        chainStatusByCiv: withoutEntry(minorCiv.chainStatusByCiv, majorCivId),
        questCooldownUntilByCiv: { ...minorCiv.questCooldownUntilByCiv, [majorCivId]: currentTurn + 3 },
      });
      return {
        state: nextState,
        transitions: [{ type: 'cancelled', majorCivId, minorCivId, chainId: pending.chainId, stepIndex: pending.pendingStepIndex }],
      };
    }
    const chain = getQuestChain(pending.chainId);
    if (chain) {
      return issueChainStep(state, minorCivId, majorCivId, chain, pending.pendingStepIndex, currentTurn, {
        statusTurn: pending.statusTurn,
        pendingExpiresOnTurn: pending.pendingExpiresOnTurn,
      });
    }
  }
  return { state, transitions: [] };
}

export function isMinorCivAllianceActive(state: GameState, majorCivId: string, minorCivId: string): boolean {
  const minorCiv = state.minorCivs[minorCivId];
  return Boolean(
    minorCiv
    && !minorCiv.isDestroyed
    && !state.civilizations[majorCivId]?.isEliminated
    && !isMinorCivAtWar(state, majorCivId, minorCivId)
    && minorCiv.chainStatusByCiv[majorCivId]?.status === 'allied',
  );
}

export function getMinorCivRelationshipStatus(
  state: GameState,
  majorCivId: string,
  minorCivId: string,
): MinorCivRelationshipStatus {
  const minorCiv = state.minorCivs[minorCivId];
  if (!minorCiv) return 'neutral';
  if (isMinorCivAtWar(state, majorCivId, minorCivId)) return 'at-war';
  if (isMinorCivAllianceActive(state, majorCivId, minorCivId)) return 'allied';
  const relationship = minorCiv.diplomacy.relationships[majorCivId] ?? 0;
  if (relationship <= -60) return 'hostile';
  if (relationship >= 30) return 'friendly';
  return 'neutral';
}
