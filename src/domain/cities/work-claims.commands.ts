import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { canonicalizeCityCoord } from './city-coords.queries';
import { type CanonicalWorkedTile, type ClaimCandidate, compareClaimCities } from './work-claims.queries';

export interface CityWorkClaimNormalizationResult {
  state: GameState;
  changedCityIds: string[];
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
