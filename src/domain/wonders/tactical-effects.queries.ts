import type { GameState, Unit } from '@/core/types';
import {
  getLegendaryWonderDefinitions,
  type LegendaryWonderDefinition,
  type LegendaryWonderTacticalEffect,
} from '@/domain/production';
import { getFortificationTier } from '@/domain/resources';
import { getUnitRoleDefinition, UNIT_DEFINITIONS } from '@/domain/roster';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';

export function getCompletedLegendaryWonderTacticalEffects(
  state: GameState,
  civId: string,
  definitions: readonly LegendaryWonderDefinition[] = getLegendaryWonderDefinitions(),
): LegendaryWonderTacticalEffect[] {
  if (state.civilizations[civId]?.isEliminated) return [];
  const definitionsById = new Map(definitions.map(definition => [definition.id, definition]));
  return Object.entries(state.completedLegendaryWonders ?? {})
    .filter(([, completion]) => completion.ownerId === civId)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([wonderId]) => definitionsById.get(wonderId)?.reward.tacticalEffects ?? [])
    .map(effect => ({ ...effect, ...(effect.kind === 'per-era-role-training-xp' ? { roles: [...effect.roles] } : {}), ...(effect.kind === 'adjacent-citadel-defense' ? { excludedRoles: [...effect.excludedRoles] } : {}) }));
}

export function getTacticalWonderAiValue(
  state: GameState,
  civId: string,
  definitions?: readonly LegendaryWonderDefinition[],
): number {
  return getCompletedLegendaryWonderTacticalEffects(state, civId, definitions)
    .reduce((total, effect) => total + effect.aiValue, 0);
}

export function getLegendaryWonderTacticalEffectAiValue(
  effects: readonly LegendaryWonderTacticalEffect[] | undefined,
): number {
  return effects?.reduce((total, effect) => total + effect.aiValue, 0) ?? 0;
}

export function getTacticalFortOccupantHealingBonus(
  state: GameState,
  unit: Unit,
  definitions?: readonly LegendaryWonderDefinition[],
): number {
  const tile = state.map.tiles[hexKey(unit.position)];
  const definition = UNIT_DEFINITIONS[unit.type];
  if (!tile || tile.owner !== unit.owner || tile.improvement !== 'fort' || !Number.isFinite(tile.improvementTurnsLeft) || tile.improvementTurnsLeft > 0
    || !Number.isFinite(unit.health) || unit.health <= 0 || unit.transportId || unit.airBase || definition.domain === 'naval' || definition.domain === 'air' || definition.strength <= 0) {
    return 0;
  }
  return getCompletedLegendaryWonderTacticalEffects(state, unit.owner, definitions)
    .reduce((total, effect) => total + (effect.kind === 'fort-occupant-healing' ? effect.amount : 0), 0);
}

export interface TacticalCitadelDefenseResult {
  multiplier: number;
  label?: string;
}

export function getTacticalAdjacentCitadelDefense(
  state: GameState,
  defender: Unit,
  definitions?: readonly LegendaryWonderDefinition[],
): TacticalCitadelDefenseResult {
  const defenderDefinition = UNIT_DEFINITIONS[defender.type];
  const role = getUnitRoleDefinition(defender.type)?.primaryRole;
  if (!Number.isFinite(defender.health) || defender.health <= 0 || defender.transportId || defender.airBase || defenderDefinition.domain === 'naval' || defenderDefinition.domain === 'air'
    || defenderDefinition.strength <= 0 || !role) return { multiplier: 1 };
  const hasOccupiedCitadel = mapNeighbors(state.map, defender.position).some(position => {
    const tile = state.map.tiles[hexKey(position)];
    if (!tile || tile.owner !== defender.owner || tile.improvement !== 'fort' || !Number.isFinite(tile.improvementTurnsLeft) || tile.improvementTurnsLeft > 0) return false;
    if (getFortificationTier(state.civilizations[defender.owner]?.techState.completed ?? []).id !== 'citadel') return false;
    return Object.values(state.units).some(unit => unit.owner === defender.owner && Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase && hexKey(unit.position) === hexKey(position));
  });
  if (!hasOccupiedCitadel) return { multiplier: 1 };

  const effects = getCompletedLegendaryWonderTacticalEffects(state, defender.owner, definitions)
    .filter((effect): effect is Extract<LegendaryWonderTacticalEffect, { kind: 'adjacent-citadel-defense' }> =>
      effect.kind === 'adjacent-citadel-defense' && !effect.excludedRoles.includes(role));
  if (effects.length === 0) return { multiplier: 1 };
  const strongestByGroup = new Map<string, Extract<LegendaryWonderTacticalEffect, { kind: 'adjacent-citadel-defense' }>>();
  for (const effect of effects) {
    const current = strongestByGroup.get(effect.stackingGroup);
    if (!current || effect.multiplier > current.multiplier) strongestByGroup.set(effect.stackingGroup, effect);
  }
  const selected = [...strongestByGroup.values()]
    .sort((left, right) => left.stackingGroup.localeCompare(right.stackingGroup));
  const multiplier = selected.reduce((total, effect) => total * effect.multiplier, 1);
  return {
    multiplier,
    label: `Legendary Citadel +${Math.round((multiplier - 1) * 100)}%`,
  };
}

export function getTacticalSamRadius(
  state: GameState,
  civId: string,
  baseRadius: number,
  definitions?: readonly LegendaryWonderDefinition[],
): number {
  return getCompletedLegendaryWonderTacticalEffects(state, civId, definitions)
    .reduce((radius, effect) => effect.kind === 'aa-radius-extension'
      ? Math.max(radius, effect.radius)
      : radius, baseRadius);
}
