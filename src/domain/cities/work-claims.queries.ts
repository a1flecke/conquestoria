import type { GameState } from '@/core/types';
import type { GameMap } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { canonicalizeCityCoord, cityDistance } from './city-coords.queries';
import type { City } from './city.types';

export interface TileWorkClaim {
  cityId: string;
  civId: string;
  coord: HexCoord;
}

export type CityWorkClaimIndex = Record<string, TileWorkClaim>;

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

export function compareClaimCities(tileOwner: string | null, tileCoord: HexCoord, map: GameMap, left: City, right: City): number {
  const leftControlsTile = left.owner === tileOwner ? 0 : 1;
  const rightControlsTile = right.owner === tileOwner ? 0 : 1;
  if (leftControlsTile !== rightControlsTile) return leftControlsTile - rightControlsTile;

  const leftDistance = cityDistance(left.position, tileCoord, map);
  const rightDistance = cityDistance(right.position, tileCoord, map);
  if (leftDistance !== rightDistance) return leftDistance - rightDistance;

  return left.id.localeCompare(right.id);
}

export interface ClaimCandidate {
  city: City;
  coord: HexCoord;
}

/** A worked tile's canonical coordinate and its key, computed once per normalization (#1934). */
export interface CanonicalWorkedTile {
  coord: HexCoord;
  key: string;
}

/** Whether any city, of any owner, is centred on this tile. */
export function isCityCenterTile(state: GameState, coord: HexCoord): boolean {
  const key = hexKey(coord);
  return Object.values(state.cities).some(city => hexKey(city.position) === key);
}
