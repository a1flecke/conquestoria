import { requireIndex } from '@/kernel/record-entry';
import type { Result } from '@/kernel/result';
import type {
  GameState,
  HexTile,
  LegendaryWonderResourceScope,
  ResourceType,
} from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { getRoundCivResourcesBucket, mapResourceOutpostKeys } from '@/domain/world';
import { getResourceAccessBenefit, RESOURCE_DEFINITIONS } from './resource-definitions.catalog';
import { findTradeGood } from './trade-goods.catalog';
import { getResourceDefinition, getResourceSourceKindAt, isResourceOutpostSource } from './resource-sources.queries';

/**
 * Returns the set of resource IDs that a civ currently has access to.
 *
 * A civ "has" a resource when ALL of the following are true for some tile in
 * one of their cities' owned territory:
 *   1. The tile has a resource.
 *   2. The civ has researched the tech that reveals that resource.
 *   3. Either:
 *      a. The tile IS the city center (tech alone is sufficient — the city
 *         implicitly exploits its own tile), OR
 *      b. A completed improvement of the required type exists on the tile
 *         (improvementTurnsLeft === 0).
 *
 * #1505 MR08: the per-tile rule now lives in `resource-sources.queries`; this function keeps its
 * own *scope* — access also counts the city center and outposts — so a caller that needs physically
 * worked sources still asks `getActiveResourceSourceCount`.
 *
 * Pure function — reads state only, never mutates.
 */
export function getCivAvailableResources(
  state: GameState,
  civId: string,
): Set<ResourceType> {
  const cacheBucket = getRoundCivResourcesBucket(state);
  const cached = cacheBucket?.get(civId);
  if (cached) return new Set(cached as readonly ResourceType[]);

  const result = new Set<ResourceType>();
  const civ = state.civilizations[civId];
  if (!civ) return result;

  const completedTechs = new Set(civ.techState.completed);
  const mapTiles = state.map.tiles;

  for (const cityId of civ.cities) {
    const city = state.cities[cityId];
    if (!city || city.owner !== civId) continue;

    const cityKey = hexKey(city.position);

    for (const coord of city.ownedTiles) {
      const key = hexKey(coord);
      const tile = mapTiles[key];
      if (!tile?.resource) continue;

      const resourceId = tile.resource as ResourceType;
      if (result.has(resourceId)) continue;

      const def = getResourceDefinition(resourceId);
      if (!def) continue;

      // Tech gate — must have researched the revealing tech.
      if (!completedTechs.has(def.tech)) continue;

      const kind = getResourceSourceKindAt(state, civId, coord, def, {
        cityCenter: key === cityKey,
        allowCityCenter: true,
      });
      if (kind) result.add(resourceId);
    }
  }

  // Pass 2 — resource outpost tiles owned by this civ (outside city territory)
  // Uses the round's cached outpost key list (#1956) so we inspect only outpost tiles instead of all 6,400+ hexes.
  for (const tileKey of mapResourceOutpostKeys(mapTiles)) {
    const tile = requireIndex(mapTiles, tileKey);
    if (
      tile.improvement !== 'resource_outpost' ||
      tile.improvementTurnsLeft !== 0 ||
      tile.owner !== civId ||
      !tile.resource
    ) continue;

    const resourceId = tile.resource as ResourceType;
    if (result.has(resourceId)) continue;

    const def = getResourceDefinition(resourceId);
    if (!def) continue;
    if (isResourceOutpostSource(state, civId, tile, def)) result.add(resourceId);
  }

  // Pass 3 — delivered luxury-service coverage (#1511 MR14). This is access, not stock: it grants
  // the resource's access benefit until expiry and never a worked-tile yield.
  for (const [goodId, coverage] of Object.entries(state.luxuryServiceByCiv?.[civId]?.coverageByGood ?? {})) {
    if (coverage.expiresOnTurn <= state.turn) continue;
    const good = findTradeGood(goodId);
    if (good?.nativeSource?.kind !== 'resource') continue;
    const def = getResourceDefinition(good.nativeSource.resource);
    if (!def || !completedTechs.has(def.tech)) continue;
    result.add(def.id);
  }

  cacheBucket?.set(civId, [...result]);
  return result;
}

/**
 * Counts completed, physically worked resource sources. Unlike civilization
 * resource access, city-center deposits and marketplace purchases do not count.
 */
export function getActiveResourceSourceCount(
  state: GameState,
  civId: string,
  resource: ResourceType,
  scope: { scope: LegendaryWonderResourceScope; cityId?: string },
): number {
  const civ = state.civilizations[civId];
  if (!civ) return 0;

  const definition = RESOURCE_DEFINITIONS.find(candidate => candidate.id === resource);
  if (!definition || !civ.techState.completed.includes(definition.tech)) return 0;

  const cityIds = scope.scope === 'host-city'
    ? scope.cityId ? [scope.cityId] : []
    : civ.cities;
  let count = 0;
  // #1505 MR08: a tile contributes once, even when several cities list it in `ownedTiles` (parent
  // §3.3). Before this, a shared tile was counted once per city, inflating quest source counts.
  const countedCoords = new Set<string>();

  for (const cityId of cityIds) {
    const city = state.cities[cityId];
    if (!city || city.owner !== civId) continue;
    const cityKey = hexKey(city.position);

    for (const coord of city.ownedTiles) {
      const key = hexKey(coord);
      if (countedCoords.has(key)) continue;
      const kind = getResourceSourceKindAt(state, civId, coord, definition, {
        cityCenter: key === cityKey,
        // A physically owned source is a worked improvement — never the city center.
        allowCityCenter: false,
      });
      if (kind === 'city-improvement') {
        countedCoords.add(key);
        count++;
      }
    }
  }

  if (scope.scope === 'host-city') return count;

  const tiles = state.map.tiles;
  for (const tileKey of mapResourceOutpostKeys(tiles)) {
    const tile = requireIndex(tiles, tileKey);
    if (!isResourceOutpostSource(state, civId, tile, definition)) continue;
    if (tile.resource !== resource) continue;
    const key = hexKey(tile.coord);
    if (countedCoords.has(key)) continue;
    countedCoords.add(key);
    count++;
  }

  return count;
}

/**
 * Returns the count of distinct happiness-type luxuries owned by the civ.
 * Empire-wide, non-stacking: owning three silk tiles counts as 1, not 3.
 * Different resources accumulate: silk + wine = 2.
 */
export function getCivHappinessFromResources(
  state: GameState,
  civId: string,
): number {
  const owned = getCivAvailableResources(state, civId);
  let count = 0;

  for (const def of RESOURCE_DEFINITIONS) {
    const benefit = getResourceAccessBenefit(def);
    if (benefit.kind !== 'happiness') continue;
    if (owned.has(def.id as ResourceType)) count += benefit.amount;
  }

  return count;
}

export type OutpostSiteDenial = 'no-resource' | 'improved' | 'claimed' | 'unresearched' | 'city-territory';

/**
 * The one rule for where an Expedition may found an outpost (#1866). `resolveOutpostFounding` asks it about the live
 * tile; the AI asks it about the tile as its civilization remembers it before sending an expedition, so it never
 * walks one to a site it could not claim (an AI expedition stood on unresearched Battery Minerals for 60+ rounds).
 */
export function getOutpostSiteDenial(
  tile: Pick<HexTile, 'resource' | 'improvement' | 'owner'>,
  claimant: { civId: string; completedTechs: readonly string[]; cityTerritoryKeys: ReadonlySet<string> },
  tileKey: string,
): OutpostSiteDenial | null {
  if (!tile.resource) return 'no-resource';
  // An abandoned outpost (no owner: its civilization was eliminated, or an older save lost it to the territory
  // recompute before outposts held their tile) can be re-established; any other improvement blocks.
  const abandonedOutpost = tile.improvement === 'resource_outpost' && !tile.owner;
  if (tile.improvement !== 'none' && !abandonedOutpost) return 'improved';
  // An outpost claims the tile, so it may only go on land nobody else holds: a rival's (or a
  // city-state's) territory is theirs, and claiming it would take the tile and its resource.
  if (tile.owner && tile.owner !== claimant.civId) return 'claimed';
  const def = RESOURCE_DEFINITIONS.find(d => d.id === tile.resource);
  if (!def || !claimant.completedTechs.includes(def.tech)) return 'unresearched';
  if (claimant.cityTerritoryKeys.has(tileKey)) return 'city-territory';
  return null;
}

/** Tiles inside one of this civilization's own cities, where an outpost is never needed. */
export function getCityTerritoryKeys(state: Pick<GameState, 'cities'>, cityIds: readonly string[]): Set<string> {
  return new Set(cityIds.flatMap(cityId => state.cities[cityId]?.ownedTiles.map(hexKey) ?? []));
}

export type OutpostFoundingDenial = OutpostSiteDenial
  | 'unavailable-expedition'
  | 'already-acted'
  | 'unavailable-civ'
  | 'missing-tile';

export interface OutpostFoundingIntent {
  readonly civId: string;
  readonly unitId: string;
}

export function resolveOutpostFounding(
  state: GameState,
  { civId, unitId }: OutpostFoundingIntent,
): Result<{ tile: HexTile; tileKey: string }, OutpostFoundingDenial> {
  const unit = state.units[unitId];
  if (!unit || unit.owner !== civId || unit.type !== 'expedition' || unit.transportId || unit.airBase
    || !Number.isFinite(unit.health) || unit.health <= 0) {
    return { ok: false, reason: 'unavailable-expedition' };
  }
  if (unit.hasActed) return { ok: false, reason: 'already-acted' };
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return { ok: false, reason: 'unavailable-civ' };

  const tileKey = hexKey(unit.position);
  const tile = state.map.tiles[tileKey];
  if (!tile) return { ok: false, reason: 'missing-tile' };
  const reason = getOutpostSiteDenial(tile, {
    civId,
    completedTechs: civ.techState.completed,
    cityTerritoryKeys: getCityTerritoryKeys(state, civ.cities),
  }, tileKey);
  return reason === null ? { ok: true, tile, tileKey } : { ok: false, reason };
}
