import { workingStateOf } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { describe, expect, it } from 'vitest';
import type { CityFocus, GameState, HexCoord } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { normalizeCityWorkAfterTerritoryChange } from '@/domain/cities/city-work.commands';
import { projectWorkedCity } from '@/domain/cities/city-work.queries';
import { hexKey } from '@/kernel/hex-utils';

/**
 * #1934: a city's yield projection settles its worked tiles against the other cities' claims for that one city
 * (`projectWorkedCity`) instead of normalizing every city. It must give exactly the city the whole-state path gives,
 * on crowded maps where cities overlap, tiles change hands and cities of several owners work the same tiles.
 */
const FOCI: CityFocus[] = ['food', 'production', 'gold', 'science', 'balanced', 'custom'];

function crowdedState(base: GameState, seed: number): GameState {
  const state = workingStateOf(base);
  // A deterministic walk over the seed, never Math.random.
  let x = seed * 2654435 + 97;
  const next = (n: number) => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x % n;
  };
  const owners = Object.keys(state.civilizations);
  const cityIds: string[] = [];
  const count = 3 + next(5);
  for (let index = 0; index < count; index++) {
    const owner = owners[next(owners.length)]!;
    const position = { q: 8 + next(8), r: 8 + next(8) };
    const city = foundCity(owner, position, state.map, state.idCounters);
    state.cities[city.id] = { ...city, population: 1 + next(7), focus: FOCI[next(FOCI.length)]! };
    if (state.civilizations[owner]) owned(state.civilizations, owner).cities.push(city.id);
    for (const coord of city.ownedTiles) {
      const tile = owned(state, 'map').tiles[hexKey(coord)];
      if (tile && next(3) > 0) tile.owner = owner;
    }
    cityIds.push(city.id);
  }
  // Each city works some of its own tiles and, now and then, a neighbour's.
  for (const id of cityIds) {
    const city = state.cities[id]!;
    const pool: HexCoord[] = [...city.ownedTiles];
    const other = state.cities[cityIds[next(cityIds.length)]!]!;
    pool.push(...other.ownedTiles.slice(0, 3));
    const worked: HexCoord[] = [];
    const want = next(city.population + 2);
    for (let tile = 0; tile < want && pool.length > 0; tile++) worked.push({ ...pool[next(pool.length)]! });
    state.cities[id] = { ...city, workedTiles: worked };
  }
  return state;
}

describe('projectWorkedCity matches the whole-state normalization (#1934)', () => {
  it('gives the same worked tiles and yields for every city on crowded maps', () => {
    const base = createNewGame(undefined, 'city-work-projection');
    let contested = 0;
    for (let seed = 0; seed < 60; seed++) {
      const state = crowdedState(base, seed);
      for (const id of Object.keys(state.cities)) {
        const want = normalizeCityWorkAfterTerritoryChange(state, id).state.cities[id]!;
        const got = projectWorkedCity(state, id);
        expect(JSON.stringify(got)).toBe(JSON.stringify(want));
        if (want.workedTiles.length < (state.cities[id]!.workedTiles ?? []).length) contested += 1;
      }
    }
    // Claims were genuinely settled against other cities, not only copied through.
    expect(contested).toBeGreaterThan(20);
  });
});
