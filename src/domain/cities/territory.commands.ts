import type { GameEvents, GameState } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { mapTileKeys } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import {
  generateTerritoryClaimsForCity,
  isTileHeldByResourceOutpost,
  TERRITORY_PRESSURE_BALANCE,
  type TerritoryClaim,
  type TerritoryRecalculationReason,
} from './territory-claims.queries';
import { normalizeCityWorkClaims } from './work-claims.commands';

export interface TerritoryResolution {
  coord: HexCoord;
  previousOwner: string | null;
  winningCityId: string | null;
  winningCivId: string | null;
  competingClaims: TerritoryClaim[];
  reason: TerritoryRecalculationReason;
}

export interface TerritoryRecalculationOptions {
  reason: TerritoryRecalculationReason;
  preserveForeignHolders?: boolean;
  preserveCurrentHolderOnTie?: boolean;
}

export interface TerritoryRecalculationResult {
  state: GameState;
  resolutions: TerritoryResolution[];
  contestedResolutions: TerritoryResolution[];
}

function compareClaims(left: TerritoryClaim, right: TerritoryClaim): number {
  return right.pressure - left.pressure
    || left.radiusBand - right.radiusBand
    || left.cityId.localeCompare(right.cityId);
}

function chooseTerritoryWinner(
  claims: TerritoryClaim[],
  previousOwner: string | null,
  options: TerritoryRecalculationOptions,
): TerritoryClaim | null {
  const holderClaim = previousOwner ? claims.find(claim => claim.civId === previousOwner) ?? null : null;
  if (options.preserveForeignHolders && previousOwner) return holderClaim;
  const strongest = claims[0] ?? null;
  if (
    options.preserveCurrentHolderOnTie
    && holderClaim
    && strongest
    && strongest.civId !== holderClaim.civId
    && strongest.pressure - holderClaim.pressure < TERRITORY_PRESSURE_BALANCE.softTrimMargin
  ) {
    return holderClaim;
  }
  return strongest;
}

export function clearWorkerTasksForCoord(units: GameState['units'], coord: HexCoord): GameState['units'] {
  const key = hexKey(coord);
  let changed = false;
  const nextUnits: WorkingState['units'] = {};
  for (const [unitId, unit] of Object.entries(units)) {
    if (unit.workerTask && hexKey(unit.workerTask.coord) === key) {
      nextUnits[unitId] = { ...unit, workerTask: undefined };
      changed = true;
    } else {
      nextUnits[unitId] = unit;
    }
  }
  return changed ? nextUnits : units;
}

/**
 * Tiles where a city's persisted `ownedTiles`/`workedTiles` names a tile the map does
 * NOT currently record that city as owning -- a structurally impossible state live
 * play never produces (`recalculateTerritory` always writes a tile's `owner` and the
 * winning city's `ownedTiles` together, atomically, from the same resolution pass).
 * Only meaningful for hand-edited or otherwise malformed persisted data -- see
 * `recalculateTerritory`'s `reason === 'load'` branch for why this exists.
 */
function findContradictedForeignHolderTiles(state: GameState): Set<string> {
  const contradicted = new Set<string>();
  for (const city of Object.values(state.cities)) {
    for (const coord of [...city.ownedTiles, ...city.workedTiles]) {
      const key = hexKey(coord);
      const tile = state.map.tiles[key];
      if (tile && tile.owner !== city.owner) {
        contradicted.add(key);
      }
    }
  }
  return contradicted;
}

export function recalculateTerritory(
  state: GameState,
  options: TerritoryRecalculationOptions,
): TerritoryRecalculationResult {
  const claimsByTile = new Map<string, TerritoryClaim[]>();
  for (const city of Object.values(state.cities)) {
    for (const claim of generateTerritoryClaimsForCity(state, city, options.reason)) {
      const key = hexKey(claim.coord);
      const list = claimsByTile.get(key);
      if (list) list.push(claim);
      else claimsByTile.set(key, [claim]);
    }
  }

  // #1092: `reason: 'load'` is the ONLY caller where `preserveForeignHolders` must
  // distinguish "repair a persisted contradiction" from "match ordinary live-play
  // attrition" -- founding's `preserveForeignHolders` genuinely means "never let
  // founding steal already-claimed land" and must stay unconditional (see
  // `tests/domain/cities/territory.commands.test.ts`'s "does not steal valid
  // foreign-held tiles during MR1 founding recalculation"). Without this narrowing,
  // a border tile that would legitimately change hands under the live `'turn'`
  // recompute instead froze to its previous owner across every save/reload, purely
  // because it had no contradiction to repair -- a real save/reload determinism
  // violation (#1092), only reachable once AI civs have contested, closely-packed
  // borders.
  const contradictedTiles = options.reason === 'load'
    ? findContradictedForeignHolderTiles(state)
    : null;

  const nextTiles = { ...state.map.tiles };
  const nextCities: WorkingState['cities'] = {};
  let nextUnits = state.units;
  const ownedByCity = new Map<string, HexCoord[]>();
  const resolutions: TerritoryResolution[] = [];
  const contestedResolutions: TerritoryResolution[] = [];

  for (const city of Object.values(state.cities)) {
    nextCities[city.id] = { ...city, ownedTiles: [] };
  }

  const keysToResolve = new Set<string>(claimsByTile.keys());
  for (const key of mapTileKeys(state.map.tiles)) {
    if (requireIndex(state.map.tiles, key).owner) keysToResolve.add(key);
  }

  for (const key of keysToResolve) {
    const claims = claimsByTile.get(key) ?? [];
    // Rank once, including the competingClaims published to frontier progress.
    // The first claim for each civilization must be its strongest, even at founding.
    if (claims.length > 1) claims.sort(compareClaims);
    const tile = state.map.tiles[key];
    if (!tile) continue;

    const previousOwner = tile.owner ?? null;
    const preserveForeignHolders = contradictedTiles
      ? contradictedTiles.has(key)
      : (options.preserveForeignHolders ?? false);
    const winner = chooseTerritoryWinner(claims, previousOwner, { ...options, preserveForeignHolders });
    // A resource outpost claims its own tile outside any city's reach. No city claim means the outpost keeps it;
    // a stronger city claim still takes it like any other tile.
    const heldByOutpost = !winner && isTileHeldByResourceOutpost(state, tile, previousOwner);
    const winningCivId = winner?.civId
      ?? ((preserveForeignHolders || heldByOutpost) && previousOwner ? previousOwner : null);
    if (winner) {
      let nextTile = { ...tile, owner: winner.civId };
      if (previousOwner !== winner.civId && tile.improvement !== 'none' && tile.improvementTurnsLeft > 0) {
        nextTile = { ...nextTile, improvement: 'none', improvementTurnsLeft: 0 };
        nextUnits = clearWorkerTasksForCoord(nextUnits, tile.coord);
      }
      // #544: a completed Fort survives ownership change (unlike an
      // in-progress improvement, cleared above) but must restart
      // stabilization under its new owner.
      if (previousOwner !== winner.civId && tile.improvement === 'fort' && tile.improvementTurnsLeft === 0) {
        nextTile = { ...nextTile, fortStabilizationSinceTurn: state.turn };
      }
      nextTiles[key] = nextTile;
      const cityOwned = ownedByCity.get(winner.cityId);
      if (cityOwned) cityOwned.push(winner.coord);
      else ownedByCity.set(winner.cityId, [winner.coord]);
    } else if (!heldByOutpost && (!preserveForeignHolders || !previousOwner)) {
      let nextTile = { ...tile, owner: null };
      if (previousOwner !== null && tile.improvement !== 'none' && tile.improvementTurnsLeft > 0) {
        nextTile = { ...nextTile, improvement: 'none', improvementTurnsLeft: 0 };
        nextUnits = clearWorkerTasksForCoord(nextUnits, tile.coord);
      }
      nextTiles[key] = nextTile;
    }

    if (winningCivId !== previousOwner) {
      resolutions.push({
        coord: tile.coord,
        previousOwner,
        winningCityId: winner?.cityId ?? null,
        winningCivId,
        competingClaims: claims,
        reason: options.reason,
      });
    } else if (previousOwner && winner?.civId === previousOwner && claims.length > 1) {
      const holderClaim = claims.find(claim => claim.civId === previousOwner) ?? null;
      const challengerClaim = claims.find(claim => claim.civId !== previousOwner);
      if (holderClaim && challengerClaim && challengerClaim.pressure > holderClaim.pressure) {
        contestedResolutions.push({
          coord: tile.coord,
          previousOwner,
          winningCityId: challengerClaim.cityId,
          winningCivId: challengerClaim.civId,
          competingClaims: claims,
          reason: options.reason,
        });
      }
    }
  }

  for (const [cityId, city] of Object.entries(nextCities)) {
    const seen = new Set<string>();
    nextCities[cityId] = {
      ...city,
      ownedTiles: (ownedByCity.get(cityId) ?? []).filter(coord => {
        const key = hexKey(coord);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    };
  }

  const normalized = normalizeCityWorkClaims({
    ...state,
    map: {
      ...state.map,
      tiles: nextTiles,
    },
    cities: nextCities,
    units: nextUnits,
  });

  return { state: normalized.state, resolutions, contestedResolutions };
}

export function buildTerritoryTileFlippedEvents(
  before: GameState,
  after: GameState,
  resolutions: TerritoryResolution[],
): GameEvents['territory:tile-flipped'][] {
  const events: GameEvents['territory:tile-flipped'][] = [];
  for (const resolution of resolutions) {
    if (!resolution.previousOwner || !resolution.winningCivId || resolution.previousOwner === resolution.winningCivId) {
      continue;
    }
    const key = hexKey(resolution.coord);
    const beforeTile = before.map.tiles[key];
    const afterTile = after.map.tiles[key];
    if (!beforeTile || !afterTile) continue;
    events.push({
      coord: resolution.coord,
      previousOwner: resolution.previousOwner,
      newOwner: resolution.winningCivId,
      improvement: afterTile.improvement,
      constructionCancelled: beforeTile.improvement !== 'none'
        && beforeTile.improvementTurnsLeft > 0
        && afterTile.improvement === 'none'
        && afterTile.improvementTurnsLeft === 0,
    });
  }
  return events;
}
