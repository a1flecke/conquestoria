import type { BuildableImprovementType, ImprovementType, WorkerActionType } from '@/core/types/resources';
import type { City } from '@/domain/cities';
import type { GameEvents, GameState } from '@/core/types';
import type { HexTile, TerrainType } from '@/domain/world';
import type { Unit } from './unit.types';
import type { HexCoord } from '@/kernel/hex';
import { getActiveNationalProjectsForCiv, isCityCenterTile } from '@/domain/cities';
import { resolveCivDefinition, withUnit } from '@/domain/civs';
import {
  getFortificationPlacement,
  getKnownTileResourceForWorkerAction,
  getWorkerActionBlockerReason,
  getWorkerActionLabel,
  IMPROVEMENT_BUILD_TURNS,
} from '@/domain/resources';
import { createRng } from '@/kernel/deterministic-rng';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { getEventVisibleViewerIds } from '@/domain/visibility';
import type { Refused, Result } from '@/kernel/result';
import { getRoadBlockerReason, getRoadBuildTurns } from './roads.queries';
import { removeUnits } from './unit-removal.commands';
import { DEFAULT_WORKER_CHARGES, getWorkerChargesRemaining } from './worker-charges.queries';

export const FOREST_FARM_PRODUCTION_BONUS = 20;

export const SWAMP_DRAIN_WORKER_LOSS_CHANCE = 0.2;

type WorkerActionEvent =
  | { type: 'improvement:started'; payload: GameEvents['improvement:started'] }
  | { type: 'road:started'; payload: GameEvents['road:started'] }
  | { type: 'unit:destroyed'; payload: GameEvents['unit:destroyed'] };

export type WorkerActionFailureReason =
  | 'missing-unit'
  | 'not-worker'
  | 'missing-tile'
  | 'invalid-action'
  | 'outside-territory'
  | 'no-charges'
  | 'no-movement'
  | 'already-acted';

export interface WorkerActionOptions {
  rng?: () => number;
  allowReplacement?: boolean;
}

export type WorkerActionResult = Result<{ state: GameState; action: WorkerActionType; message: string; events: WorkerActionEvent[]; workerConsumed: boolean; workerLost: boolean; chargesRemaining: number; forestProductionBonus: number; boostedCityId: string | null }, WorkerActionFailureReason, { state: GameState; events: [] }>;

function isBuildableImprovement(action: WorkerActionType): action is BuildableImprovementType {
  return action !== 'drain_swamp' && action !== 'build_road' && action !== 'restore_land';
}

function findNearestOwnedCity(state: GameState, owner: string, coord: HexCoord): City | null {
  const cities = Object.values(state.cities)
    .filter(candidate => candidate.owner === owner)
    .sort((left, right) => {
      const distanceDiff = mapDistance(state.map, left.position, coord) - mapDistance(state.map, right.position, coord);
      return distanceDiff !== 0 ? distanceDiff : left.id.localeCompare(right.id);
    });
  return cities[0] ?? null;
}

function removeUnit(state: GameState, unit: Unit): GameState {
  return removeUnits(state, [unit.id], { reason: 'consumed' }).state;
}

function defaultDrainRng(state: GameState, unit: Unit, action: WorkerActionType): () => number {
  const seed = `${state.gameId ?? 'game'}-${state.turn}-${unit.id}-${hexKey(unit.position)}-${action}-${getWorkerChargesRemaining(unit)}`;
  return createRng(seed);
}

function resolveWorkerAction(
  state: GameState,
  unitId: string,
  action: WorkerActionType,
  allowReplacement?: boolean,
): Result<{ unit: Unit; tile: HexTile; key: string; chargesBefore: number }, WorkerActionFailureReason> {
  const unit = state.units[unitId];
  if (!unit || !Number.isFinite(unit.health) || unit.health <= 0) return { ok: false, reason: 'missing-unit' };
  if (state.civilizations[unit.owner]?.isEliminated) return { ok: false, reason: 'missing-unit' };
  if (unit.type !== 'worker') return { ok: false, reason: 'not-worker' };
  if (unit.transportId || unit.airBase) return { ok: false, reason: 'invalid-action' };
  if (unit.hasActed) return { ok: false, reason: 'already-acted' };
  if (!Number.isFinite(unit.movementPointsLeft) || unit.movementPointsLeft <= 0) return { ok: false, reason: 'no-movement' };
  const chargesBefore = getWorkerChargesRemaining(unit);
  if (chargesBefore <= 0) return { ok: false, reason: 'no-charges' };

  const key = hexKey(unit.position);
  const tile = state.map.tiles[key];
  if (!tile) return { ok: false, reason: 'missing-tile' };

  const completedTechs = state.civilizations[unit.owner]?.techState.completed ?? [];
  const isCityTile = isCityCenterTile(state, unit.position);

  if (action === 'fort' && !getFortificationPlacement(state, unit.owner, unit.position, { allowReplacement }).ok) {
    return { ok: false, reason: 'invalid-action' };
  }

  const blocker = action === 'build_road'
    ? getRoadBlockerReason(tile, completedTechs, unit.owner, isCityTile)
    : getWorkerActionBlockerReason(tile, action, completedTechs, unit.owner, {
      isCityTile,
      allowReplacement,
      knownResource: getKnownTileResourceForWorkerAction(tile, completedTechs),
      currentTurn: state.turn,
    });
  if (blocker !== 'none') {
    return { ok: false, reason: blocker === 'outside-territory' ? 'outside-territory' : 'invalid-action' };
  }
  return { ok: true, unit, tile, key, chargesBefore };
}

type WorkerReplacementResult = WorkerActionResult
  | (Refused<'replacement-changed'> & Readonly<{ state: GameState; events: [] }>);

/** Bind a player's confirmation to the worker, tile, and improvement it shows. */
export function getWorkerReplacementOffer(
  state: GameState,
  unitId: string,
  action: BuildableImprovementType,
): Result<{
  existingImprovement: Exclude<ImprovementType, 'none'>;
  isCurrent: (live: GameState) => boolean;
  confirm: (live: GameState) => WorkerReplacementResult;
}, WorkerActionFailureReason> {
  if (state.units[unitId]?.owner !== state.currentPlayer) return { ok: false, reason: 'missing-unit' };
  const site = resolveWorkerAction(state, unitId, action, true);
  if (!site.ok) return site;
  const { key, tile } = site;
  const { improvement, improvementOwner, improvementTurnsLeft, owner } = tile;
  if (improvement === 'none') return { ok: false, reason: 'invalid-action' };

  const { currentPlayer, turn, gameId, playthroughId } = state;
  const isCurrent = (live: GameState): boolean =>
    live.currentPlayer === currentPlayer && live.turn === turn
    && live.gameId === gameId && live.playthroughId === playthroughId
    && live.units[unitId]?.owner === currentPlayer;

  return {
    ok: true,
    existingImprovement: improvement,
    isCurrent,
    confirm: live => {
      const position = live.units[unitId]?.position;
      const currentTile = live.map.tiles[key];
      if (!isCurrent(live) || !position || hexKey(position) !== key
        || !currentTile || currentTile.owner !== owner
        || currentTile.improvement !== improvement || currentTile.improvementOwner !== improvementOwner
        || currentTile.improvementTurnsLeft !== improvementTurnsLeft) {
        return { ok: false, reason: 'replacement-changed', state: live, events: [] };
      }
      return applyWorkerAction(live, unitId, action, { allowReplacement: true });
    },
  };
}

export function applyWorkerAction(
  state: GameState,
  unitId: string,
  action: WorkerActionType,
  options: WorkerActionOptions = {},
): WorkerActionResult {
  const site = resolveWorkerAction(state, unitId, action, options.allowReplacement);
  if (!site.ok) return { ...site, state, events: [] };
  const { unit, tile, key, chargesBefore } = site;

  if (action === 'build_road') {
    const hasRoadCorps = getActiveNationalProjectsForCiv(state, unit.owner).some(np => np.id === 'road_corps');
    const buildTurns = getRoadBuildTurns(hasRoadCorps);
    const chargesAfterRoad = Math.max(0, chargesBefore - 1);
    const nextTile = { ...tile, roadTurnsLeft: buildTurns, roadOwner: unit.owner };
    const updatedRoadUnit = {
      ...unit,
      hasActed: true,
      movementPointsLeft: 0,
      chargesRemaining: chargesAfterRoad,
      workerTask: { action: 'build_road' as const, coord: { ...tile.coord } },
    };

    let nextRoadState: GameState = {
      ...withUnit(state, updatedRoadUnit),
      map: { ...state.map, tiles: { ...state.map.tiles, [key]: nextTile } },
    };

    const roadEvents: WorkerActionEvent[] = [
      { type: 'road:started', payload: { unitId, coord: { ...tile.coord } } },
    ];
    const roadWorkerConsumed = chargesAfterRoad === 0;
    if (roadWorkerConsumed) {
      const visibleToViewerIds = getEventVisibleViewerIds(state, updatedRoadUnit, unit.position);
      nextRoadState = removeUnit(nextRoadState, updatedRoadUnit);
      roadEvents.push({ type: 'unit:destroyed', payload: { unitId, position: { ...unit.position }, visibleToViewerIds } });
    }

    return {
      ok: true,
      state: nextRoadState,
      action,
      message: `Building Road (${buildTurns} turns)${roadWorkerConsumed ? ' - worker used up' : ` - ${chargesAfterRoad}/${DEFAULT_WORKER_CHARGES} charges left`}`,
      events: roadEvents,
      workerConsumed: roadWorkerConsumed,
      workerLost: false,
      chargesRemaining: chargesAfterRoad,
      forestProductionBonus: 0,
      boostedCityId: null,
    };
  }

  const chargesAfter = Math.max(0, chargesBefore - 1);
  const events: WorkerActionEvent[] = [];
  let nextTerrain: TerrainType = tile.terrain;
  let nextImprovement = tile.improvement;
  let nextImprovementTurnsLeft = tile.improvementTurnsLeft;
  let nextDevastatedUntilTurn = tile.devastatedUntilTurn;
  let workerLost = false;
  let forestProductionBonus = 0;
  let boostedCityId: string | null = null;

  if (isBuildableImprovement(action)) {
    nextImprovement = action;
    nextImprovementTurnsLeft = IMPROVEMENT_BUILD_TURNS[action];
    events.push({
      type: 'improvement:started',
      payload: { unitId, coord: { ...tile.coord }, type: action },
    });

    if (action === 'farm' && (tile.terrain === 'forest' || tile.terrain === 'jungle')) {
      nextTerrain = 'plains';
      const boostedCity = findNearestOwnedCity(state, unit.owner, tile.coord);
      if (boostedCity) {
        // Isengard "Industry of War" (#1692 A14): razing woodland feeds the forges on top of the ordinary yield.
        const civBonus = resolveCivDefinition(state, state.civilizations[unit.owner]?.civType ?? '')?.bonusEffect;
        forestProductionBonus = FOREST_FARM_PRODUCTION_BONUS
          + (civBonus?.type === 'forest_industry' ? civBonus.productionBurst : 0);
        boostedCityId = boostedCity.id;
      }
    }
  } else if (action === 'restore_land') {
    // 1-turn task: clears the catastrophe devastation immediately. Unlike drain_swamp,
    // this never touches terrain/improvement and carries no worker-loss risk.
    nextDevastatedUntilTurn = undefined;
  } else {
    nextTerrain = 'grassland';
    nextImprovement = 'none';
    nextImprovementTurnsLeft = 0;
    const rng = options.rng ?? defaultDrainRng(state, unit, action);
    workerLost = rng() < SWAMP_DRAIN_WORKER_LOSS_CHANCE;
  }

  const nextTile = {
    ...tile,
    terrain: nextTerrain,
    improvement: nextImprovement,
    improvementTurnsLeft: nextImprovementTurnsLeft,
    improvementOwner: isBuildableImprovement(action)
      ? unit.owner
      : action === 'restore_land'
        ? tile.improvementOwner
        : undefined,
    devastatedUntilTurn: nextDevastatedUntilTurn,
  };

  const nextCities = { ...state.cities };
  if (boostedCityId) {
    const boostedCity = requireIndex(nextCities, boostedCityId);
    nextCities[boostedCityId] = {
      ...boostedCity,
      productionProgress: (Number.isFinite(boostedCity.productionProgress) ? boostedCity.productionProgress : 0) + forestProductionBonus,
    };
  }

  const updatedUnit = {
    ...unit,
    hasActed: true,
    movementPointsLeft: 0,
    chargesRemaining: chargesAfter,
    workerTask: isBuildableImprovement(action)
      ? { action, coord: { ...tile.coord } }
      : undefined,
  };

  let nextState: GameState = {
    ...withUnit(state, updatedUnit),
    map: {
      ...state.map,
      tiles: {
        ...state.map.tiles,
        [key]: nextTile,
      },
    },
    cities: nextCities,
  };

  const workerConsumed = chargesAfter === 0;
  if (workerConsumed || workerLost) {
    const visibleToViewerIds = getEventVisibleViewerIds(state, updatedUnit, unit.position);
    nextState = removeUnit(nextState, updatedUnit);
    events.push({
      type: 'unit:destroyed',
      payload: { unitId, position: { ...unit.position }, visibleToViewerIds },
    });
  }

  const messageParts = [getWorkerActionLabel(action)];
  if (forestProductionBonus > 0) messageParts.push(`+${forestProductionBonus} production in ${requireIndex(nextCities, boostedCityId!).name}`);
  if (workerLost) messageParts.push('worker lost draining swamp');
  else if (workerConsumed) messageParts.push('worker used up');
  else messageParts.push(`${chargesAfter}/${DEFAULT_WORKER_CHARGES} charges left`);

  return {
    ok: true,
    state: nextState,
    action,
    message: messageParts.join(' - '),
    events,
    workerConsumed,
    workerLost,
    chargesRemaining: chargesAfter,
    forestProductionBonus,
    boostedCityId,
  };
}
