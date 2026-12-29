import type { GameState } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import type { TerritoryFrontierState } from './city.types';
import { generateTerritoryClaimsForCity, TERRITORY_PRESSURE_BALANCE } from './territory-claims.queries';
import {
  clearWorkerTasksForCoord,
  recalculateTerritory,
  type TerritoryRecalculationResult,
  type TerritoryResolution,
} from './territory.commands';
import { normalizeCityWorkClaims } from './work-claims.commands';

export interface TerritoryFrontierProgressResult {
  state: GameState;
  flippedResolutions: TerritoryResolution[];
}

function hasStrongerCompetingFrontierClaim(state: GameState, frontier: TerritoryFrontierState): boolean {
  const holderCity = state.cities[frontier.holderCityId];
  const challengerCity = state.cities[frontier.challengerCityId];
  if (!holderCity || !challengerCity) return false;
  const key = hexKey(frontier.coord);
  const holderClaim = generateTerritoryClaimsForCity(state, holderCity, 'turn')
    .find(claim => hexKey(claim.coord) === key && claim.civId === frontier.holderCivId);
  const challengerClaim = generateTerritoryClaimsForCity(state, challengerCity, 'turn')
    .find(claim => hexKey(claim.coord) === key && claim.civId === frontier.challengerCivId);
  return Boolean(holderClaim && challengerClaim && challengerClaim.pressure > holderClaim.pressure);
}

export function cleanupTerritoryFrontiers(state: GameState): GameState {
  const next: Record<string, TerritoryFrontierState> = {};
  for (const [key, frontier] of Object.entries(state.territoryFrontiers ?? {})) {
    if (!state.cities[frontier.holderCityId] || !state.cities[frontier.challengerCityId]) continue;
    const tile = state.map.tiles[key];
    if (!tile || tile.owner !== frontier.holderCivId) continue;
    if (!hasStrongerCompetingFrontierClaim(state, frontier)) continue;
    next[key] = frontier;
  }
  return { ...state, territoryFrontiers: next };
}

export function applyTerritoryFrontierProgress(territory: TerritoryRecalculationResult): GameState {
  return applyTerritoryFrontierProgressWithEvents(territory).state;
}

export function applyTerritoryFrontierProgressWithEvents(
  territory: TerritoryRecalculationResult,
): TerritoryFrontierProgressResult {
  const frontiers: Record<string, TerritoryFrontierState> = { ...(territory.state.territoryFrontiers ?? {}) };
  const flippedResolutions: TerritoryResolution[] = [];

  for (const resolution of territory.contestedResolutions) {
    const holder = resolution.previousOwner;
    const challenger = resolution.winningCivId;
    if (!holder || !challenger || holder === challenger) continue;
    const holderClaim = resolution.competingClaims.find(claim => claim.civId === holder);
    const challengerClaim = resolution.competingClaims.find(claim => claim.civId === challenger);
    if (!holderClaim || !challengerClaim) continue;
    const key = hexKey(resolution.coord);
    const rawPrevious = frontiers[key]?.progress;
    const previous = typeof rawPrevious === 'number' && Number.isFinite(rawPrevious) ? Math.max(0, rawPrevious) : 0;
    const challengerPressure = Number.isFinite(challengerClaim.pressure) ? challengerClaim.pressure : 0;
    const holderPressure = Number.isFinite(holderClaim.pressure) ? holderClaim.pressure : 0;
    const delta = Math.max(1, challengerPressure - holderPressure);
    const progress = Math.min(TERRITORY_PRESSURE_BALANCE.frontierFlipProgress, previous + delta);
    if (progress >= TERRITORY_PRESSURE_BALANCE.frontierFlipProgress) {
      flippedResolutions.push({
        ...resolution,
        winningCityId: challengerClaim.cityId,
        winningCivId: challengerClaim.civId,
      });
      delete frontiers[key];
      continue;
    }
    frontiers[key] = {
      coord: resolution.coord,
      holderCivId: holder,
      challengerCivId: challenger,
      holderCityId: holderClaim.cityId,
      challengerCityId: challengerClaim.cityId,
      progress,
      trend: progress >= TERRITORY_PRESSURE_BALANCE.likelyToFlipProgress ? 'likely-to-flip' : 'contested',
      reason: `${challenger} cultural pressure is challenging ${holder}.`,
    };
  }

  let nextState = cleanupTerritoryFrontiers({ ...territory.state, territoryFrontiers: frontiers });
  if (flippedResolutions.length === 0) {
    return { state: nextState, flippedResolutions };
  }

  let nextUnits = nextState.units;
  const nextTiles = { ...nextState.map.tiles };
  const nextFrontiers = { ...nextState.territoryFrontiers };
  const appliedResolutions: TerritoryResolution[] = [];
  for (const resolution of flippedResolutions) {
    if (!resolution.previousOwner || !resolution.winningCivId || !resolution.winningCityId) continue;
    const key = hexKey(resolution.coord);
    const tile = nextTiles[key];
    if (!tile || tile.owner !== resolution.previousOwner) continue;
    let nextTile = { ...tile, owner: resolution.winningCivId };
    if (tile.improvement !== 'none' && tile.improvementTurnsLeft > 0) {
      nextTile = { ...nextTile, improvement: 'none', improvementTurnsLeft: 0 };
      nextUnits = clearWorkerTasksForCoord(nextUnits, tile.coord);
    }
    nextTiles[key] = nextTile;
    delete nextFrontiers[key];
    appliedResolutions.push(resolution);
  }

  // #1985: the cities' tile lists follow from the flipped owners through the same recompute the territory pass and a
  // reload use, so a save made after a flip reloads unchanged. The new holder is the stronger claimant, so the
  // recompute keeps every flip.
  const settled = recalculateTerritory({
    ...nextState,
    map: { ...nextState.map, tiles: nextTiles },
    units: nextUnits,
    territoryFrontiers: nextFrontiers,
  }, { reason: 'turn', preserveCurrentHolderOnTie: true }).state;
  nextState = normalizeCityWorkClaims(settled).state;

  return { state: nextState, flippedResolutions: appliedResolutions };
}

export function processTerritoryFrontiers(state: GameState): GameState {
  return applyTerritoryFrontierProgress(
    recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true }),
  );
}
