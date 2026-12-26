import type { WorkingState } from '@/core/working-state';
import { requireIndex } from '@/systems/record-entry';
import type { City, GameEvents, GameMap, GameState, HexCoord, TerrainType, TerritoryFrontierState } from '@/core/types';
import { BUILDINGS } from './city-system';
import { mapDistance, hexKey, mapHexesInRange, wrapHexCoord } from '@/kernel/hex-utils';
import { mapTileKeys } from './map-tile-keys';
import { resolveCivDefinition } from './civ-registry';

export const MIN_CITY_CENTER_DISTANCE = 4;

export interface CityFoundingBlocker {
  reason: 'too-close' | 'invalid-terrain';
  cityId?: string;
  cityName?: string;
  distance?: number;
}

export interface TileWorkClaim {
  cityId: string;
  civId: string;
  coord: HexCoord;
}

export type CityWorkClaimIndex = Record<string, TileWorkClaim>;

export interface CityWorkClaimNormalizationResult {
  state: GameState;
  changedCityIds: string[];
}

export type TerritoryRecalculationReason =
  | 'founding'
  | 'capture'
  | 'raze'
  | 'city-loss'
  | 'turn'
  | 'load';

export interface TerritoryClaim {
  cityId: string;
  civId: string;
  coord: HexCoord;
  radiusBand: number;
  pressure: number;
  reason: TerritoryRecalculationReason;
}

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

export interface TerritoryFrontierProgressResult {
  state: GameState;
  flippedResolutions: TerritoryResolution[];
}

export function canonicalizeCityCoord(coord: HexCoord, map: GameMap): HexCoord {
  return map.wrapsHorizontally ? wrapHexCoord(coord, map.width) : { ...coord };
}

export function cityDistance(a: HexCoord, b: HexCoord, map: GameMap): number {
  return mapDistance(map, a, b);
}

export function canClaimTile(tile: GameState['map']['tiles'][string] | undefined): boolean {
  // Ocean is normally unclaimable, but a tile bearing a natural wonder (e.g. eternal_storm)
  // must be claimable regardless of terrain — otherwise its yield can never be earned.
  return Boolean(tile && (tile.terrain !== 'ocean' || tile.wonder != null));
}

const CULTURE_BUILDING_IDS = new Set(
  Object.values(BUILDINGS)
    .filter(building => building.category === 'culture')
    .map(building => building.id),
);

/**
 * Is this tile held by its owner's resource outpost (finished or under construction)? Only a living major
 * civilization holds one: an eliminated civ's outpost tile is released, since its ownership came from no city.
 */
export function isTileHeldByResourceOutpost(
  state: Pick<GameState, 'civilizations'>,
  tile: GameState['map']['tiles'][string],
  owner: string | null,
): boolean {
  if (!owner || tile.improvement !== 'resource_outpost') return false;
  const civ = state.civilizations[owner];
  return civ !== undefined && !civ.isEliminated;
}

export function countCultureBuildings(city: City): number {
  return city.buildings.filter(id => CULTURE_BUILDING_IDS.has(id)).length;
}

export function getCulturalTerritoryRadius(city: City): number {
  const safePop = Number.isFinite(city.population) ? city.population : 0;
  const cultureBuildings = countCultureBuildings(city);
  if (safePop >= 4) return 3;
  if (city.maturity === 'town' || city.maturity === 'city' || city.maturity === 'metropolis') return 3;
  if (safePop >= 3 && cultureBuildings >= 1) return 3;
  if (cultureBuildings >= 2) return 3;
  return 2;
}

export function getBaseTerritoryRadius(city: City): number {
  return getCulturalTerritoryRadius(city);
}

export const TERRITORY_PRESSURE_BALANCE = {
  basePressure: 6,
  softTrimMargin: 2,
  cultureBuildingCap: 3,
  likelyToFlipProgress: 8,
  frontierFlipProgress: 10,
  maturityBonus: {
    outpost: 0,
    village: 1,
    town: 2,
    city: 3,
    metropolis: 4,
  } satisfies Record<City['maturity'], number>,
} as const;

export function calculateCityPressureForTile(state: GameState, city: City, coord: HexCoord): number {
  // #593 MR6: +1 if the city follows its own civ's faith, +2 more (so +3 total) if
  // that civ's religion boon is Fervor. No bonus for a city following a FOREIGN faith --
  // that's the loyalty-flip liability, not a territory asset, for the current owner.
  let faithBonus = 0;
  const faith = state.cityFaith?.[city.id];
  if (faith) {
    const religion = state.religions?.[faith.religionId];
    if (religion && religion.ownerCivId === city.owner) {
      faithBonus += 1;
      if (religion.boon === 'fervor') faithBonus += 2;
    }
  }
  const safePop = Number.isFinite(city.population) ? city.population : 0;
  return TERRITORY_PRESSURE_BALANCE.basePressure
    + TERRITORY_PRESSURE_BALANCE.maturityBonus[city.maturity]
    + Math.floor(safePop / 2)
    + Math.min(TERRITORY_PRESSURE_BALANCE.cultureBuildingCap, countCultureBuildings(city))
    + faithBonus
    + getCulturePressureBonus(state, city) * CULTURE_PRESSURE_PER_BONUS_POINT
    - cityDistance(city.position, coord, state.map);
}

/** Pressure added per point of France's `culture_pressure.radiusBonus` (#1692 A10). */
export const CULTURE_PRESSURE_PER_BONUS_POINT = 2;

function getCulturePressureBonus(state: GameState, city: City): number {
  const bonus = resolveCivDefinition(state, state.civilizations[city.owner]?.civType ?? '')?.bonusEffect;
  return bonus?.type === 'culture_pressure' ? bonus.radiusBonus : 0;
}

/**
 * The radius a city claims. France "City of Light" (#1692 A10) reaches the wide border as soon as a city has two
 * citizens instead of waiting for the usual growth, maturity or culture buildings, and presses harder on every
 * contested tile. The maximum radius is unchanged for everyone.
 */
export function getTerritoryRadiusForCity(state: GameState, city: City): number {
  const base = getBaseTerritoryRadius(city);
  if (base >= MAX_CULTURAL_TERRITORY_RADIUS) return base;
  const safePop = Number.isFinite(city.population) ? city.population : 0;
  return getCulturePressureBonus(state, city) > 0 && safePop >= 2 ? MAX_CULTURAL_TERRITORY_RADIUS : base;
}

export const MAX_CULTURAL_TERRITORY_RADIUS = 3;

/**
 * The inputs every city's territory claims read from the city: its owner, centre, reach and pressure at its centre
 * (pressure elsewhere is that less the distance). A round phase that runs after the round's territory pass compares
 * this before and after its work, and re-settles the borders when it changed (#1985).
 */
export function getCityTerritoryClaimInputs(state: GameState): string {
  return Object.values(state.cities)
    .map(city => [city.id, city.owner, hexKey(city.position), getTerritoryRadiusForCity(state, city),
      calculateCityPressureForTile(state, city, city.position)].join(':'))
    .sort()
    .join('|');
}

function compareClaims(left: TerritoryClaim, right: TerritoryClaim): number {
  return right.pressure - left.pressure
    || left.radiusBand - right.radiusBand
    || left.cityId.localeCompare(right.cityId);
}

export function generateTerritoryClaimsForCity(
  state: GameState,
  city: City,
  reason: TerritoryRecalculationReason,
): TerritoryClaim[] {
  const claims: TerritoryClaim[] = [];
  for (const coord of mapHexesInRange(state.map, city.position, getTerritoryRadiusForCity(state, city))) {
    const tile = state.map.tiles[hexKey(coord)];
    if (!canClaimTile(tile)) continue;
    claims.push({
      cityId: city.id,
      civId: city.owner,
      coord,
      radiusBand: cityDistance(city.position, coord, state.map),
      pressure: calculateCityPressureForTile(state, city, coord),
      reason,
    });
  }
  return claims;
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

function clearWorkerTasksForCoord(units: GameState['units'], coord: HexCoord): GameState['units'] {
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
  // `tests/systems/city-territory-system.test.ts`'s "does not steal valid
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
    const previous = frontiers[key]?.progress ?? 0;
    const delta = Math.max(1, challengerClaim.pressure - holderClaim.pressure);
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

/**
 * May a city centre stand on this terrain? The single definition of that rule.
 * Imported by the AI's fog-bounded expansion-site belief layer
 * (`src/engine/ai/ai-expansion-sites.ts`) so belief and legality cannot drift apart.
 */
export function isCityCenterTerrain(terrain: TerrainType): boolean {
  return terrain !== 'ocean' && terrain !== 'coast' && terrain !== 'mountain';
}

function isValidCityCenterTerrain(state: GameState, position: HexCoord): boolean {
  const tile = state.map.tiles[hexKey(canonicalizeCityCoord(position, state.map))];
  return Boolean(tile && isCityCenterTerrain(tile.terrain));
}

export function getCityFoundingBlockers(
  state: GameState,
  position: HexCoord,
): CityFoundingBlocker[] {
  const canonical = canonicalizeCityCoord(position, state.map);
  const blockers: CityFoundingBlocker[] = [];

  if (!isValidCityCenterTerrain(state, canonical)) {
    blockers.push({ reason: 'invalid-terrain' });
  }

  for (const city of Object.values(state.cities)) {
    const distance = cityDistance(canonical, city.position, state.map);
    if (distance < MIN_CITY_CENTER_DISTANCE) {
      blockers.push({
        reason: 'too-close',
        cityId: city.id,
        cityName: city.name,
        distance,
      });
    }
  }

  return blockers;
}

export function canFoundCityAt(
  state: GameState,
  position: HexCoord,
): boolean {
  return getCityFoundingBlockers(state, position).length === 0;
}

export function formatCityFoundingBlockerMessage(blockers: CityFoundingBlocker[]): string {
  const tooClose = blockers.find(blocker => blocker.reason === 'too-close');
  if (tooClose?.cityName) return `Too close to ${tooClose.cityName}.`;
  if (blockers.some(blocker => blocker.reason === 'invalid-terrain')) return 'Cities must be founded on land.';
  return 'This location cannot support a city.';
}

/**
 * The worked tiles `normalizeCityWorkClaims(state).state.cities[cityId]` would hold, in the same order, without
 * normalizing every other city (#1934). A city keeps a tile it works only if it wins that tile among every city
 * working it, so only the claims on this city's own tiles are read.
 */
export function normalizeWorkClaimsForCity(state: GameState, cityId: string): HexCoord[] {
  const city = state.cities[cityId];
  if (!city) return [];
  const own: CanonicalWorkedTile[] = [];
  for (const coord of city.workedTiles) {
    const canonical = canonicalizeCityCoord(coord, state.map);
    own.push({ coord: canonical, key: hexKey(canonical) });
  }
  if (own.length === 0) return [];

  const claimsByTile = new Map<string, ClaimCandidate[]>();
  for (const tile of own) claimsByTile.set(tile.key, []);
  for (const claimant of Object.values(state.cities)) {
    for (const coord of claimant.workedTiles) {
      const canonical = canonicalizeCityCoord(coord, state.map);
      const candidates = claimsByTile.get(hexKey(canonical));
      if (candidates) candidates.push({ city: claimant, coord: canonical });
    }
  }

  const allowed = new Set<string>();
  for (const [key, candidates] of claimsByTile) {
    const first = candidates[0];
    if (!first) continue;
    const tileOwner = state.map.tiles[key]?.owner ?? null;
    const eligible = candidates.filter(candidate => candidate.city.owner === tileOwner);
    if (eligible.length === 0) continue;
    const [winner] = eligible
      .slice()
      .sort((left, right) => compareClaimCities(tileOwner, first.coord, state.map, left.city, right.city));
    if (winner?.city.id === city.id) allowed.add(key);
  }

  const seen = new Set<string>();
  const normalized: HexCoord[] = [];
  for (const { coord, key } of own) {
    if (!allowed.has(key) || seen.has(key)) continue;
    seen.add(key);
    normalized.push(coord);
  }
  return normalized;
}

/**
 * The first claim on each worked tile, in city order. With `onlyKeys` the index holds only those tiles' claims (the
 * same claims the full index holds for them), for a caller that looks up a few tiles (#1934).
 */
export function buildCityWorkClaimIndex(state: GameState, onlyKeys?: ReadonlySet<string>): CityWorkClaimIndex {
  const index: CityWorkClaimIndex = {};
  for (const city of Object.values(state.cities)) {
    for (const coord of city.workedTiles) {
      const canonical = canonicalizeCityCoord(coord, state.map);
      const key = hexKey(canonical);
      if (onlyKeys && !onlyKeys.has(key)) continue;
      if (!index[key]) {
        index[key] = { cityId: city.id, civId: city.owner, coord: canonical };
      }
    }
  }
  return index;
}

function compareClaimCities(tileOwner: string | null, tileCoord: HexCoord, map: GameMap, left: City, right: City): number {
  const leftControlsTile = left.owner === tileOwner ? 0 : 1;
  const rightControlsTile = right.owner === tileOwner ? 0 : 1;
  if (leftControlsTile !== rightControlsTile) return leftControlsTile - rightControlsTile;

  const leftDistance = cityDistance(left.position, tileCoord, map);
  const rightDistance = cityDistance(right.position, tileCoord, map);
  if (leftDistance !== rightDistance) return leftDistance - rightDistance;

  return left.id.localeCompare(right.id);
}

interface ClaimCandidate {
  city: City;
  coord: HexCoord;
}

/** A worked tile's canonical coordinate and its key, computed once per normalization (#1934). */
interface CanonicalWorkedTile {
  coord: HexCoord;
  key: string;
}

/** Whether `value` is an object whose `for…in` keys are exactly its own `q` then `r`, both finite numbers. */
function isPlainFiniteCoord(value: unknown): value is HexCoord {
  if (typeof value !== 'object' || value === null) return false;
  let count = 0;
  for (const key in value) {
    if (count > 1 || (count === 0 && key !== 'q') || (count === 1 && key !== 'r')) return false;
    count += 1;
  }
  if (count !== 2 || !Object.hasOwn(value, 'q') || !Object.hasOwn(value, 'r')) return false;
  const coord = value as HexCoord;
  return Number.isFinite(coord.q) && Number.isFinite(coord.r);
}

/**
 * `JSON.stringify(next) === JSON.stringify(previous)`, without building either string when every element of both is a
 * plain `{ q, r }` of finite numbers: then the strings are equal exactly when the lists have the same length and the
 * same numbers. Anything else is decided by the strings themselves.
 */
function sameWorkedTileJson(next: readonly HexCoord[], previous: readonly HexCoord[]): boolean {
  if (next.length === previous.length) {
    let plain = true;
    for (let index = 0; index < next.length; index++) {
      const left = next[index];
      const right = previous[index];
      if (!isPlainFiniteCoord(left) || !isPlainFiniteCoord(right)) {
        plain = false;
        break;
      }
      if (left.q !== right.q || left.r !== right.r) return false;
    }
    if (plain) return true;
  }
  return JSON.stringify(next) === JSON.stringify(previous);
}

export function normalizeCityWorkClaims(state: GameState): CityWorkClaimNormalizationResult {
  const claimsByTile = new Map<string, ClaimCandidate[]>();
  const changedCityIds = new Set<string>();
  // #1934: every city's canonical worked tiles, in `Object.values(state.cities)` order, so the rewrite below does not
  // canonicalize and key each tile a second time.
  const cityList = Object.values(state.cities);
  const canonicalByCity: CanonicalWorkedTile[][] = [];

  for (const city of cityList) {
    const canonicalTiles: CanonicalWorkedTile[] = [];
    for (const coord of city.workedTiles) {
      const canonical = canonicalizeCityCoord(coord, state.map);
      const key = hexKey(canonical);
      canonicalTiles.push({ coord: canonical, key });
      const current = claimsByTile.get(key);
      if (current) current.push({ city, coord: canonical });
      else claimsByTile.set(key, [{ city, coord: canonical }]);
    }
    canonicalByCity.push(canonicalTiles);
  }

  const allowedByCity = new Map<string, Set<string>>();
  for (const [key, candidates] of claimsByTile.entries()) {
    const canonical = requireIndex(candidates, 0).coord;
    const tileOwner = state.map.tiles[key]?.owner ?? null;
    if (candidates.length === 1) {
      // #1934: one claimant, as on almost every tile. It wins if it may work the tile, and its coordinate is the
      // canonical one, so nothing else changes: the general path below gives the same outcome.
      const only = requireIndex(candidates, 0).city;
      if (only.owner !== tileOwner) {
        changedCityIds.add(only.id);
        continue;
      }
      const allowed = allowedByCity.get(only.id) ?? new Set<string>();
      allowed.add(key);
      allowedByCity.set(only.id, allowed);
      continue;
    }
    const eligible = candidates.filter(candidate => candidate.city.owner === tileOwner);

    if (eligible.length === 0) {
      for (const candidate of candidates) {
        changedCityIds.add(candidate.city.id);
      }
      continue;
    }

    const [winner] = eligible
      .slice()
      .sort((left, right) => compareClaimCities(tileOwner, canonical, state.map, left.city, right.city));
    if (!winner) continue;
    const allowed = allowedByCity.get(winner.city.id) ?? new Set<string>();
    allowed.add(key);
    allowedByCity.set(winner.city.id, allowed);
    for (const candidate of candidates) {
      if (candidate.city.id !== winner.city.id || candidate.coord.q !== canonical.q || candidate.coord.r !== canonical.r) {
        changedCityIds.add(candidate.city.id);
      }
    }
  }

  const cities = { ...state.cities };
  for (let cityIndex = 0; cityIndex < cityList.length; cityIndex++) {
    const city = requireIndex(cityList, cityIndex);
    const allowed = allowedByCity.get(city.id);
    const seen = new Set<string>();
    const normalized: HexCoord[] = [];
    for (const { coord, key } of requireIndex(canonicalByCity, cityIndex)) {
      if (!allowed?.has(key) || seen.has(key)) continue;
      seen.add(key);
      normalized.push(coord);
    }
    if (!sameWorkedTileJson(normalized, city.workedTiles)) {
      cities[city.id] = { ...city, workedTiles: normalized };
      changedCityIds.add(city.id);
    }
  }

  return { state: { ...state, cities }, changedCityIds: Array.from(changedCityIds) };
}

/** Whether any city, of any owner, is centred on this tile. */
export function isCityCenterTile(state: GameState, coord: HexCoord): boolean {
  const key = hexKey(coord);
  return Object.values(state.cities).some(city => hexKey(city.position) === key);
}
