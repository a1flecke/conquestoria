import { createEmptyAutonomyCivState, type NetworkPlan, type NetworkPlanTarget } from '@/core/autonomy-state';
import type { GameState } from '@/core/types';
import { requireIndex } from '@/kernel/record-entry';
import { getNetworkPlanDefinition } from './network-plan-definitions.catalog';
import {
  isOpenIntelligenceCommonsFreeLoadAssignment,
  type NetworkPlanRequest,
  type NetworkPlanValidation,
  validateNetworkPlanAssignment,
} from './network-plan.rules';

export interface NetworkPlanMutationResult {
  state: GameState;
  validation: NetworkPlanValidation;
  plan: NetworkPlan | null;
}

export interface NetworkPlanCleanupResult {
  state: GameState;
  cancelled: Array<{ planId: string; reason: Exclude<NetworkPlanValidation, { ok: true }>['reason'] }>;
}

function requestSourceForPlan(plan: NetworkPlan): Pick<NetworkPlanRequest, 'source' | 'sourceUnitId'> {
  if (plan.source) return { source: plan.source };
  return plan.sourceUnitId ? { sourceUnitId: plan.sourceUnitId } : {};
}

function requestForPlan(plan: NetworkPlan, ownerCivId: string, target: NetworkPlanTarget): NetworkPlanRequest {
  return {
    ownerCivId,
    ...requestSourceForPlan(plan),
    definitionId: plan.definitionId,
    target,
    linkedUnitIds: plan.linkedUnitIds,
    linkedCityIds: plan.linkedCityIds,
  };
}

export function assignNetworkPlan(
  state: GameState,
  request: NetworkPlanRequest,
): NetworkPlanMutationResult {
  const validation = validateNetworkPlanAssignment(state, request);
  if (!validation.ok) return { state, validation, plan: null };

  const definition = getNetworkPlanDefinition(request.definitionId);
  const currentAutonomy = state.autonomyByCiv?.[request.ownerCivId] ?? createEmptyAutonomyCivState();
  const nextId = state.idCounters.nextNetworkPlanId ?? 1;
  const commonsFreeLoad = isOpenIntelligenceCommonsFreeLoadAssignment(state, request);
  const plan: NetworkPlan = {
    id: `network-plan-${nextId}`,
    ownerCivId: request.ownerCivId,
    definitionId: request.definitionId,
    sourceUnitId: request.source?.kind === 'unit' ? request.source.unitId : request.sourceUnitId,
    source: structuredClone(request.source ?? { kind: 'unit', unitId: request.sourceUnitId! }),
    target: structuredClone(request.target),
    linkedUnitIds: [...(request.linkedUnitIds ?? [])],
    linkedCityIds: [...(request.linkedCityIds ?? [])],
    status: definition.targetKind === 'at-war-enemy-city' ? 'preparing' : 'active',
    createdTurn: state.turn,
    // A victim's next player turn can occur later in this hot-seat round, before the
    // global round counter advances.  The warning gate, not a round offset, owns timing.
    nextResolutionTurn: definition.targetKind === 'at-war-enemy-city' && currentAutonomy.posture === 'safeguarded'
      ? state.turn + 1 : state.turn,
    warnedTurn: null,
    surgeResolutionTurn: null,
    ...((request.definitionId === 'harden' || commonsFreeLoad) ? {
      effectState: {
        ...(request.definitionId === 'harden' ? { hardenCharges: 1 } : {}),
        ...(commonsFreeLoad ? { openIntelligenceCommonsFreeLoad: true } : {}),
      },
    } : {}),
  };
  return {
    state: {
      ...state,
      autonomyByCiv: {
        ...state.autonomyByCiv,
        [request.ownerCivId]: {
          ...currentAutonomy,
          plans: { ...currentAutonomy.plans, [plan.id]: plan },
        },
      },
      idCounters: { ...state.idCounters, nextNetworkPlanId: nextId + 1 },
    },
    validation,
    plan,
  };
}

function stateWithoutPlan(state: GameState, ownerCivId: string, planId: string): GameState {
  const autonomy = state.autonomyByCiv?.[ownerCivId] ?? createEmptyAutonomyCivState();
  const { [planId]: _removed, ...plans } = autonomy.plans;
  return {
    ...state,
    autonomyByCiv: {
      ...state.autonomyByCiv,
      [ownerCivId]: { ...autonomy, plans },
    },
  };
}

export function retargetNetworkPlan(
  state: GameState,
  ownerCivId: string,
  planId: string,
  target: NetworkPlanTarget,
): NetworkPlanMutationResult {
  const existing = state.autonomyByCiv?.[ownerCivId]?.plans[planId];
  if (!existing) {
    return { state, validation: { ok: false, reason: 'missing-plan' }, plan: null };
  }
  const withoutOldPlan = stateWithoutPlan(state, ownerCivId, planId);
  const request = requestForPlan(existing, ownerCivId, target);
  const validation = validateNetworkPlanAssignment(withoutOldPlan, request, { allowDuringRecovery: true });
  if (!validation.ok) return { state, validation, plan: null };

  const definition = getNetworkPlanDefinition(existing.definitionId);
  const currentAutonomy = withoutOldPlan.autonomyByCiv?.[ownerCivId];
  const plan: NetworkPlan = {
    ...existing,
    target: structuredClone(target),
    status: definition.targetKind === 'at-war-enemy-city' ? 'preparing' : 'active',
    nextResolutionTurn: definition.targetKind === 'at-war-enemy-city' && currentAutonomy?.posture === 'safeguarded'
      ? state.turn + 1 : state.turn,
    warnedTurn: null,
  };
  return {
    state: {
      ...withoutOldPlan,
      autonomyByCiv: {
        ...withoutOldPlan.autonomyByCiv,
        [ownerCivId]: {
          ...requireIndex(withoutOldPlan.autonomyByCiv!, ownerCivId),
          plans: { ...requireIndex(withoutOldPlan.autonomyByCiv!, ownerCivId).plans, [plan.id]: plan },
        },
      },
    },
    validation,
    plan,
  };
}

export function holdNetworkPlan(
  state: GameState,
  ownerCivId: string,
  sourceUnitId: string,
): NetworkPlanMutationResult {
  const plan = Object.values(state.autonomyByCiv?.[ownerCivId]?.plans ?? {})
    .find(candidate => (candidate.source?.kind === 'unit' ? candidate.source.unitId : candidate.sourceUnitId) === sourceUnitId);
  if (!plan) return { state, validation: { ok: true }, plan: null };
  return { state: stateWithoutPlan(state, ownerCivId, plan.id), validation: { ok: true }, plan: null };
}

export function cancelNetworkPlan(state: GameState, ownerCivId: string, planId: string): NetworkPlanMutationResult {
  const plan = state.autonomyByCiv?.[ownerCivId]?.plans[planId];
  if (!plan) return { state, validation: { ok: false, reason: 'missing-plan' }, plan: null };
  return { state: stateWithoutPlan(state, ownerCivId, planId), validation: { ok: true }, plan: null };
}

export function cancelInvalidNetworkPlans(state: GameState): NetworkPlanCleanupResult {
  let nextState = state;
  const cancelled: NetworkPlanCleanupResult['cancelled'] = [];
  const candidates = Object.entries(state.autonomyByCiv ?? {})
    .flatMap(([ownerCivId, autonomy]) => Object.values(autonomy.plans)
      .map(plan => ({ ownerCivId, plan })))
    .sort((left, right) => left.plan.id.localeCompare(right.plan.id));
  for (const { ownerCivId, plan } of candidates) {
    const withoutPlan = stateWithoutPlan(nextState, ownerCivId, plan.id);
    // Cleanup preserves ordinary valid plans through a temporary Surge overload.
    const maintenanceState = { ...withoutPlan, turn: withoutPlan.turn + 1 };
    const validation = validateNetworkPlanAssignment(maintenanceState, requestForPlan(plan, ownerCivId, plan.target), { allowDuringRecovery: true });
    if (validation.ok) continue;
    nextState = withoutPlan;
    cancelled.push({ planId: plan.id, reason: validation.reason });
  }
  return { state: nextState, cancelled };
}
