import type { GameState, HexCoord, HexTile } from '@/core/types';
import type { BuildableImprovementType, ResourceType } from '@/core/types/resources';
import { getOwnedCityCount } from '@/domain/civs';
import { mapTileKeys } from '@/domain/world';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import type { Result } from '@/kernel/result';
import { RESOURCE_DEFINITIONS } from './resource-definitions.catalog';
import { IMPROVEMENT_DEFINITIONS, RESOURCE_GATED_IMPROVEMENTS } from './tile-improvements.catalog';

export type FortificationPlacement = Result<{ isFrontier: boolean }, 'missing-tile' | 'outside-territory' | 'city-center' | 'invalid-terrain' | 'already-improved' | 'adjacent-fort' | 'empire-cap'>;

export interface FortificationPlacementOptions {
  allowReplacement?: boolean;
}

export interface FortificationCapacity {
  built: number;
  limit: number;
}

export function getFortificationCapacity(
  state: Pick<GameState, 'map' | 'cities'>,
  ownerId: string,
): FortificationCapacity {
  const cityCount = getOwnedCityCount(state, ownerId);
  // Asked for every tile a worker might fortify, so the map's keys are walked without listing its tiles again (#2303).
  const tiles = state.map.tiles;
  let built = 0;
  for (const key of mapTileKeys(tiles)) {
    const candidate = tiles[key];
    if (candidate?.owner === ownerId && candidate.improvement === 'fort') built += 1;
  }
  return { built, limit: cityCount + Math.floor(cityCount / 3) };
}

export function getFortificationPlacement(
  state: Pick<GameState, 'map' | 'cities'>,
  ownerId: string,
  coord: HexCoord,
  options: FortificationPlacementOptions = {},
): FortificationPlacement {
  const tile = state.map.tiles[hexKey(coord)];
  if (!tile) return { ok: false, reason: 'missing-tile' };
  if (tile.owner !== ownerId) return { ok: false, reason: 'outside-territory' };
  if (Object.values(state.cities).some(city => hexKey(city.position) === hexKey(coord))) return { ok: false, reason: 'city-center' };
  if (tile.terrain === 'ocean' || tile.terrain === 'coast' || tile.terrain === 'mountain') return { ok: false, reason: 'invalid-terrain' };
  if (tile.improvement === 'resource_outpost'
    || (tile.improvement !== 'none' && (!options.allowReplacement || tile.improvement === 'fort'))) {
    return { ok: false, reason: 'already-improved' };
  }
  const neighbors = mapNeighbors(state.map, coord);
  if (neighbors.some(neighbor => state.map.tiles[hexKey(neighbor)]?.improvement === 'fort')) return { ok: false, reason: 'adjacent-fort' };

  const cityCount = getOwnedCityCount(state, ownerId);
  const capacity = getFortificationCapacity(state, ownerId);
  const isFrontier = neighbors.some(neighbor => {
    const neighborTile = state.map.tiles[hexKey(neighbor)];
    return neighborTile !== undefined && neighborTile.owner !== ownerId;
  });
  if (capacity.built >= capacity.limit || (capacity.built >= cityCount && !isFrontier)) return { ok: false, reason: 'empire-cap' };
  return { ok: true, isFrontier };
}

export interface WorkerActionEligibilityOptions {
  isCityTile?: boolean;
  allowReplacement?: boolean;
  knownResource?: ResourceType | null;
  /** Needed only for `restore_land` eligibility (devastatedUntilTurn > currentTurn). */
  currentTurn?: number;
  /** Supplies the empire-wide Fort cap and adjacency legality for action lists. */
  state?: Pick<GameState, 'map' | 'cities'>;
}

export type WorkerActionBlockerReason =
  | 'outside-territory'
  | 'city-center'
  | 'already-improved'
  | 'invalid-terrain'
  | 'requires-river'
  | 'requires-tech'
  | 'missing-resource'
  | 'not-devastated'
  | 'none';

export function getKnownTileResourceForWorkerAction(
  tile: HexTile,
  completedTechs: readonly string[],
): ResourceType | null {
  if (!tile.resource) return null;
  const definition = RESOURCE_DEFINITIONS.find(resource => resource.id === tile.resource);
  return definition && completedTechs.includes(definition.tech) ? definition.id : null;
}

function getWorkerActionKnownResource(
  tile: HexTile,
  completedTechs: readonly string[],
  options: WorkerActionEligibilityOptions,
): ResourceType | null {
  if ('knownResource' in options) return options.knownResource ?? null;
  return getKnownTileResourceForWorkerAction(tile, completedTechs);
}

function hasMatchingKnownResource(
  tile: HexTile,
  type: BuildableImprovementType,
  completedTechs: readonly string[],
  options: WorkerActionEligibilityOptions,
): boolean {
  const resourceSet = RESOURCE_GATED_IMPROVEMENTS.get(type);
  if (!resourceSet) return false;
  const knownResource = getWorkerActionKnownResource(tile, completedTechs, options);
  return Boolean(knownResource && resourceSet.has(knownResource));
}

export function canBuildImprovement(
  tile: HexTile,
  type: BuildableImprovementType,
  completedTechs: readonly string[] = [],
  ownerId?: string,
  options: WorkerActionEligibilityOptions = {},
): boolean {
  const definition = IMPROVEMENT_DEFINITIONS[type];
  if (options.isCityTile) return false;
  if (ownerId && tile.owner !== ownerId) return false;
  // resource_outpost is established only by Expeditions — Workers can never overwrite it
  if (tile.improvement === 'resource_outpost') return false;
  if (tile.improvement !== 'none' && (!options.allowReplacement || tile.improvement === type)) return false;
  if (!definition.validTerrains.includes(tile.terrain)) return false;
  if (definition.requiresRiver && !tile.hasRiver) return false;
  if (definition.requiredTech && !completedTechs.includes(definition.requiredTech)) return false;
  if (type === 'fort' && options.state
    && !getFortificationPlacement(options.state, ownerId ?? tile.owner ?? '', tile.coord, {
      allowReplacement: options.allowReplacement,
    }).ok) return false;
  if (definition.resourceMode === 'resource-only') {
    return hasMatchingKnownResource(tile, type, completedTechs, options);
  }
  if (definition.resourceMode === 'generic-or-resource') return true;
  return true;
}

export function canDrainSwamp(
  tile: HexTile,
  ownerId?: string,
  options: WorkerActionEligibilityOptions = {},
): boolean {
  if (options.isCityTile) return false;
  if (ownerId && tile.owner !== ownerId) return false;
  return tile.terrain === 'swamp' && tile.improvement === 'none';
}

export function canRestoreLand(
  tile: HexTile,
  ownerId?: string,
  options: WorkerActionEligibilityOptions = {},
): boolean {
  if (options.isCityTile) return false;
  if (ownerId && tile.owner !== ownerId) return false;
  if (tile.devastatedUntilTurn === undefined) return false;
  if (options.currentTurn === undefined) return true;
  return tile.devastatedUntilTurn > options.currentTurn;
}

/** Improvement/drain_swamp/restore_land actions only — road building is a separate overlay handled by roads.queries.ts. */
export type ImprovementWorkerActionType = BuildableImprovementType | 'drain_swamp' | 'restore_land';

export function getAvailableWorkerActions(
  tile: HexTile | undefined,
  completedTechs: readonly string[] = [],
  ownerId?: string,
  options: WorkerActionEligibilityOptions = {},
): ImprovementWorkerActionType[] {
  if (!tile) return [];
  const actions: ImprovementWorkerActionType[] = [];
  for (const type of Object.keys(IMPROVEMENT_DEFINITIONS) as BuildableImprovementType[]) {
    if (canBuildImprovement(tile, type, completedTechs, ownerId, options)) actions.push(type);
  }
  if (canDrainSwamp(tile, ownerId, options)) actions.push('drain_swamp');
  if (canRestoreLand(tile, ownerId, options)) actions.push('restore_land');
  return actions;
}

export function getWorkerActionBlockerReason(
  tile: HexTile | undefined,
  action: ImprovementWorkerActionType,
  completedTechs: readonly string[] = [],
  ownerId?: string,
  options: WorkerActionEligibilityOptions = {},
): WorkerActionBlockerReason {
  if (!tile) return 'invalid-terrain';
  if (ownerId && tile.owner !== ownerId) return 'outside-territory';
  if (options.isCityTile) return 'city-center';

  if (action === 'restore_land') {
    return canRestoreLand(tile, ownerId, options) ? 'none' : 'not-devastated';
  }

  // resource_outpost is established only by Expeditions — Workers can never overwrite it
  if (tile.improvement === 'resource_outpost') return 'already-improved';
  if (tile.improvement !== 'none' && (!options.allowReplacement || tile.improvement === action)) return 'already-improved';

  if (action === 'drain_swamp') {
    return tile.terrain === 'swamp' ? 'none' : 'invalid-terrain';
  }

  const definition = IMPROVEMENT_DEFINITIONS[action];
  if (!definition.validTerrains.includes(tile.terrain)) return 'invalid-terrain';
  if (definition.requiresRiver && !tile.hasRiver) return 'requires-river';
  if (definition.requiredTech && !completedTechs.includes(definition.requiredTech)) return 'requires-tech';
  if (definition.resourceMode === 'resource-only') {
    return hasMatchingKnownResource(tile, action as BuildableImprovementType, completedTechs, options)
      ? 'none'
      : 'missing-resource';
  }
  return 'none';
}
