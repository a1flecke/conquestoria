import type { BuildableImprovementType, ImprovementType } from '@/core/types/resources';
import { TECH_TREE } from '@/domain/research';
import type { HexTile } from '@/domain/world';
import { RESOURCE_DEFINITIONS } from './resource-definitions.catalog';
import { IMPROVEMENT_DEFINITIONS, RESOURCE_GATED_IMPROVEMENTS } from './tile-improvements.catalog';
import {
  getAvailableWorkerActions,
  getWorkerActionBlockerReason,
  type ImprovementWorkerActionType,
  type WorkerActionBlockerReason,
  type WorkerActionEligibilityOptions,
} from './worker-actions.queries';

export function formatWorkerActionBlockerReason(reason: WorkerActionBlockerReason): string {
  switch (reason) {
    case 'outside-territory': return 'Outside your territory';
    case 'city-center': return 'City centers cannot be improved';
    case 'already-improved': return 'Already improved';
    case 'invalid-terrain': return 'No worker improvement fits this terrain';
    case 'requires-river': return 'Requires river';
    case 'requires-tech': return 'Requires technology';
    case 'missing-resource': return 'No matching resource on this tile';
    case 'not-devastated': return 'This tile is not devastated';
    case 'none': return '';
  }
}

export function getImprovementDisplayName(type: ImprovementType): string {
  if (type === 'none') return 'None';
  if (type === 'resource_outpost') return 'Resource Outpost';
  return IMPROVEMENT_DEFINITIONS[type].name;
}

export function formatImprovementYieldLabel(type: ImprovementType): string {
  if (type === 'none' || type === 'resource_outpost') return '';
  const bonus = IMPROVEMENT_DEFINITIONS[type as BuildableImprovementType].yieldBonus;
  const parts: string[] = [];
  if (bonus.food) parts.push(`+${bonus.food} Food`);
  if (bonus.production) parts.push(`+${bonus.production} Prod`);
  if (bonus.gold) parts.push(`+${bonus.gold} Gold`);
  if (bonus.science) parts.push(`+${bonus.science} Science`);
  return parts.length ? `(${parts.join(', ')})` : '';
}

export function getWorkerActionLabel(action: ImprovementWorkerActionType): string {
  if (action === 'drain_swamp') return 'Drain Swamp (20% worker risk)';
  if (action === 'restore_land') return 'Restore Land';
  if (action === 'fort') return 'Build Fort — protect a friendly land unit (5 turns, +10%; Citadel +20%)';
  const yieldLabel = formatImprovementYieldLabel(action);
  return `Build ${getImprovementDisplayName(action)}${yieldLabel ? ` ${yieldLabel}` : ''}`;
}

export function getWorkerBlockerHints(
  tile: HexTile | undefined,
  completedTechs: readonly string[] = [],
  ownerId?: string,
  options: WorkerActionEligibilityOptions = {},
): string[] {
  if (!tile) return [];
  if (getAvailableWorkerActions(tile, completedTechs, ownerId, options).length > 0) return [];

  const hints: string[] = [];
  for (const type of Object.keys(IMPROVEMENT_DEFINITIONS) as BuildableImprovementType[]) {
    const reason = getWorkerActionBlockerReason(tile, type, completedTechs, ownerId, options);
    if (reason === 'missing-resource') {
      if (!options.knownResource) continue;
      const resourceSet = RESOURCE_GATED_IMPROVEMENTS.get(type);
      if (resourceSet && resourceSet.size > 0) {
        const names = RESOURCE_DEFINITIONS
          .filter(rd => resourceSet.has(rd.id))
          .map(rd => rd.name);
        hints.push(`${IMPROVEMENT_DEFINITIONS[type].name} requires ${names.join(', ')}`);
      }
    } else if (reason === 'requires-tech') {
      const def = IMPROVEMENT_DEFINITIONS[type];
      if (def.requiredTech) {
        const tech = TECH_TREE.find(t => t.id === def.requiredTech);
        hints.push(`${def.name} requires ${tech?.name ?? def.requiredTech}`);
      }
    }
  }
  return hints;
}
