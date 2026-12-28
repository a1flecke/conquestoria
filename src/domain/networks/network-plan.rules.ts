import type { NetworkPlanDefinitionId, NetworkPlanSource, NetworkPlanTarget } from '@/core/autonomy-state';
import type { GameState } from '@/core/types';
import { isAtWar } from '@/domain/civs';
import { mapDistance } from '@/kernel/hex-utils';
import type { Result } from '@/kernel/result';
import { getAutonomyCapacity, getAutonomyLoad, isAutonomyActivated } from './autonomy-capacity.queries';
import { getNetworkPlanDefinition, getNetworkPlanLoad, isConstructiveSpecialistPlan } from './network-plan-definitions.catalog';

export interface NetworkPlanRequest {
  ownerCivId: string;
  sourceUnitId?: string;
  source?: NetworkPlanSource;
  definitionId: NetworkPlanDefinitionId;
  target: NetworkPlanTarget;
  linkedUnitIds?: readonly string[];
  linkedCityIds?: readonly string[];
}

export type NetworkPlanValidation =
  Result<object, | 'autonomy-not-activated'
        | 'missing-owner'
        | 'missing-source'
        | 'invalid-source'
        | 'source-already-assigned'
        | 'invalid-target'
        | 'missing-target-city'
        | 'target-not-friendly'
        | 'target-not-enemy'
        | 'target-not-at-war'
        | 'target-out-of-range'
        | 'same-type-target-already-assigned'
        | 'ordinary-load-exceeds-capacity'
        | 'network-recovering'
        | 'missing-plan'>;

export interface NetworkPlanPreview {
  validation: NetworkPlanValidation;
  load: number;
  capacity: number;
  remainingCapacity: number;
  effect: ReturnType<typeof getNetworkPlanDefinition>['effect'];
}

function hasActivePlanForSource(state: GameState, sourceUnitId: string): boolean {
  return Object.values(state.autonomyByCiv ?? {}).some(autonomy =>
    Object.values(autonomy.plans).some(plan =>
      (plan.source?.kind === 'unit' ? plan.source.unitId === sourceUnitId : plan.sourceUnitId === sourceUnitId)
      && plan.status !== 'canceled' && plan.status !== 'completed'),
  );
}

export function isOpenIntelligenceCommonsFreeLoadAssignment(state: GameState, request: NetworkPlanRequest): boolean {
  if (state.completedLegendaryWonders?.['open-intelligence-commons']?.ownerId !== request.ownerCivId) return false;
  if (!isConstructiveSpecialistPlan(request.definitionId)) return false;
  return !Object.values(state.autonomyByCiv?.[request.ownerCivId]?.plans ?? {})
    .some(plan => plan.status !== 'canceled' && plan.status !== 'completed'
      && plan.effectState?.openIntelligenceCommonsFreeLoad);
}

function getAssignmentLoad(state: GameState, request: NetworkPlanRequest): number {
  if (isOpenIntelligenceCommonsFreeLoadAssignment(state, request)) return 0;
  return getNetworkPlanLoad(
    request.definitionId,
    request.linkedUnitIds,
    state.civilizations[request.ownerCivId]?.techState.completed ?? [],
  );
}

function hasCapacityForAssignment(state: GameState, request: NetworkPlanRequest): boolean {
  const load = getAutonomyLoad(state, request.ownerCivId).unrestricted;
  const capacity = getAutonomyCapacity(state, request.ownerCivId).unrestricted;
  const definition = getNetworkPlanDefinition(request.definitionId);
  const safeguardedHostileLoad = state.autonomyByCiv?.[request.ownerCivId]?.posture === 'safeguarded'
    && definition.targetKind === 'at-war-enemy-city' ? 1 : 0;
  return load + getAssignmentLoad(state, request) + safeguardedHostileLoad <= capacity;
}

function hasActivePlanForCitySource(state: GameState, cityId: string): boolean {
  return Object.values(state.autonomyByCiv ?? {}).some(autonomy =>
    Object.values(autonomy.plans).some(plan =>
      plan.source?.kind === 'city' && plan.source.cityId === cityId
      && plan.status !== 'canceled' && plan.status !== 'completed'),
  );
}

function hasSameTypeCityPlan(state: GameState, definitionId: NetworkPlanDefinitionId, cityId: string): boolean {
  return Object.values(state.autonomyByCiv ?? {}).some(autonomy =>
    Object.values(autonomy.plans).some(plan =>
      plan.definitionId === definitionId
      && plan.target.kind === 'city'
      && plan.target.cityId === cityId
      && plan.status !== 'canceled'
      && plan.status !== 'completed'),
  );
}

export function validateNetworkPlanAssignment(
  state: GameState,
  request: NetworkPlanRequest,
  options: { allowDuringRecovery?: boolean } = {},
): NetworkPlanValidation {
  const owner = state.civilizations[request.ownerCivId];
  if (!owner || owner.isEliminated) return { ok: false, reason: 'missing-owner' };
  if (!isAutonomyActivated(state, request.ownerCivId)) return { ok: false, reason: 'autonomy-not-activated' };
  const autonomy = state.autonomyByCiv?.[request.ownerCivId];
  if (!options.allowDuringRecovery && autonomy?.surgeRecoveryUntilTurn !== null
    && autonomy?.surgeRecoveryUntilTurn !== undefined && autonomy.surgeRecoveryUntilTurn > state.turn) {
    return { ok: false, reason: 'network-recovering' };
  }

  const definition = getNetworkPlanDefinition(request.definitionId);
  if (definition.sourceKind === 'city') {
    const cityId = request.source?.kind === 'city' ? request.source.cityId : '';
    const sourceCity = state.cities[cityId];
    if (!sourceCity || sourceCity.owner !== request.ownerCivId) return { ok: false, reason: 'missing-source' };
    if (!definition.sourceBuildings?.some(building => sourceCity.buildings.includes(building))) {
      return { ok: false, reason: 'invalid-source' };
    }
    if (hasActivePlanForCitySource(state, cityId)) return { ok: false, reason: 'source-already-assigned' };
    if (request.target.kind !== 'city') return { ok: false, reason: 'invalid-target' };
    const targetCity = state.cities[request.target.cityId];
    if (!targetCity) return { ok: false, reason: 'missing-target-city' };
    if (targetCity.owner !== request.ownerCivId) return { ok: false, reason: 'target-not-friendly' };
    if (request.definitionId === 'research-mesh') {
      const linkedCityIds = request.linkedCityIds ?? [];
      if (linkedCityIds.length > 1 || new Set(linkedCityIds).size !== linkedCityIds.length
        || linkedCityIds.includes(targetCity.id)
        || linkedCityIds.some(linkedCityId => state.cities[linkedCityId]?.owner !== request.ownerCivId)) {
        return { ok: false, reason: 'invalid-target' };
      }
    }
    if (request.definitionId === 'survey-grid') {
      const linkedUnitIds = request.linkedUnitIds ?? [];
      if (linkedUnitIds.length < 1 || linkedUnitIds.length > 2 || new Set(linkedUnitIds).size !== linkedUnitIds.length
        || linkedUnitIds.some(unitId => {
          const linked = state.units[unitId];
          return !linked || linked.owner !== request.ownerCivId || !Number.isFinite(linked.health) || linked.health <= 0 || Boolean(linked.transportId) || Boolean(linked.airBase);
        })) {
        return { ok: false, reason: 'invalid-target' };
      }
    }
    return hasCapacityForAssignment(state, request) ? { ok: true } : { ok: false, reason: 'ordinary-load-exceeds-capacity' };
  }

  const sourceUnitId = request.source?.kind === 'unit' ? request.source.unitId : request.sourceUnitId;
  const source = sourceUnitId ? state.units[sourceUnitId] : undefined;
  if (!source) return { ok: false, reason: 'missing-source' };
  // MR5 adds Drone Controller as the sole source for the previously dormant
  // formation definitions. Cyber Units retain Harden/Exploit; neither source
  // can borrow the other's actions through a UI-only exception.
  const requiredSourceType = definition.targetKind === 'formation' ? 'drone_controller' : 'cyber_unit';
  if (source.owner !== request.ownerCivId || source.type !== requiredSourceType || !Number.isFinite(source.health) || source.health <= 0 || source.transportId || source.airBase) {
    return { ok: false, reason: 'invalid-source' };
  }
  if (hasActivePlanForSource(state, source.id)) return { ok: false, reason: 'source-already-assigned' };
  if (definition.targetKind === 'formation') {
    if (request.target.kind !== 'formation' || request.target.unitIds.length < 1 || request.target.unitIds.length > 3) {
      return { ok: false, reason: 'invalid-target' };
    }
    const distinctUnitIds = new Set(request.target.unitIds);
    if (distinctUnitIds.size !== request.target.unitIds.length || request.target.unitIds.some(unitId => {
      const unit = state.units[unitId];
      return !unit || unit.owner !== request.ownerCivId || !Number.isFinite(unit.health) || unit.health <= 0 || Boolean(unit.transportId) || Boolean(unit.airBase)
        || mapDistance(state.map, source.position, unit.position) > definition.range;
    })) return { ok: false, reason: 'invalid-target' };
    return hasCapacityForAssignment(state, request) ? { ok: true } : { ok: false, reason: 'ordinary-load-exceeds-capacity' };
  }
  if (request.target.kind !== 'city') return { ok: false, reason: 'invalid-target' };

  const city = state.cities[request.target.cityId];
  if (!city) return { ok: false, reason: 'missing-target-city' };
  if (mapDistance(state.map, source.position, city.position) > definition.range) {
    return { ok: false, reason: 'target-out-of-range' };
  }
  if (definition.targetKind === 'friendly-city' && city.owner !== request.ownerCivId) {
    return { ok: false, reason: 'target-not-friendly' };
  }
  if (definition.targetKind === 'at-war-enemy-city') {
    const targetCiv = state.civilizations[city.owner];
    if (!targetCiv || targetCiv.isEliminated || city.owner === request.ownerCivId) return { ok: false, reason: 'target-not-enemy' };
    if (!isAtWar(owner.diplomacy, city.owner) || !isAtWar(targetCiv.diplomacy, request.ownerCivId)) {
      return { ok: false, reason: 'target-not-at-war' };
    }
  }
  if (hasSameTypeCityPlan(state, request.definitionId, city.id)) {
    return { ok: false, reason: 'same-type-target-already-assigned' };
  }
  return hasCapacityForAssignment(state, request) ? { ok: true } : { ok: false, reason: 'ordinary-load-exceeds-capacity' };
}

/** Single public read model used by the UI and AI; it never mutates state. */
export function previewNetworkPlan(state: GameState, request: NetworkPlanRequest): NetworkPlanPreview {
  const definition = getNetworkPlanDefinition(request.definitionId);
  const capacity = getAutonomyCapacity(state, request.ownerCivId).unrestricted;
  const currentLoad = getAutonomyLoad(state, request.ownerCivId).unrestricted;
  return {
    validation: validateNetworkPlanAssignment(state, request),
    load: getAssignmentLoad(state, request),
    capacity,
    remainingCapacity: capacity - currentLoad,
    effect: definition.effect,
  };
}
