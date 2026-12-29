import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { City, GameMap, GameState, HexCoord } from '@/core/types';
import { canonicalizeCityCoord, cityDistance } from '@/domain/cities/city-coords.queries';
import { normalizeCityWorkClaims } from '@/domain/cities/work-claims.commands';
import { normalizeWorkClaimsForCity } from '@/domain/cities/work-claims.queries';
import { hexKey } from '@/kernel/hex-utils';

/**
 * #1934: `normalizeCityWorkClaims` keys each tile once, takes a shortcut for a tile one city claims and compares the
 * worked lists without building JSON when it can. This is the implementation before that change, verbatim, and every
 * case below must give the same cities (same values, same key order, same objects for unchanged cities) and the same
 * changed-city list in the same order.
 */
function referenceNormalize(state: GameState): { state: GameState; changedCityIds: string[] } {
  const compare = (tileOwner: string | null, tileCoord: HexCoord, map: GameMap, left: City, right: City): number => {
    const leftControlsTile = left.owner === tileOwner ? 0 : 1;
    const rightControlsTile = right.owner === tileOwner ? 0 : 1;
    if (leftControlsTile !== rightControlsTile) return leftControlsTile - rightControlsTile;
    const leftDistance = cityDistance(left.position, tileCoord, map);
    const rightDistance = cityDistance(right.position, tileCoord, map);
    if (leftDistance !== rightDistance) return leftDistance - rightDistance;
    return left.id.localeCompare(right.id);
  };
  const claimsByTile = new Map<string, Array<{ city: City; coord: HexCoord }>>();
  const changedCityIds = new Set<string>();
  for (const city of Object.values(state.cities)) {
    for (const coord of city.workedTiles ?? []) {
      const canonical = canonicalizeCityCoord(coord, state.map);
      const key = hexKey(canonical);
      const current = claimsByTile.get(key) ?? [];
      current.push({ city, coord: canonical });
      claimsByTile.set(key, current);
    }
  }
  const allowedByCity = new Map<string, Set<string>>();
  for (const [key, candidates] of claimsByTile.entries()) {
    const canonical = fixtureValue(candidates[0]).coord;
    const tileOwner = state.map.tiles[key]?.owner ?? null;
    const eligible = candidates.filter(candidate => candidate.city.owner === tileOwner);
    if (eligible.length === 0) {
      for (const candidate of candidates) changedCityIds.add(candidate.city.id);
      continue;
    }
    const [winner] = eligible.slice().sort((left, right) => compare(tileOwner, canonical, state.map, left.city, right.city));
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
  for (const city of Object.values(state.cities)) {
    const allowed = allowedByCity.get(city.id) ?? new Set<string>();
    const seen = new Set<string>();
    const normalized = (city.workedTiles ?? [])
      .map(coord => canonicalizeCityCoord(coord, state.map))
      .filter(coord => {
        const key = hexKey(coord);
        if (!allowed.has(key) || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    if (JSON.stringify(normalized) !== JSON.stringify(city.workedTiles ?? [])) {
      cities[city.id] = { ...city, workedTiles: normalized };
      changedCityIds.add(city.id);
    }
  }
  return { state: { ...state, cities }, changedCityIds: Array.from(changedCityIds) };
}

const WIDTH = 12;
const HEIGHT = 8;

function buildState(seed: number, wraps: boolean): GameState {
  // A deterministic walk over the seed, never Math.random.
  let x = seed * 7919 + 13;
  const next = (n: number) => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x % n;
  };
  const owners = ['a', 'b', 'c'];
  const tiles: Record<string, { coord: HexCoord; owner: string | null }> = {};
  for (let r = 0; r < HEIGHT; r++) {
    for (let q = 0; q < WIDTH; q++) tiles[`${q},${r}`] = { coord: { q, r }, owner: next(5) === 0 ? null : owners[next(3)]! };
  }
  const cities: Record<string, City> = {};
  const cityCount = 2 + next(5);
  for (let index = 0; index < cityCount; index++) {
    const position = { q: next(WIDTH), r: next(HEIGHT) };
    const workedTiles: HexCoord[] = [];
    const count = next(6);
    for (let tile = 0; tile < count; tile++) {
      const r = next(HEIGHT);
      // Off-map columns exercise wrapping; odd shapes exercise the JSON comparison.
      const q = next(WIDTH + 4) - 2;
      const shape = next(8);
      if (shape === 0) workedTiles.push({ r, q } as HexCoord);
      else if (shape === 1) workedTiles.push({ q, r, extra: 1 } as unknown as HexCoord);
      else workedTiles.push({ q, r });
    }
    if (count > 0 && next(4) === 0) workedTiles.push({ ...workedTiles[0]! });
    const id = `city-${index}`;
    cities[id] = { id, owner: owners[next(3)]!, position, workedTiles } as unknown as City;
  }
  return {
    cities,
    map: { width: WIDTH, height: HEIGHT, wrapsHorizontally: wraps, tiles, rivers: [] },
  } as unknown as GameState;
}

describe('normalizeCityWorkClaims matches its previous implementation (#1934)', () => {
  for (const wraps of [false, true]) {
    it(`gives the same cities and changed list on ${wraps ? 'wrapping' : 'flat'} maps`, () => {
      let changedCases = 0;
      for (let seed = 0; seed < 400; seed++) {
        const state = buildState(seed, wraps);
        const want = referenceNormalize(state);
        const got = normalizeCityWorkClaims(state);
        expect(got.changedCityIds).toEqual(want.changedCityIds);
        expect(JSON.stringify(got.state.cities)).toBe(JSON.stringify(want.state.cities));
        for (const id of Object.keys(state.cities)) {
          if (want.state.cities[id] === state.cities[id]) expect(got.state.cities[id]).toBe(state.cities[id]);
          else expect(got.state.cities[id]).not.toBe(state.cities[id]);
        }
        // One city settled on its own gets the tiles the whole-state pass leaves it.
        for (const id of Object.keys(state.cities)) {
          expect(JSON.stringify(normalizeWorkClaimsForCity(state, id))).toBe(JSON.stringify(want.state.cities[id]!.workedTiles));
        }
        if (want.changedCityIds.length > 0) changedCases += 1;
      }
      // Both kinds of case are exercised.
      expect(changedCases).toBeGreaterThan(20);
      expect(changedCases).toBeLessThan(400);
    });
  }

  it('keeps an already normalized city as the same object', () => {
    const state = buildState(3, false);
    const once = normalizeCityWorkClaims(state).state;
    const twice = normalizeCityWorkClaims(once);
    expect(twice.changedCityIds).toEqual([]);
    for (const id of Object.keys(once.cities)) expect(twice.state.cities[id]).toBe(once.cities[id]);
  });
});
