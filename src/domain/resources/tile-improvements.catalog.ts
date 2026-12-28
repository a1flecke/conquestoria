import type { BuildableImprovementType, ImprovementType, ResourceYield } from '@/core/types/resources';
import type { TerrainType } from '@/domain/world';
import { RESOURCE_DEFINITIONS } from './resource-definitions.catalog';

// Improvements that only make sense on tiles with a specific resource.
// Derived from RESOURCE_DEFINITIONS at module load — avoids re-scanning on every call.
export const RESOURCE_GATED_IMPROVEMENTS = new Map<BuildableImprovementType, Set<string>>();
for (const rd of RESOURCE_DEFINITIONS) {
  const set = RESOURCE_GATED_IMPROVEMENTS.get(rd.requiredImprovement) ?? new Set<string>();
  set.add(rd.id);
  RESOURCE_GATED_IMPROVEMENTS.set(rd.requiredImprovement, set);
}

export interface ImprovementDefinition {
  type: BuildableImprovementType;
  name: string;
  buildTurns: number;
  validTerrains: TerrainType[];
  requiresRiver: boolean;
  requiredTech: string | null;
  yieldBonus: ResourceYield;
  preservesTerrain: boolean;
  resourceMode: 'generic' | 'resource-only' | 'generic-or-resource';
}

export const IMPROVEMENT_DEFINITIONS: Record<BuildableImprovementType, ImprovementDefinition> = {
  farm: {
    type: 'farm',
    name: 'Farm',
    buildTurns: 4,
    validTerrains: ['grassland', 'plains', 'desert', 'forest', 'jungle'],
    requiresRiver: false,
    requiredTech: null,
    yieldBonus: { food: 2, production: 0, gold: 0, science: 0 },
    preservesTerrain: false,
    resourceMode: 'generic',
  },
  mine: {
    type: 'mine',
    name: 'Mine',
    buildTurns: 5,
    validTerrains: ['hills', 'plains', 'volcanic'],
    requiresRiver: false,
    requiredTech: null,
    yieldBonus: { food: 0, production: 2, gold: 1, science: 0 },
    preservesTerrain: true,
    resourceMode: 'generic-or-resource',
  },
  lumber_camp: {
    type: 'lumber_camp',
    name: 'Lumber Camp',
    buildTurns: 5,
    validTerrains: ['forest', 'jungle'],
    requiresRiver: false,
    requiredTech: null,
    yieldBonus: { food: 0, production: 2, gold: 0, science: 0 },
    preservesTerrain: true,
    resourceMode: 'generic',
  },
  watermill: {
    type: 'watermill',
    name: 'Watermill',
    buildTurns: 5,
    validTerrains: ['grassland', 'plains', 'forest', 'jungle', 'swamp'],
    requiresRiver: true,
    requiredTech: null,
    yieldBonus: { food: 1, production: 1, gold: 0, science: 0 },
    preservesTerrain: true,
    resourceMode: 'generic',
  },
  plantation: {
    type: 'plantation',
    name: 'Plantation',
    buildTurns: 4,
    validTerrains: ['grassland', 'plains', 'jungle', 'desert'],
    requiresRiver: false,
    requiredTech: null,
    yieldBonus: { food: 1, production: 0, gold: 1, science: 0 },
    preservesTerrain: true,
    resourceMode: 'resource-only',
  },
  pasture: {
    type: 'pasture',
    name: 'Pasture',
    buildTurns: 3,
    validTerrains: ['grassland', 'plains', 'hills'],
    requiresRiver: false,
    requiredTech: null,
    yieldBonus: { food: 1, production: 0, gold: 0, science: 0 },
    preservesTerrain: true,
    resourceMode: 'resource-only',
  },
  camp: {
    type: 'camp',
    name: 'Camp',
    buildTurns: 3,
    validTerrains: ['forest', 'tundra'],
    requiresRiver: false,
    requiredTech: null,
    yieldBonus: { food: 1, production: 0, gold: 0, science: 0 },
    preservesTerrain: true,
    resourceMode: 'resource-only',
  },
  quarry: {
    type: 'quarry',
    name: 'Quarry',
    buildTurns: 5,
    validTerrains: ['mountain', 'hills'],
    requiresRiver: false,
    requiredTech: null,
    yieldBonus: { food: 0, production: 1, gold: 0, science: 0 },
    preservesTerrain: true,
    resourceMode: 'generic-or-resource',
  },
  oil_well: {
    type: 'oil_well',
    name: 'Oil Well',
    buildTurns: 5,
    validTerrains: ['plains', 'desert'],
    requiresRiver: false,
    requiredTech: 'petroleum-industry',
    yieldBonus: { food: 0, production: 0, gold: 0, science: 0 },
    preservesTerrain: true,
    resourceMode: 'resource-only',
  },
  fort: {
    type: 'fort', name: 'Fort', buildTurns: 5,
    validTerrains: ['grassland', 'plains', 'desert', 'forest', 'jungle', 'hills', 'tundra', 'snow', 'swamp', 'volcanic'],
    requiresRiver: false, requiredTech: 'fortresses',
    yieldBonus: { food: 0, production: 0, gold: 0, science: 0 },
    preservesTerrain: true, resourceMode: 'generic',
  },
};

/** Turns an Expedition's resource outpost takes to stand (`establishOutpost`); also its ceiling on load (#1934). */
export const RESOURCE_OUTPOST_BUILD_TURNS = 2;

export const IMPROVEMENT_BUILD_TURNS: Record<ImprovementType, number> = {
  farm: IMPROVEMENT_DEFINITIONS.farm.buildTurns,
  mine: IMPROVEMENT_DEFINITIONS.mine.buildTurns,
  lumber_camp: IMPROVEMENT_DEFINITIONS.lumber_camp.buildTurns,
  watermill: IMPROVEMENT_DEFINITIONS.watermill.buildTurns,
  plantation: IMPROVEMENT_DEFINITIONS.plantation.buildTurns,
  pasture: IMPROVEMENT_DEFINITIONS.pasture.buildTurns,
  camp: IMPROVEMENT_DEFINITIONS.camp.buildTurns,
  quarry: IMPROVEMENT_DEFINITIONS.quarry.buildTurns,
  oil_well: IMPROVEMENT_DEFINITIONS.oil_well.buildTurns,
  fort: IMPROVEMENT_DEFINITIONS.fort.buildTurns,
  resource_outpost: RESOURCE_OUTPOST_BUILD_TURNS,  // built by an Expedition, never by a Worker
  none: 0,
};

const NO_YIELD: ResourceYield = { food: 0, production: 0, gold: 0, science: 0 };

export function getImprovementYieldBonus(type: ImprovementType): ResourceYield {
  if (type === 'none' || type === 'resource_outpost') return { ...NO_YIELD };
  return { ...IMPROVEMENT_DEFINITIONS[type].yieldBonus };
}
