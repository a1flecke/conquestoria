import { draftOf, type Draft } from '@/kernel/immutability';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { calculateCityYields } from '@/domain/cities/city-yields.queries';
import { TERRAIN_YIELDS } from '@/domain/world';
import type { GameMap, HexCoord, TerrainType } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { generateMap } from '@/engine/worldgen/map-generator';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { recalculateTerritory } from '@/domain/cities/territory.commands';
import { hexKey } from '@/kernel/hex-utils';
import { calculateWorkedTileYield } from '@/domain/cities/city-work.queries';
import type { GameState } from '@/core/types';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('calculateCityYields', () => {
  let map: Draft<GameMap>;

  function forceTerrain(map: Draft<GameMap>, coord: HexCoord, terrain: TerrainType): HexCoord {
    const key = hexKey(coord);
    map.tiles[key] = {
      ...map.tiles[key],
      coord,
      terrain,
      elevation: terrain === 'hills' ? 'highland' : 'lowland',
      owner: 'player',
      improvement: 'none',
      improvementTurnsLeft: 0,
      hasRiver: false,
      wonder: null,
      resource: null,
    };
    return coord;
  }

  beforeAll(() => {
    map = generateMap(30, 30, 'resource-test');
  });

  it('calculates positive food yield', () => {
    const landTile = Object.values(map.tiles).find(t => t.terrain === 'grassland')!;
    const city = foundCity('p1', landTile.coord, map, mkC());
    const yields = calculateCityYields(city, map);
    expect(yields.food).toBeGreaterThan(0);
  });

  it('calculates yields from owned tiles', () => {
    const landTile = Object.values(map.tiles).find(t => t.terrain === 'grassland')!;
    const city = foundCity('p1', landTile.coord, map, mkC());
    const yields = calculateCityYields(city, map);
    expect(yields.food + yields.production + yields.gold + yields.science).toBeGreaterThan(0);
  });

  it('includes building yields', () => {
    const landTile = Object.values(map.tiles).find(t => t.terrain === 'grassland')!;
    const city = foundCity('p1', landTile.coord, map, mkC());
    const cityWithBuildings = { ...city, buildings: ['granary'] };
    const withoutBuilding = calculateCityYields(city, map);
    const withBuilding = calculateCityYields(cityWithBuildings, map);
    expect(withBuilding.food).toBeGreaterThan(withoutBuilding.food);
  });

  it('does not apply empire-wide national-project yields again in the host city', () => {
    const landTile = Object.values(map.tiles).find(t => t.terrain === 'grassland')!;
    const city = foundCity('p1', landTile.coord, map, mkC());
    const withoutProject = calculateCityYields(city, map);
    const withProject = calculateCityYields(
      { ...city, buildings: ['communal_stores'] },
      map,
    );

    expect(withProject).toEqual(withoutProject);
  });

  it('uses explicit workedTiles instead of the first owned tiles', () => {
    const map = generateMap(30, 30, 'explicit-worked-yields');
    const city = foundCity('player', { q: 15, r: 15 }, map, mkC());
    const grass = forceTerrain(map, { q: 16, r: 15 }, 'grassland');
    const hills = forceTerrain(map, { q: 17, r: 15 }, 'hills');
    const cityWithProductionFocus = { ...city, population: 1, workedTiles: [hills], ownedTiles: [grass, hills] };

    const yields = calculateCityYields(cityWithProductionFocus, map);

    expect(yields.food).toBe(1);
    expect(yields.production).toBe(3);
  });

  it('treats an empty workedTiles array as no assigned citizens', () => {
    const map = generateMap(30, 30, 'empty-worked-yields');
    const city = foundCity('player', { q: 15, r: 15 }, map, mkC());
    const grass = forceTerrain(map, { q: 16, r: 15 }, 'grassland');
    const hills = forceTerrain(map, { q: 17, r: 15 }, 'hills');

    const yields = calculateCityYields({ ...city, population: 2, ownedTiles: [grass, hills], workedTiles: [] }, map);

    expect(yields).toEqual({ food: 1, production: 1, gold: 1, science: 1 });
  });

  it('does not count city center as a worked citizen tile', () => {
    const map = generateMap(30, 30, 'city-center-not-worked');
    const city = foundCity('player', { q: 15, r: 15 }, map, mkC());
    const yields = calculateCityYields({ ...city, population: 1, workedTiles: [city.position] }, map);
    expect(yields).toEqual({ food: 1, production: 1, gold: 1, science: 1 });
  });

  it('counts coast water yields when explicitly worked', () => {
    const map = generateMap(30, 30, 'worked-coast-yields');
    const city = foundCity('player', { q: 15, r: 15 }, map, mkC());
    const coast = forceTerrain(map, { q: 16, r: 15 }, 'coast');
    const yields = calculateCityYields({ ...city, population: 1, ownedTiles: [coast], workedTiles: [coast] }, map);
    expect(yields.food).toBe(3);
    expect(yields.gold).toBe(2);
  });

  it('includes completed lumber camp production in city yields', () => {
    const map = generateMap(10, 10, 'lumber-yield');
    const center = { q: 2, r: 2 };
    const worked = { q: 2, r: 3 };
    map.tiles['2,2'] = {
      coord: center, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    map.tiles['2,3'] = {
      coord: worked, terrain: 'forest', elevation: 'lowland', resource: null,
      improvement: 'lumber_camp', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    const city = foundCity('player', center, map, mkC());
    city.population = 1;
    city.workedTiles = [worked];

    const yields = calculateCityYields(city, map);

    expect(yields.production).toBeGreaterThanOrEqual(3);
  });

  it('includes completed watermill food and production in city yields', () => {
    const map = generateMap(10, 10, 'watermill-yield');
    const center = { q: 2, r: 2 };
    const worked = { q: 2, r: 3 };
    map.tiles['2,2'] = {
      coord: center, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    map.tiles['2,3'] = {
      coord: worked, terrain: 'plains', elevation: 'lowland', resource: null,
      improvement: 'watermill', owner: 'player', improvementTurnsLeft: 0, hasRiver: true, wonder: null,
    };
    const city = foundCity('player', center, map, mkC());
    city.population = 1;
    city.workedTiles = [worked];

    const yields = calculateCityYields(city, map);

    expect(yields.food).toBeGreaterThanOrEqual(3);
    expect(yields.production).toBeGreaterThanOrEqual(2);
  });

  it('preserves river gold and completed farm food in live city yields', () => {
    const map = generateMap(10, 10, 'river-farm-live-yield');
    const center = { q: 2, r: 2 };
    const worked = { q: 2, r: 3 };
    map.tiles['2,2'] = {
      coord: center, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    map.tiles['2,3'] = {
      coord: worked, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'farm', owner: 'player', improvementTurnsLeft: 0, hasRiver: true, wonder: null,
    };
    const city = foundCity('player', center, map, mkC());
    city.population = 1;
    city.workedTiles = [worked];

    const riverYield = calculateCityYields(city, map);
    map.tiles['2,3'].hasRiver = false;
    const inlandYield = calculateCityYields(city, map);

    expect(riverYield.gold).toBe(inlandYield.gold + 1);
    expect(riverYield.food).toBe(inlandYield.food + 1);
    expect(riverYield.production).toBe(inlandYield.production);
  });

  it('counts a transferred completed farm only for the new owner after reassignment', () => {
    const state = createNewGame(undefined, 'farm-transfer-yield', 'small');
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'ai-1').cities = [];
    const holder = { ...foundCity('player', { q: 10, r: 10 }, state.map, mkC()), id: 'holder' };
    const challenger = { ...foundCity('ai-1', { q: 13, r: 10 }, state.map, mkC()), id: 'challenger' };
    const overlap = { q: 12, r: 10 };
    owned(state, 'map').tiles[hexKey(overlap)] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey(overlap)])),
      coord: overlap,
      terrain: 'plains',
      owner: 'player',
      improvement: 'farm',
      improvementTurnsLeft: 0,
      hasRiver: false,
      wonder: null,
      resource: null,
    };
    state.cities.holder = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [overlap], workedTiles: [overlap] };
    state.cities.challenger = { ...challenger, population: 6, maturity: 'town', buildings: ['shrine'], ownedTiles: [], workedTiles: [] };
    owned(state.civilizations, 'player').cities = ['holder'];
    owned(state.civilizations, 'ai-1').cities = ['challenger'];

    const result = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true });
    const oldOwnerYields = calculateCityYields(fixtureValue(result.state.cities.holder), result.state.map);
    const newOwnerYields = calculateCityYields(
      { ...fixtureValue(result.state.cities.challenger), population: 1, workedTiles: [overlap] },
      result.state.map,
    );

    expect(fixtureValue(result.state.map.tiles[hexKey(overlap)]).owner).toBe('ai-1');
    expect(fixtureValue(result.state.cities.holder).workedTiles).not.toContainEqual(overlap);
    expect(newOwnerYields.food).toBeGreaterThan(oldOwnerYields.food);
  });
});

describe('building intrinsic yields (no adjacency component)', () => {
  it('library yields exactly 3 science from intrinsic yield alone', () => {
    const map = generateMap(30, 30, 'intrinsic-library');
    const city = foundCity('player', { q: 15, r: 15 }, map, mkC());
    city.buildings = ['library'];
    const baseYields = calculateCityYields({ ...city, buildings: [] }, map);
    const withLibrary = calculateCityYields(city, map);
    expect(withLibrary.science - baseYields.science).toBe(3);
  });

  it('library+temple do NOT produce old adjacency bonus of +2 science', () => {
    const map = generateMap(30, 30, 'no-adjacency-bonus');
    const city = foundCity('player', { q: 15, r: 15 }, map, mkC());
    const baseYields = calculateCityYields({ ...city, buildings: [] }, map);
    const withBoth = calculateCityYields({ ...city, buildings: ['library', 'temple'] }, map);
    const expected = fixtureValue(BUILDINGS['library']).yields.science + fixtureValue(BUILDINGS['temple']).yields.science;
    // No adjacency bonus — total science equals the sum of intrinsic yields exactly
    expect(withBoth.science - baseYields.science).toBe(expected);
  });
});

describe('city center base yields', () => {
  let map: Draft<GameMap>;

  beforeAll(() => {
    map = generateMap(30, 30, 'base-yield-test');
  });

  it('produces at least 1 gold from city center alone', () => {
    // Found a city on a non-coastal, non-river tile to isolate base yield
    const inlandTile = Object.values(map.tiles).find(
      t => t.terrain === 'grassland' && !t.hasRiver,
    )!;
    const city = foundCity('p1', inlandTile.coord, map, mkC());
    // Remove all owned tiles so only city center contributes
    const isolatedCity = { ...city, ownedTiles: [], population: 0 };
    const yields = calculateCityYields(isolatedCity, map);
    expect(yields.gold).toBeGreaterThanOrEqual(1);
  });

  it('produces at least 1 science from city center alone', () => {
    const inlandTile = Object.values(map.tiles).find(
      t => t.terrain === 'grassland' && !t.hasRiver,
    )!;
    const city = foundCity('p1', inlandTile.coord, map, mkC());
    const isolatedCity = { ...city, ownedTiles: [], population: 0 };
    const yields = calculateCityYields(isolatedCity, map);
    expect(yields.science).toBeGreaterThanOrEqual(1);
  });
});

describe('new terrain yields', () => {
  it('jungle yields 2 food', () => {
    expect(fixtureValue(TERRAIN_YIELDS.jungle).food).toBe(2);
  });

  it('swamp yields 1 food', () => {
    expect(fixtureValue(TERRAIN_YIELDS.swamp).food).toBe(1);
  });

  it('volcanic yields 0 food 0 production', () => {
    expect(fixtureValue(TERRAIN_YIELDS.volcanic).food).toBe(0);
    expect(fixtureValue(TERRAIN_YIELDS.volcanic).production).toBe(0);
  });

  it('mountain tile yields 1 production (issue #280)', () => {
    expect(TERRAIN_YIELDS.mountain).toEqual({ food: 0, production: 1, gold: 0, science: 0 });
  });
});

describe('tile-yield consolidation (single source of truth)', () => {
  it('calculateCityYields equals base + calculateWorkedTileYield(s) + building yields', () => {
    const map = generateMap(30, 30, 'consolidation-test');
    const grass = Object.values(map.tiles).find(t => t.terrain === 'grassland' && !t.hasRiver)!.coord;
    const city = foundCity('player', grass, map, mkC());
    const workTile = city.ownedTiles.find(c => hexKey(c) !== hexKey(city.position))!;
    const workKey = hexKey(workTile);
    map.tiles[workKey] = { ...fixtureValue(map.tiles[workKey]), terrain: 'hills', elevation: 'highland', improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null, resource: null };
    const completedTechs = ['irrigation'];
    const testCity = { ...city, population: 1, workedTiles: [workTile], buildings: ['library'] };

    const fakeState = {
      map,
      civilizations: { player: { techState: { completed: completedTechs } } },
    } as unknown as GameState;

    const cityYields = calculateCityYields(testCity, map, undefined, completedTechs);
    const tileYield = calculateWorkedTileYield(fakeState, workTile);
    const buildingYield = fixtureValue(BUILDINGS.library).yields;

    expect(cityYields).toEqual({
      food: 1 + tileYield.food + buildingYield.food,
      production: 1 + tileYield.production + buildingYield.production,
      gold: 1 + tileYield.gold + buildingYield.gold,
      science: 1 + tileYield.science + buildingYield.science,
    });
  });
});

describe('worked-tile resource effects respect population', () => {
  it('a size-1 city with two worked tiles listed (population fell) earns one tile of resource bonus, not two', () => {
    const tiles: Draft<GameMap['tiles']> = {};
    for (let q = 0; q < 10; q++) for (let r = 0; r < 4; r++) {
      tiles[hexKey({ q, r })] = draftOf({ coord: { q, r }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', improvementTurnsLeft: 0, owner: null, hasRiver: false, wonder: null } as GameMap['tiles'][string]);
    }
    const map: Draft<GameMap> = { width: 10, height: 4, tiles, wrapsHorizontally: false, rivers: [] };
    for (const q of [2, 3]) {
      map.tiles[hexKey({ q, r: 1 })] = { ...fixtureValue(map.tiles[hexKey({ q, r: 1 })]), terrain: 'hills', resource: 'salt', improvement: 'mine', improvementTurnsLeft: 0 };
    }
    const city = { id: 'c', owner: 'p', position: { q: 1, r: 1 }, population: 1, workedTiles: [{ q: 2, r: 1 }, { q: 3, r: 1 }], ownedTiles: [{ q: 1, r: 1 }, { q: 2, r: 1 }, { q: 3, r: 1 }], buildings: [] } as unknown as Parameters<typeof calculateCityYields>[0];
    const overListed = calculateCityYields(city, map, undefined, ['pottery']);
    const oneTile = calculateCityYields({ ...city, workedTiles: [{ q: 2, r: 1 }] }, map, undefined, ['pottery']);
    const twoTiles = calculateCityYields({ ...city, population: 2 }, map, undefined, ['pottery']);
    expect(twoTiles.gold).toBeGreaterThan(oneTile.gold); // control: the second salt tile is worth gold when worked
    expect(overListed).toEqual(oneTile);
  });
});
