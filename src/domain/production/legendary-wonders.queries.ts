import type { LegendaryWonderDefinition } from './legendary-wonders.types';
import { LEGENDARY_WONDER_DEFINITIONS, LEGENDARY_WONDER_DEFINITIONS_BY_ID } from './legendary-wonders.catalog';

export interface LateEraWonderTechRequirement {
  wonderId: string;
  requiredTechs: string[];
}

const LATE_ERA_WONDER_IDS = ['storm-signal-spire', 'manhattan-project', 'internet'] as const;

export function cloneLegendaryWonderDefinition(definition: LegendaryWonderDefinition): LegendaryWonderDefinition {
  return {
    ...definition,
    requiredTechs: [...definition.requiredTechs],
    requiredResources: [...definition.requiredResources],
    questSteps: definition.questSteps.map(step => ({ ...step })),
    reward: {
      ...definition.reward,
      civYieldBonus: definition.reward.civYieldBonus ? { ...definition.reward.civYieldBonus } : undefined,
      cityYieldBonus: definition.reward.cityYieldBonus ? { ...definition.reward.cityYieldBonus } : undefined,
      tacticalEffects: definition.reward.tacticalEffects?.map(effect => ({
        ...effect,
        ...(effect.kind === 'per-era-role-training-xp' ? { roles: [...effect.roles] } : {}),
        ...(effect.kind === 'adjacent-citadel-defense' ? { excludedRoles: [...effect.excludedRoles] } : {}),
      })),
    },
  };
}

export function getLegendaryWonderDefinitions(): LegendaryWonderDefinition[] {
  return LEGENDARY_WONDER_DEFINITIONS.map(cloneLegendaryWonderDefinition);
}

export function getLegendaryWonderDefinition(wonderId: string): LegendaryWonderDefinition | undefined {
  const definition = LEGENDARY_WONDER_DEFINITIONS_BY_ID[wonderId];
  return definition ? cloneLegendaryWonderDefinition(definition) : undefined;
}

/**
 * #1934: the catalog's own definition, not a copy, for hot read-only paths (quest-step evaluation runs once per step
 * of every seeded project every AI turn; copying the definition there cost more than the evaluation). The caller
 * must never write to it and never keep any part of it in game state; use `getLegendaryWonderDefinition` for that.
 */
export function readLegendaryWonderDefinition(wonderId: string): Readonly<LegendaryWonderDefinition> | undefined {
  return LEGENDARY_WONDER_DEFINITIONS_BY_ID[wonderId];
}

/** #1934: the catalog's own roster, in roster order, under the same read-only terms as `readLegendaryWonderDefinition`. */
export function readLegendaryWonderDefinitions(): readonly Readonly<LegendaryWonderDefinition>[] {
  return LEGENDARY_WONDER_DEFINITIONS;
}

export function getLateEraWonderTechRequirements(): LateEraWonderTechRequirement[] {
  return LATE_ERA_WONDER_IDS.map(wonderId => {
    const definition = getLegendaryWonderDefinition(wonderId);
    if (!definition) {
      throw new Error(`Missing late-era wonder definition for ${wonderId}`);
    }

    return {
      wonderId,
      requiredTechs: [...definition.requiredTechs],
    };
  });
}
