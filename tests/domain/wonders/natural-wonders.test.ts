import type { WorkingState } from '@/core/working-state';
import type { Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { placeWonders } from '@/domain/wonders/natural-wonder-placement.commands';
import { processWonderDiscovery } from '@/domain/wonders/natural-wonder-discovery.commands';
import { processWonderEffects } from '@/domain/wonders/natural-wonder-effects.turn';
import { getWonderCombatBonus } from '@/domain/wonders/natural-wonder-combat.queries';
import { generateMap, findStartPositions } from '@/engine/worldgen/map-generator';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors, wrappedHexDistance } from '@/kernel/deterministic-hex-plane';
import { calculateCityYields } from '@/domain/cities/city-yields.queries';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameMap, HexTile } from '@/core/types';
import { owned, ownedFirst } from '../../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function makeMap(size: 'small' | 'medium' | 'large') {
  const dims = { small: { w: 30, h: 30 }, medium: { w: 50, h: 50 }, large: { w: 80, h: 80 } };
  const d = dims[size];
  return generateMap(d.w, d.h, `wonder-test-${size}`);
}

function makeGameState(): WorkingState {
  return createNewGame(undefined, 'wonder-game-test');
}

describe('placeWonders', () => {
  it('places up to 5 wonders on a small map', () => {
    const map = makeMap('small');
    const starts = findStartPositions(map, ['civ-0', 'civ-1'], 'procedural', 'small', { seed: 'test' });
    const placed = placeWonders(map, starts, 'small', 'wonder-seed');
    expect(placed.length).toBeLessThanOrEqual(5);
    expect(placed.length).toBeGreaterThan(0);
  });

  it('places up to 8 wonders on a medium map', () => {
    const map = makeMap('medium');
    const starts = findStartPositions(map, ['civ-0', 'civ-1', 'civ-2'], 'procedural', 'medium', { seed: 'test' });
    const placed = placeWonders(map, starts, 'medium', 'wonder-seed');
    expect(placed.length).toBeLessThanOrEqual(8);
    expect(placed.length).toBeGreaterThan(0);
  });

  it('places up to 15 wonders on a large map', () => {
    const map = makeMap('large');
    const starts = findStartPositions(map, ['civ-0', 'civ-1', 'civ-2', 'civ-3'], 'procedural', 'large', { seed: 'test' });
    const placed = placeWonders(map, starts, 'large', 'wonder-seed');
    expect(placed.length).toBeLessThanOrEqual(15);
    expect(placed.length).toBeGreaterThan(0);
  });

  it('enforces minimum 8-hex distance between wonders, measured across the wrap seam', () => {
    const map = makeMap('large');
    const starts = findStartPositions(map, ['civ-0', 'civ-1'], 'procedural', 'large', { seed: 'test' });
    placeWonders(map, starts, 'large', 'wonder-dist-test');
    const wonderTiles = Object.values(map.tiles).filter(t => t.wonder !== null);
    for (let i = 0; i < wonderTiles.length; i++) {
      for (let j = i + 1; j < wonderTiles.length; j++) {
        expect(wrappedHexDistance(fixtureValue(wonderTiles[i]).coord, fixtureValue(wonderTiles[j]).coord, map.width)).toBeGreaterThanOrEqual(8);
      }
    }
  });

  it('enforces minimum 6-hex distance from start positions, measured across the wrap seam', () => {
    const map = makeMap('medium');
    const starts = findStartPositions(map, ['civ-0', 'civ-1', 'civ-2'], 'procedural', 'medium', { seed: 'test' });
    placeWonders(map, starts, 'medium', 'wonder-start-test');
    const wonderTiles = Object.values(map.tiles).filter(t => t.wonder !== null);
    for (const wt of wonderTiles) {
      for (const sp of starts) {
        expect(wrappedHexDistance(wt.coord, sp, map.width)).toBeGreaterThanOrEqual(6);
      }
    }
  });

  it('replaces tile resource when placing a wonder', () => {
    const map = makeMap('medium');
    const starts = findStartPositions(map, ['civ-0', 'civ-1'], 'procedural', 'medium', { seed: 'test' });
    placeWonders(map, starts, 'medium', 'wonder-resource-test');
    const wonderTiles = Object.values(map.tiles).filter(t => t.wonder !== null);
    for (const wt of wonderTiles) {
      expect(wt.resource).toBeNull();
    }
  });
});

describe('placeWonders across the horizontal wrap seam', () => {
  /**
   * Every generator ships `wrapsHorizontally: true`, so the ≥6/≥8 spacing rules
   * must be measured with the wrapped distance. Only two wonders accept hills
   * and none accept grassland, so a grassland map with exactly one hills tile
   * makes placement deterministic.
   */
  function makeSeamMap(hillsCoord: { q: number; r: number }): Draft<GameMap> {
    const width = 12;
    const height = 5;
    const tiles: Draft<Record<string, HexTile>> = {};
    for (let q = 0; q < width; q++) {
      for (let r = 0; r < height; r++) {
        tiles[hexKey({ q, r })] = {
          coord: { q, r },
          terrain: 'grassland',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: null,
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        };
      }
    }
    tiles[hexKey(hillsCoord)] = { ...tiles[hexKey(hillsCoord)]!, terrain: 'hills' };
    return { width, height, tiles, wrapsHorizontally: true, rivers: [] };
  }

  const START: { q: number; r: number } = { q: 1, r: 3 };

  it('never places a wonder within 6 seam tiles of a start position across the seam', () => {
    // Hills at q=10: raw distance 9 (passes the seam-blind check) but wrapped
    // distance min(9, 12 - 9) = 3 from the start at q=1.
    const map = makeSeamMap({ q: 10, r: 3 });
    placeWonders(map, [START], 'small', 'wonder-seam-start');
    expect(fixtureValue(map.tiles['10,3']).wonder).toBeNull();
  });

  it('still places a wonder on a hills tile exactly 6 seam tiles from the start', () => {
    // Hills at q=7: wrapped distance 6 from the start at q=1 — the boundary case stays legal.
    const map = makeSeamMap({ q: 7, r: 3 });
    placeWonders(map, [START], 'small', 'wonder-seam-compliant');
    expect(fixtureValue(map.tiles['7,3']).wonder).toMatch(/\S/);
  });

  it('keeps every placed wonder at least 6 seam tiles from every start position', () => {
    const map = makeSeamMap({ q: 7, r: 3 });
    placeWonders(map, [START], 'small', 'wonder-seam-invariant');
    for (const tile of Object.values(map.tiles)) {
      if (tile.wonder === null) continue;
      expect(wrappedHexDistance(tile.coord, START, map.width)).toBeGreaterThanOrEqual(6);
    }
  });
});

describe('processWonderDiscovery', () => {
  it('grants discovery bonus to first discoverer', () => {
    const state = makeGameState();
    processWonderDiscovery(state, 'player', 'crystal_caverns');
    expect(state.discoveredWonders['crystal_caverns']).toBe('player');
    expect(state.wonderDiscoverers['crystal_caverns']).toContain('player');
    // Crystal Caverns gives +50 gold
    expect(fixtureValue(state.civilizations.player).gold).toBe(50);
  });

  it('does not grant bonus to second discoverer', () => {
    const state = makeGameState();
    processWonderDiscovery(state, 'player', 'crystal_caverns');
    const goldAfterFirst = fixtureValue(state.civilizations.player).gold;

    processWonderDiscovery(state, 'ai-1', 'crystal_caverns');
    expect(state.discoveredWonders['crystal_caverns']).toBe('player');
    expect(state.wonderDiscoverers['crystal_caverns']).toContain('ai-1');
    expect(fixtureValue(state.civilizations['ai-1']).gold).toBe(0);
    expect(fixtureValue(state.civilizations.player).gold).toBe(goldAfterFirst);
  });

  it('records discoverer in wonderDiscoverers', () => {
    const state = makeGameState();
    processWonderDiscovery(state, 'player', 'aurora_fields');
    processWonderDiscovery(state, 'ai-1', 'aurora_fields');
    expect(state.wonderDiscoverers['aurora_fields']).toEqual(['player', 'ai-1']);
  });

  it('records natural wonder discoveries into legendary wonder history', () => {
    const state = makeGameState();

    processWonderDiscovery(state, 'player', 'crystal_caverns');

    expect(state.legendaryWonderHistory?.discoveredSites).toContainEqual(
      expect.objectContaining({
        civId: 'player',
        siteId: 'crystal_caverns',
        siteType: 'natural-wonder',
      }),
    );
  });

  it('science bonus falls back to gold when no active research', () => {
    const state = makeGameState();
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
    processWonderDiscovery(state, 'player', 'aurora_fields'); // +40 science -> gold fallback
    expect(fixtureValue(state.civilizations.player).gold).toBe(40);
  });

  it('spain receives increased wonder discovery rewards', () => {
    const state = makeGameState();
    owned(state.civilizations, 'player').civType = 'spain';
    processWonderDiscovery(state, 'player', 'crystal_caverns');
    expect(fixtureValue(state.civilizations.player).gold).toBe(63);
  });

  it('sanitizes non-finite civ gold when granting a wonder discovery gold bonus', () => {
    const state = makeGameState();
    owned(state.civilizations, 'player').gold = Number.NaN;
    processWonderDiscovery(state, 'player', 'crystal_caverns');
    expect(fixtureValue(state.civilizations.player).gold).toBe(50);
  });
});

describe('Wonder yields in calculateCityYields', () => {
  it('includes wonder yields for owned wonder tiles', () => {
    const state = makeGameState();
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, mkC());
    state.cities[city.id] = city;

    // Place a wonder on one of the city's owned tiles
    const ownedTile = fixtureValue(owned(state, 'map').tiles[hexKey(fixtureValue(city.ownedTiles[0]))]);
    ownedTile.wonder = 'crystal_caverns'; // +0F/+1P/+3G/+0S
    city.workedTiles = [ownedTile.coord];

    const yields = calculateCityYields(city, state.map);
    expect(yields.gold).toBeGreaterThanOrEqual(3);
  });
});

describe('Wonder Effects', () => {
  it('healing effect adds HP to units on wonder tile (capped at 100)', () => {
    const state = makeGameState();
    const forestTile = Object.values(owned(state, 'map').tiles).find(t => t.terrain === 'forest')!;
    forestTile.wonder = 'ancient_forest';

    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = forestTile.coord;
    unit.health = 70;

    processWonderEffects(state, () => 0.5);
    expect(state.units[unit.id]!.health).toBe(80);
  });

  it('healing does not exceed 100 HP', () => {
    const state = makeGameState();
    const forestTile = Object.values(owned(state, 'map').tiles).find(t => t.terrain === 'forest')!;
    forestTile.wonder = 'ancient_forest';

    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = forestTile.coord;
    unit.health = 95;

    processWonderEffects(state, () => 0.5);
    expect(state.units[unit.id]!.health).toBe(100);
  });

  it('healing skips embarked cargo and based aircraft on a wonder tile', () => {
    const state = makeGameState();
    const forestTile = Object.values(owned(state, 'map').tiles).find(t => t.terrain === 'forest')!;
    forestTile.wonder = 'ancient_forest';

    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = forestTile.coord;
    unit.health = 50;
    unit.transportId = 'ship-1';
    processWonderEffects(state, () => 0.5);
    expect(state.units[unit.id]!.health).toBe(50);

    delete owned(state.units, unit.id).transportId;
    owned(state.units, unit.id).airBase = { kind: 'city', cityId: 'c1' };
    processWonderEffects(state, () => 0.5);
    expect(state.units[unit.id]!.health).toBe(50);

    delete owned(state.units, unit.id).airBase;
    owned(state.civilizations, 'player').isEliminated = true;
    processWonderEffects(state, () => 0.5);
    expect(state.units[unit.id]!.health).toBe(50);
  });

  it('eruption effect can destroy adjacent improvements', () => {
    const state = makeGameState();
    const volcanicTile = Object.values(owned(state, 'map').tiles).find(t => t.terrain === 'volcanic');
    if (!volcanicTile) throw new Error('fixture precondition failed: volcanicTile');

    volcanicTile.wonder = 'great_volcano';

    // Set up an improvement on an adjacent tile
    const neighbors = hexNeighbors(volcanicTile.coord);
    for (const n of neighbors) {
      const nTile = owned(state, 'map').tiles[hexKey(n)];
      if (nTile && nTile.terrain !== 'ocean' && nTile.terrain !== 'mountain') {
        nTile.improvement = 'farm';
        nTile.improvementTurnsLeft = 0;
        break;
      }
    }

    const eruptions = processWonderEffects(state, () => 0.01); // Always erupts (< 0.05)

    expect(eruptions.length).toBeGreaterThan(0);
    expect(fixtureValue(eruptions[0]).wonderId).toBe('great_volcano');
    expect(fixtureValue(eruptions[0]).tilesAffected.length).toBeGreaterThan(0);
  });

  it('combat bonus returns correct defense value for wonder tile', () => {
    expect(getWonderCombatBonus('grand_canyon')).toBe(0.30);
    expect(getWonderCombatBonus('dragon_bones')).toBe(0.20);
    expect(getWonderCombatBonus('crystal_caverns')).toBe(0);
    expect(getWonderCombatBonus(null)).toBe(0);
  });

  it('processWonderDiscovery ignores unknown or eliminated civs and eruptions clear improvementOwner', () => {
    const state = makeGameState();
    expect(processWonderDiscovery(state, 'ghost-civ', 'crystal_caverns')).toBe(false);
    expect(state.discoveredWonders['crystal_caverns']).toBeUndefined();

    owned(state.civilizations, 'player').isEliminated = true;
    expect(processWonderDiscovery(state, 'player', 'crystal_caverns')).toBe(false);
    expect(state.discoveredWonders['crystal_caverns']).toBeUndefined();

    const volcanicTile = Object.values(owned(state, 'map').tiles).find(t => t.terrain === 'volcanic');
    if (!volcanicTile) throw new Error('fixture precondition failed: volcanicTile');
    volcanicTile.wonder = 'great_volcano';
    let targetKey: string | null = null;
    for (const n of hexNeighbors(volcanicTile.coord)) {
      const nTile = owned(state, 'map').tiles[hexKey(n)];
      if (nTile && nTile.terrain !== 'ocean' && nTile.terrain !== 'mountain') {
        nTile.improvement = 'farm';
        nTile.improvementTurnsLeft = 1;
        nTile.improvementOwner = 'player';
        targetKey = hexKey(n);
        break;
      }
    }
    if (!targetKey) throw new Error('fixture precondition failed: targetKey');
    processWonderEffects(state, () => 0.01);
    expect(fixtureValue(state.map.tiles[targetKey]).improvement).toBe('none');
    expect(fixtureValue(state.map.tiles[targetKey]).improvementOwner).toBeUndefined();

    const prodState = makeGameState();
    const prodTile = Object.values(owned(prodState, 'map').tiles)[0]!;
    prodTile.wonder = 'ancient_forest';
    const baseCity = Object.values(prodState.cities)[0]!;
    prodState.cities['player-wonder-city'] = {
      ...baseCity,
      id: 'player-wonder-city',
      owner: 'player',
      position: prodTile.coord,
      productionProgress: Number.NaN,
    };
    owned(prodState.civilizations, 'player').cities.push('player-wonder-city');
    const discovered = processWonderDiscovery(prodState, 'player', 'ancient_forest');
    expect(discovered).toBe(true);
    expect(Number.isFinite(fixtureValue(prodState.cities['player-wonder-city']).productionProgress)).toBe(true);
    expect(fixtureValue(prodState.cities['player-wonder-city']).productionProgress).toBeGreaterThan(0);
  });
});
