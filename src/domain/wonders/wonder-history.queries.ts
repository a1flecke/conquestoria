import type { CombatRole } from '@/core/types/unit-type';
import type { GameState } from '@/core/types';
import type { LegendaryWonderDiscoverySiteType, LegendaryWonderMilitaryFact } from './wonder.types';
import type { LegendaryWonderQuestStepDefinition } from '@/domain/production';
import { getUnitRoleDefinition, UNIT_DEFINITIONS } from '@/domain/roster';

export function countLegendaryWonderDiscoverySites(
  state: GameState,
  civId: string,
  allowedTypes: LegendaryWonderDiscoverySiteType[],
): number {
  const allowed = new Set(allowedTypes);
  return (state.legendaryWonderHistory?.discoveredSites ?? []).filter(record =>
    record.civId === civId && allowed.has(record.siteType),
  ).length;
}

/** Current fielding is deliberately a roster query: quests may require units simultaneously alive on the map. */
export function getCurrentCombatRoleFielding(
  state: GameState,
  civId: string,
): Partial<Record<CombatRole, number>> {
  if (state.civilizations[civId]?.isEliminated) return {};
  const roles: Partial<Record<CombatRole, number>> = {};
  for (const unit of Object.values(state.units)) {
    if (unit.owner !== civId || unit.transportId) continue;
    if (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0)) continue;
    if ((UNIT_DEFINITIONS[unit.type].strength) <= 0) continue;
    const role = getUnitRoleDefinition(unit.type)?.primaryRole;
    if (!role) continue;
    roles[role] = (roles[role] ?? 0) + 1;
  }
  return roles;
}

export interface LegendaryWonderMilitaryQuestProgress {
  current: number;
  target: number;
  secondaryCurrent?: number;
  secondaryTarget?: number;
}

export function getLegendaryWonderMilitaryQuestProgress(
  state: GameState,
  civId: string,
  step: Extract<LegendaryWonderQuestStepDefinition, { type: 'field-combat-roles' | 'surviving-combat-wins' | 'fort-completions' | 'fortification-repels' | 'successful-interceptions' }>,
): LegendaryWonderMilitaryQuestProgress {
  const isEliminated = Boolean(state.civilizations[civId]?.isEliminated);
  const facts = isEliminated
    ? []
    : (state.legendaryWonderHistory?.militaryFacts ?? []).filter(fact => fact.civId === civId);
  switch (step.type) {
    case 'field-combat-roles': {
      const roles = isEliminated ? {} : getCurrentCombatRoleFielding(state, civId);
      const allowed = step.allowedRoles ? new Set(step.allowedRoles) : undefined;
      const eligible = Object.entries(roles).filter(([role]) => !allowed || allowed.has(role as CombatRole));
      return {
        current: eligible.reduce((sum, [, count]) => sum + count, 0),
        target: step.targetUnitCount,
        secondaryCurrent: eligible.length,
        secondaryTarget: step.targetRoleCount,
      };
    }
    case 'surviving-combat-wins': {
      const allowed = step.allowedRoles ? new Set(step.allowedRoles) : undefined;
      const current = facts.filter((fact): fact is Extract<LegendaryWonderMilitaryFact, { kind: 'surviving-combat-win' }> =>
        fact.kind === 'surviving-combat-win' && (!allowed || allowed.has(fact.role)),
      ).length;
      return { current, target: step.targetCount };
    }
    case 'fort-completions': {
      const matching = facts.filter((fact): fact is Extract<LegendaryWonderMilitaryFact, { kind: 'fort-completed' }> => fact.kind === 'fort-completed');
      const current = step.distinctCityTerritories ? new Set(matching.map(fact => fact.cityId)).size : matching.length;
      return { current, target: step.targetCount };
    }
    case 'fortification-repels': {
      const allowed = step.tiers ? new Set(step.tiers) : undefined;
      const current = facts.filter((fact): fact is Extract<LegendaryWonderMilitaryFact, { kind: 'fortification-repel' }> =>
        fact.kind === 'fortification-repel' && (!allowed || allowed.has(fact.tier)),
      ).length;
      return { current, target: step.targetCount };
    }
    case 'successful-interceptions':
      return { current: facts.filter(fact => fact.kind === 'successful-interception').length, target: step.targetCount };
  }
}
