import type { NetworkPlan } from '@/core/autonomy-state';
import type { GameState, LegendaryWonderNetworkPlanResolutionRecord } from '@/core/types';
import { requireIndex } from '@/kernel/record-entry';
import { getNetworkPlanDefinition, isConstructiveSpecialistPlan } from './network-plan-definitions.catalog';
import { cancelInvalidNetworkPlans } from './network-plan.commands';

export type NetworkEffectEvent =
  | { kind: 'exploit-delayed'; planId: string; cityId: string; goldTransferred: 0 }
  | { kind: 'exploit-resolved'; planId: string; cityId: string; goldTransferred: number };

export interface NetworkEffectResolution {
  state: GameState;
  creditsByOwner: Record<string, number>;
  events: NetworkEffectEvent[];
}

export interface NetworkTurnStartResult {
  state: GameState;
  warnings: Array<{ planId: string; victimCivId: string }>;
}

export interface NetworkTurnEndResult {
  state: GameState;
  creditsByOwner: Record<string, number>;
  events: NetworkEffectEvent[];
}

export type NetworkPlanResolutionRecord = LegendaryWonderNetworkPlanResolutionRecord;

export interface NetworkPlanOwnerTurnResolutionResult {
  state: GameState;
  resolutions: NetworkPlanResolutionRecord[];
}

function findPlan(state: GameState, planId: string): { ownerCivId: string; plan: NetworkPlan } | null {
  for (const [ownerCivId, autonomy] of Object.entries(state.autonomyByCiv ?? {})) {
    const plan = autonomy.plans[planId];
    if (plan) return { ownerCivId, plan };
  }
  return null;
}

function updatePlan(state: GameState, ownerCivId: string, plan: NetworkPlan): GameState {
  const autonomy = requireIndex(state.autonomyByCiv!, ownerCivId);
  return {
    ...state,
    autonomyByCiv: {
      ...state.autonomyByCiv,
      [ownerCivId]: {
        ...autonomy,
        plans: { ...autonomy.plans, [plan.id]: plan },
      },
    },
  };
}

function findHardenPlanForCity(
  state: GameState,
  cityId: string,
  cityOwner: string,
): { ownerCivId: string; plan: NetworkPlan } | null {
  if (state.civilizations[cityOwner]?.isEliminated) return null;
  const autonomy = state.autonomyByCiv?.[cityOwner];
  if (!autonomy) return null;
  const matches = Object.values(autonomy.plans)
    .filter(plan => {
      const charges = plan.effectState?.hardenCharges ?? 0;
      return plan.definitionId === 'harden'
        && plan.status === 'active'
        && plan.target.kind === 'city'
        && plan.target.cityId === cityId
        && Number.isFinite(charges)
        && charges > 0;
    })
    .map(plan => ({ ownerCivId: cityOwner, plan }))
    .sort((left, right) => left.plan.id.localeCompare(right.plan.id));
  return matches[0] ?? null;
}

export function resolveNetworkPlanAtTargetEnd(
  state: GameState,
  planId: string,
  context: { baseCityGold: number },
): NetworkEffectResolution {
  const found = findPlan(state, planId);
  if (!found || found.plan.definitionId !== 'exploit' || found.plan.target.kind !== 'city') {
    return { state, creditsByOwner: {}, events: [] };
  }
  if (state.civilizations[found.ownerCivId]?.isEliminated) {
    return { state, creditsByOwner: {}, events: [] };
  }
  const city = state.cities[found.plan.target.cityId];
  if (!city || city.owner === found.ownerCivId || state.civilizations[city.owner]?.isEliminated) {
    return { state, creditsByOwner: {}, events: [] };
  }
  const definition = getNetworkPlanDefinition('exploit');
  if (definition.effect.kind !== 'city-gold-transfer') return { state, creditsByOwner: {}, events: [] };

  const baseCityGold = Number.isFinite(context.baseCityGold) ? Math.max(0, context.baseCityGold) : 0;
  const raw = Math.floor(baseCityGold * definition.effect.normalPercent / 100);
  const hasCdc = city.buildings.includes('cyber_defense_center');
  if (raw > 0 && hasCdc && !found.plan.effectState?.cdcDelayApplied) {
    const delayedPlan: NetworkPlan = {
      ...found.plan,
      effectState: { ...found.plan.effectState, cdcDelayApplied: true },
    };
    return {
      state: updatePlan(state, found.ownerCivId, delayedPlan),
      creditsByOwner: {},
      events: [{ kind: 'exploit-delayed', planId, cityId: city.id, goldTransferred: 0 }],
    };
  }

  let nextState = state;
  let mitigated = hasCdc ? Math.floor(raw / 2) : raw;
  const harden = raw > 0 ? findHardenPlanForCity(nextState, city.id, city.owner) : null;
  if (harden) {
    mitigated = Math.floor(mitigated / 2);
    nextState = updatePlan(nextState, harden.ownerCivId, {
      ...harden.plan,
      effectState: {
        ...harden.plan.effectState,
        hardenCharges: (harden.plan.effectState?.hardenCharges ?? 1) - 1,
      },
    });
  }
  const goldTransferred = raw > 0 ? Math.max(1, mitigated) : 0;
  return {
    state: nextState,
    creditsByOwner: goldTransferred > 0 ? { [found.plan.ownerCivId]: goldTransferred } : {},
    events: [{ kind: 'exploit-resolved', planId, cityId: city.id, goldTransferred }],
  };
}

/**
 * Resolves the owner-turn fact for passive specialist plans before city yields
 * consume their effects. These records are the canonical progression input for
 * legendary-wonder quests; callers must not infer them from later state scans.
 */
export function resolveStableNetworkPlansForOwnerTurn(
  state: GameState,
  civId: string,
): NetworkPlanOwnerTurnResolutionResult {
  const nextState = cancelInvalidNetworkPlans(state).state;
  const autonomy = nextState.autonomyByCiv?.[civId];
  if (!autonomy || (autonomy.surgeRecoveryUntilTurn ?? 0) > nextState.turn) {
    return { state: nextState, resolutions: [] };
  }

  const resolutions = Object.values(autonomy.plans)
    .filter(plan => plan.status === 'active'
      && (isConstructiveSpecialistPlan(plan.definitionId) || plan.definitionId === 'survey-grid')
      && plan.surgeResolutionTurn !== nextState.turn)
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(plan => ({
      civId,
      planId: plan.id,
      definitionId: plan.definitionId,
      cityId: plan.source?.kind === 'city' ? plan.source.cityId : undefined,
      stable: true,
      turn: nextState.turn,
    }));
  return { state: nextState, resolutions };
}

export function beginNetworkPlansForVictimTurn(
  state: GameState,
  victimCivId: string,
): NetworkTurnStartResult {
  let nextState = cancelInvalidNetworkPlans(state).state;
  const warnings: NetworkTurnStartResult['warnings'] = [];
  const candidates = Object.entries(nextState.autonomyByCiv ?? {})
    .flatMap(([ownerCivId, autonomy]) => Object.values(autonomy.plans)
      .map(plan => ({ ownerCivId, plan })))
    .filter(({ plan }) => plan.definitionId === 'exploit'
      && plan.status === 'preparing'
      && plan.warnedTurn === null
      && plan.nextResolutionTurn <= nextState.turn
      && plan.target.kind === 'city'
      && nextState.cities[plan.target.cityId]?.owner === victimCivId)
    .sort((left, right) => left.plan.id.localeCompare(right.plan.id));

  for (const { ownerCivId, plan } of candidates) {
    const autonomy = requireIndex(nextState.autonomyByCiv!, ownerCivId);
    const warnedPlan: NetworkPlan = { ...plan, status: 'active', warnedTurn: nextState.turn };
    nextState = {
      ...nextState,
      autonomyByCiv: {
        ...nextState.autonomyByCiv,
        [ownerCivId]: {
          ...autonomy,
          plans: { ...autonomy.plans, [plan.id]: warnedPlan },
        },
      },
    };
    warnings.push({ planId: plan.id, victimCivId });
  }
  return { state: nextState, warnings };
}

export function resolveNetworkPlansForVictimTurnEnd(
  state: GameState,
  victimCivId: string,
  baseGoldByCityId: Record<string, number>,
): NetworkTurnEndResult {
  let nextState = cancelInvalidNetworkPlans(state).state;
  const creditsByOwner: Record<string, number> = {};
  const events: NetworkEffectEvent[] = [];
  const planIds = Object.values(nextState.autonomyByCiv ?? {})
    .flatMap(autonomy => Object.values(autonomy.plans))
    .filter(plan => plan.definitionId === 'exploit'
      && plan.status === 'active'
      && plan.warnedTurn === nextState.turn
      && plan.target.kind === 'city'
      && nextState.cities[plan.target.cityId]?.owner === victimCivId)
    .map(plan => plan.id)
    .sort();

  for (const planId of planIds) {
    const plan = Object.values(nextState.autonomyByCiv ?? {})
      .map(autonomy => autonomy.plans[planId])
      .find(Boolean);
    if (!plan || plan.target.kind !== 'city') continue;
    const resolution = resolveNetworkPlanAtTargetEnd(nextState, planId, {
      baseCityGold: baseGoldByCityId[plan.target.cityId] ?? 0,
    });
    const ownerAutonomy = resolution.state.autonomyByCiv?.[plan.ownerCivId];
    const resolvedPlan = ownerAutonomy?.plans[planId];
    nextState = resolvedPlan ? {
      ...resolution.state,
      autonomyByCiv: {
        ...resolution.state.autonomyByCiv,
        [plan.ownerCivId]: {
          ...ownerAutonomy,
          plans: {
            ...ownerAutonomy!.plans,
            [planId]: {
              ...resolvedPlan,
              status: 'preparing',
              warnedTurn: null,
              nextResolutionTurn: nextState.turn + 1,
            },
          },
        },
      },
    } : resolution.state;
    for (const [ownerCivId, credits] of Object.entries(resolution.creditsByOwner)) {
      creditsByOwner[ownerCivId] = (creditsByOwner[ownerCivId] ?? 0) + credits;
    }
    events.push(...resolution.events);
  }
  return { state: nextState, creditsByOwner, events };
}
