import type { WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { City, GameState, TerrainType } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { buildCityWorkClaimIndex } from '@/domain/cities/work-claims.queries';
import { buildTerritoryTileFlippedEvents, recalculateTerritory, type TerritoryResolution } from '@/domain/cities/territory.commands';
import {
  calculateCityPressureForTile,
  canClaimTile,
  getCulturalTerritoryRadius,
  TERRITORY_PRESSURE_BALANCE,
} from '@/domain/cities/territory-claims.queries';
import { canonicalizeCityCoord, cityDistance } from '@/domain/cities/city-coords.queries';
import { cleanupTerritoryFrontiers, processTerritoryFrontiers } from '@/domain/cities/territory-frontiers.turn';
import { formatCityFoundingBlockerMessage } from '@/domain/cities/founding-site.view';
import { getCityFoundingBlockers } from '@/domain/cities/founding-site.queries';
import { normalizeCityWorkClaims } from '@/domain/cities/work-claims.commands';
import { isCityCenterTerrain, MIN_CITY_CENTER_DISTANCE } from '@/domain/world/city-sites.queries';
import { WONDER_DEFINITIONS } from '@/domain/world/natural-wonders.catalog';
import { owned, ownedAll } from '../../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function addCity(state: WorkingState, owner: string, q: number, r: number): Draft<City> {
  const city = foundCity(owner, { q, r }, state.map, state.idCounters);
  state.cities[city.id] = city;
  if (state.civilizations[owner]) owned(state.civilizations, owner).cities.push(city.id);
  return city;
}

describe('city founding territory rules', () => {
  it('keeps the strongest friendly claim through founding, turn and reload in either city order', () => {
    const state = createNewGame(undefined, 'overlapping-friendly-claims');
    state.cities = {};
    const weak = addCity(state, 'player', 10, 10);
    const strong = addCity(state, 'player', 14, 10);
    weak.population = 5;
    strong.population = 10;
    const tile = fixtureValue(owned(state, 'map').tiles['12,10']);
    tile.terrain = 'grassland';
    tile.owner = 'player';
    expect(calculateCityPressureForTile(state, strong, tile.coord))
      .toBeGreaterThan(calculateCityPressureForTile(state, weak, tile.coord));
    for (const order of [[weak, strong], [strong, weak]]) {
      state.cities = Object.fromEntries(order.map(city => [city.id, city]));
      for (const reason of ['founding', 'turn', 'load'] as const) {
        const { cities } = recalculateTerritory(state, {
          reason, preserveForeignHolders: reason === 'founding', preserveCurrentHolderOnTie: true,
        }).state;
        expect(fixtureValue(cities[strong.id]).ownedTiles).toContainEqual(tile.coord);
        expect(fixtureValue(cities[weak.id]).ownedTiles).not.toContainEqual(tile.coord);
      }
    }
  });

  it('uses a four-hex minimum city-center distance', () => {
    expect(MIN_CITY_CENTER_DISTANCE).toBe(4);
  });

  it('blocks founding within three hexes of an owned city', () => {
    const state = createNewGame(undefined, 'city-spacing-owned');
    addCity(state, 'player', 10, 10);
    const blockers = getCityFoundingBlockers(state, { q: 13, r: 10 });
    expect(blockers).toContainEqual(expect.objectContaining({ reason: 'too-close', distance: 3 }));
  });

  it('blocks founding within three hexes of a foreign city', () => {
    const state = createNewGame(undefined, 'city-spacing-foreign');
    addCity(state, 'ai-1', 10, 10);
    const blockers = getCityFoundingBlockers(state, { q: 13, r: 10 });
    expect(blockers).toContainEqual(expect.objectContaining({ reason: 'too-close', distance: 3 }));
  });

  it('allows founding at distance four', () => {
    const state = createNewGame(undefined, 'city-spacing-four');
    addCity(state, 'player', 10, 10);
    const blockers = getCityFoundingBlockers(state, { q: 14, r: 10 });
    expect(blockers.find(blocker => blocker.reason === 'too-close')).toBeUndefined();
  });

  it('uses wrapped distance across the map edge', () => {
    const state = createNewGame(undefined, 'city-spacing-wrap');
    addCity(state, 'player', 0, 5);
    const blockers = getCityFoundingBlockers(state, { q: state.map.width - 2, r: 5 });
    expect(blockers).toContainEqual(expect.objectContaining({ reason: 'too-close', distance: 2 }));
  });

  it('does not block founding when a friendly warrior shares the tile', () => {
    const state = createNewGame(undefined, 'city-found-with-warrior');
    state.units['unit-warrior-test'] = {
      id: 'unit-warrior-test',
      type: 'warrior',
      owner: 'player',
      position: { q: 12, r: 12 },
      movementPointsLeft: 2,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    owned(state, 'map').tiles['12,12'] = { ...draftOf(fixtureValue(state.map.tiles['12,12'])), terrain: 'grassland' };

    const blockers = getCityFoundingBlockers(state, { q: 12, r: 12 });

    // Only distance blockers (from pre-existing AI start cities) are acceptable — no terrain or unit blockers.
    expect(blockers.filter(b => b.reason !== 'too-close')).toHaveLength(0);
  });

  it('does not block founding when settler and warrior share the same tile (turn-1 scenario)', () => {
    const state = createNewGame(undefined, 'city-found-any-unit');
    state.units['unit-a'] = {
      id: 'unit-a', type: 'settler', owner: 'player',
      position: { q: 5, r: 5 }, movementPointsLeft: 2,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    state.units['unit-b'] = {
      id: 'unit-b', type: 'warrior', owner: 'player',
      position: { q: 5, r: 5 }, movementPointsLeft: 2,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    owned(state, 'map').tiles['5,5'] = { ...draftOf(fixtureValue(state.map.tiles['5,5'])), terrain: 'grassland' };

    const blockers = getCityFoundingBlockers(state, { q: 5, r: 5 });

    // Only distance blockers acceptable — units must never block founding.
    expect(blockers.filter(b => b.reason !== 'too-close')).toHaveLength(0);
  });

  it('formats player-facing founding blocker messages', () => {
    expect(formatCityFoundingBlockerMessage([
      { reason: 'too-close', cityName: 'Ephyra', distance: 2 },
    ])).toBe('Too close to Ephyra.');
    expect(formatCityFoundingBlockerMessage([{ reason: 'invalid-terrain' }])).toBe('Cities must be founded on land.');
  });

  it('recalculates a founded city to radius 2 — claims mountains but not ocean', () => {
    const state = createNewGame(undefined, 'territory-radius-2');
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    const city = foundCity('player', { q: 10, r: 10 }, state.map, mkC());
    city.id = 'city-player';
    state.cities[city.id] = { ...city, ownedTiles: [] };
    owned(state.civilizations, 'player').cities = [city.id];
    owned(state, 'map').tiles['10,10'] = { ...draftOf(fixtureValue(state.map.tiles['10,10'])), terrain: 'grassland', owner: null };
    owned(state, 'map').tiles['10,12'] = { ...draftOf(fixtureValue(state.map.tiles['10,12'])), terrain: 'grassland', owner: null };
    owned(state, 'map').tiles['11,10'] = { ...draftOf(fixtureValue(state.map.tiles['11,10'])), terrain: 'mountain', owner: null };
    owned(state, 'map').tiles['12,10'] = { ...draftOf(fixtureValue(state.map.tiles['12,10'])), terrain: 'ocean', owner: null };

    const result = recalculateTerritory(state, { reason: 'founding', preserveForeignHolders: true });
    const ownedKeys = fixtureValue(result.state.cities[city.id]).ownedTiles.map(hexKey);

    expect(ownedKeys).toContain('10,10');
    expect(ownedKeys).toContain('10,12');
    expect(ownedKeys).toContain('11,10');   // mountain is now claimable
    expect(ownedKeys).not.toContain('12,10'); // ocean still excluded
    for (const key of ownedKeys) {
      expect(result.state.map.tiles[key]?.owner).toBe('player');
    }
  });

  // MR10: eternal_storm (an ocean-terrain natural wonder) could never be claimed at all
  // under the blanket ocean exclusion — its +3 science was unearnable. A tile bearing a
  // natural wonder must be claimable regardless of terrain.
  it('claims an ocean tile bearing a natural wonder despite the normal ocean exclusion', () => {
    const state = createNewGame(undefined, 'territory-ocean-wonder');
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    const city = foundCity('player', { q: 10, r: 10 }, state.map, mkC());
    city.id = 'city-player';
    state.cities[city.id] = { ...city, ownedTiles: [] };
    owned(state.civilizations, 'player').cities = [city.id];
    owned(state, 'map').tiles['10,10'] = { ...draftOf(fixtureValue(state.map.tiles['10,10'])), terrain: 'grassland', owner: null };
    owned(state, 'map').tiles['12,10'] = { ...draftOf(fixtureValue(state.map.tiles['12,10'])), terrain: 'ocean', owner: null, wonder: null };
    owned(state, 'map').tiles['11,10'] = { ...draftOf(fixtureValue(state.map.tiles['11,10'])), terrain: 'ocean', owner: null, wonder: 'eternal_storm' };

    const result = recalculateTerritory(state, { reason: 'founding', preserveForeignHolders: true });
    const ownedKeys = fixtureValue(result.state.cities[city.id]).ownedTiles.map(hexKey);

    expect(ownedKeys).toContain('11,10'); // ocean tile WITH a wonder — claimable
    expect(ownedKeys).not.toContain('12,10'); // plain ocean tile — still excluded
    expect(result.state.map.tiles['11,10']?.owner).toBe('player');
  });

  // MR10 guardrail: every natural wonder's terrain must be claimable once a wonder
  // occupies it, not just the one (eternal_storm) that happened to get caught.
  it('every natural wonder terrain is claimable when a wonder occupies the tile', () => {
    for (const wonder of WONDER_DEFINITIONS) {
      for (const terrain of wonder.validTerrain) {
        const tile = {
          coord: { q: 0, r: 0 },
          terrain,
          elevation: 'lowland' as const,
          resource: null,
          improvement: 'none' as const,
          owner: null,
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: wonder.id,
        };
        expect(canClaimTile(tile), `${wonder.id} on ${terrain} must be claimable once occupied`).toBe(true);
      }
    }
  });

  it('does not steal valid foreign-held tiles during MR1 founding recalculation', () => {
    const state = createNewGame(undefined, 'territory-foreign-holder');
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    const city = foundCity('player', { q: 10, r: 10 }, state.map, mkC());
    city.id = 'city-player';
    state.cities[city.id] = { ...city, ownedTiles: [] };
    owned(state.civilizations, 'player').cities = [city.id];
    owned(state, 'map').tiles['11,10'] = { ...draftOf(fixtureValue(state.map.tiles['11,10'])), terrain: 'grassland', owner: 'ai-1' };

    const result = recalculateTerritory(state, { reason: 'founding', preserveForeignHolders: true });

    expect(fixtureValue(result.state.map.tiles['11,10']).owner).toBe('ai-1');
    expect(fixtureValue(result.state.cities[city.id]).ownedTiles.map(hexKey)).not.toContain('11,10');
  });

  it('returns changed-tile metadata when ownership changes', () => {
    const state = createNewGame(undefined, 'territory-resolution-metadata');
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    const city = foundCity('player', { q: 10, r: 10 }, state.map, mkC());
    city.id = 'city-player';
    state.cities[city.id] = { ...city, ownedTiles: [] };
    owned(state.civilizations, 'player').cities = [city.id];

    const result = recalculateTerritory(state, { reason: 'founding', preserveForeignHolders: true });
    const centerResolution = result.resolutions.find((resolution: TerritoryResolution) => hexKey(resolution.coord) === '10,10');

    expect(centerResolution).toMatchObject({
      previousOwner: null,
      winningCityId: city.id,
      winningCivId: 'player',
      reason: 'founding',
    });
  });

  it('normalizes city work claims after territory loss', () => {
    const state = createNewGame(undefined, 'territory-work-normalize');
    const city = addCity(state, 'player', 10, 10);
    const lost = { q: 11, r: 10 };
    owned(state, 'map').tiles['11,10'] = { ...draftOf(fixtureValue(state.map.tiles['11,10'])), owner: 'ai-1', terrain: 'grassland' };
    state.cities[city.id] = { ...city, ownedTiles: [city.position, lost], workedTiles: [lost] };

    const result = recalculateTerritory(state, { reason: 'load', preserveForeignHolders: true });

    expect(fixtureValue(result.state.cities[city.id]).workedTiles).toEqual([]);
    expect(fixtureValue(result.state.map.tiles['11,10']).owner).toBe('ai-1');
  });

  it('keeps outpost population 3 without culture buildings at radius 2', () => {
    const state = createNewGame(undefined, 'territory-growth-no');
    const city = addCity(state, 'player', 10, 10);
    state.cities[city.id] = { ...city, population: 3, maturity: 'outpost', buildings: [] };

    expect(getCulturalTerritoryRadius(fixtureValue(state.cities[city.id]))).toBe(2);
  });

  it('grows to radius 3 from population, maturity, or culture buildings', () => {
    const state = createNewGame(undefined, 'territory-growth-yes');
    const city = addCity(state, 'player', 10, 10);

    expect(getCulturalTerritoryRadius({ ...city, population: 4 })).toBe(3);
    expect(getCulturalTerritoryRadius({ ...city, maturity: 'town' })).toBe(3);
    expect(getCulturalTerritoryRadius({ ...city, population: 3, buildings: ['shrine'] })).toBe(3);
    expect(getCulturalTerritoryRadius({ ...city, buildings: ['shrine', 'monument'] })).toBe(3);
  });

  it('does not flip an overlap when pressure margin is only one', () => {
    const state = createNewGame(undefined, 'territory-soft-trim-margin-one');
    state.cities = {};
    const holder = addCity(state, 'player', 10, 10);
    const challenger = addCity(state, 'ai-1', 13, 10);
    const overlap = { q: 12, r: 10 };
    owned(state, 'map').tiles[hexKey(overlap)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(overlap)])), terrain: 'grassland', owner: 'player' };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [overlap] };
    state.cities[challenger.id] = { ...challenger, population: 3, maturity: 'outpost', ownedTiles: [] };

    const result = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true });

    expect(fixtureValue(result.state.map.tiles[hexKey(overlap)]).owner).toBe('player');
  });

  it('flips an overlap when rival pressure margin is at least two', () => {
    const state = createNewGame(undefined, 'territory-soft-trim-margin-two');
    state.cities = {};
    const holder = addCity(state, 'player', 10, 10);
    const challenger = addCity(state, 'ai-1', 13, 10);
    const overlap = { q: 12, r: 10 };
    owned(state, 'map').tiles[hexKey(overlap)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(overlap)])), terrain: 'grassland', owner: 'player' };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [overlap] };
    state.cities[challenger.id] = { ...challenger, population: 6, maturity: 'town', buildings: ['shrine'], ownedTiles: [] };

    const result = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true });

    expect(fixtureValue(result.state.map.tiles[hexKey(overlap)]).owner).toBe('ai-1');
  });

  describe('a civilization\'s land stays with its strongest claiming city (#1934)', () => {
    // lh-standard-medium: a camp that evolved into a city-state after the round's territory pass ran a founding
    // recompute, which gave every tile to the first of its civ's cities in iteration order. Loading re-assigns them to
    // the strongest, so a save made then played differently once reloaded.
    function twoCityCiv(seed: string) {
      const state = createNewGame(undefined, seed);
      state.cities = {};
      const weak = addCity(state, 'player', 10, 10);
      const strong = addCity(state, 'player', 14, 10);
      const shared = { q: 12, r: 10 };
      owned(state, 'map').tiles[hexKey(shared)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(shared)])), terrain: 'grassland', owner: 'player' };
      state.cities[weak.id] = { ...weak, population: 1, maturity: 'outpost', ownedTiles: [] };
      state.cities[strong.id] = { ...strong, population: 8, maturity: 'town', ownedTiles: [shared] };
      return { state, weak, strong, shared };
    }
    const holderOf = (state: GameState, coord: { q: number; r: number }) =>
      Object.values(state.cities).filter(city => city.ownedTiles.some(owned => hexKey(owned) === hexKey(coord))).map(city => city.id);

    it('a founding recompute does not move a tile to a weaker city of the same civ', () => {
      const { state, strong, shared } = twoCityCiv('territory-founding-strongest');
      const turn = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true }).state;
      expect(holderOf(turn, shared)).toEqual([strong.id]);
      const founding = recalculateTerritory(turn, { reason: 'founding', preserveForeignHolders: true }).state;
      expect(holderOf(founding, shared)).toEqual([strong.id]);
    });

    it('a tile held against a close rival stays with the holder\'s strongest city', () => {
      const { state, strong, shared } = twoCityCiv('territory-hold-strongest');
      const rival = addCity(state, 'ai-1', 12, 13);
      state.cities[rival.id] = { ...rival, ownedTiles: [] };
      // Make the rival's claim on the shared tile beat the holder's strongest by less than the soft-trim margin.
      const strongPressure = calculateCityPressureForTile(state, state.cities[strong.id]!, shared);
      let population = 1;
      while (calculateCityPressureForTile(state, { ...state.cities[rival.id]!, population }, shared) <= strongPressure) population += 1;
      state.cities[rival.id] = { ...state.cities[rival.id]!, population };
      expect(calculateCityPressureForTile(state, state.cities[rival.id]!, shared) - strongPressure)
        .toBeLessThan(TERRITORY_PRESSURE_BALANCE.softTrimMargin);
      const turn = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true }).state;
      expect(turn.map.tiles[hexKey(shared)]!.owner).toBe('player');
      expect(holderOf(turn, shared)).toEqual([strong.id]);
    });
  });

  describe('#1092 load-time recompute matches live turn attrition', () => {
    it('flips an uncontradicted overlap on load exactly like a live turn recompute would', () => {
      // Same fixture as "flips an overlap when rival pressure margin is at least two"
      // above, but resolved with reason: 'load' + preserveForeignHolders: true (the
      // exact options save-manager.ts passes on every load). Before #1092's fix this
      // combination unconditionally froze the tile to its previous owner regardless of
      // claim strength -- a save/reload determinism violation, since the live 'turn'
      // path (used every other round) lets a strong-enough challenger win. Both cities'
      // ownedTiles here are already self-consistent with tile.owner (no city claims a
      // tile it doesn't hold), so there is nothing to repair.
      const state = createNewGame(undefined, 'territory-load-matches-turn-flip');
      state.cities = {};
      const holder = addCity(state, 'player', 10, 10);
      const challenger = addCity(state, 'ai-1', 13, 10);
      const overlap = { q: 12, r: 10 };
      owned(state, 'map').tiles[hexKey(overlap)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(overlap)])), terrain: 'grassland', owner: 'player' };
      state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [overlap] };
      state.cities[challenger.id] = { ...challenger, population: 6, maturity: 'town', buildings: ['shrine'], ownedTiles: [] };

      const liveTurn = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true });
      const load = recalculateTerritory(state, {
        reason: 'load',
        preserveForeignHolders: true,
        preserveCurrentHolderOnTie: true,
      });

      expect(fixtureValue(load.state.map.tiles[hexKey(overlap)]).owner).toBe('ai-1');
      expect(fixtureValue(load.state.map.tiles[hexKey(overlap)]).owner)
        .toBe(fixtureValue(liveTurn.state.map.tiles[hexKey(overlap)]).owner);
    });

    it('still protects a tile with a genuine persisted contradiction on load', () => {
      // Same overlap and pressure differential as above -- the challenger would
      // normally win it -- but a THIRD city's ownedTiles contradicts the tile's
      // recorded owner (a structurally impossible state live play never produces).
      // The repair path must still win here: protect the previous owner and let
      // normalizeCityWorkClaims (already covered by "normalizes city work claims
      // after territory loss" above) clean up the stale claim.
      const state = createNewGame(undefined, 'territory-load-protects-contradiction');
      state.cities = {};
      const holder = addCity(state, 'player', 10, 10);
      const challenger = addCity(state, 'ai-1', 13, 10);
      const distant = addCity(state, 'ai-2', 20, 20);
      const overlap = { q: 12, r: 10 };
      owned(state, 'map').tiles[hexKey(overlap)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(overlap)])), terrain: 'grassland', owner: 'player' };
      state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [overlap] };
      state.cities[challenger.id] = { ...challenger, population: 6, maturity: 'town', buildings: ['shrine'], ownedTiles: [] };
      // ai-2's own city record contradicts the map: it claims `overlap` as owned/worked
      // despite the tile recording 'player' as owner and ai-2's city being nowhere near it.
      state.cities[distant.id] = { ...distant, ownedTiles: [distant.position, overlap], workedTiles: [overlap] };

      const load = recalculateTerritory(state, {
        reason: 'load',
        preserveForeignHolders: true,
        preserveCurrentHolderOnTie: true,
      });

      expect(fixtureValue(load.state.map.tiles[hexKey(overlap)]).owner).toBe('player');
    });
  });

  it('builds tile-flipped events for completed improvements that transfer owners', () => {
    const state = createNewGame(undefined, 'territory-transfer-event');
    state.cities = {};
    const holder = addCity(state, 'player', 10, 10);
    const challenger = addCity(state, 'ai-1', 13, 10);
    const overlap = { q: 12, r: 10 };
    owned(state, 'map').tiles[hexKey(overlap)] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey(overlap)])),
      terrain: 'grassland',
      owner: 'player',
      improvement: 'farm',
      improvementTurnsLeft: 0,
    };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [overlap] };
    state.cities[challenger.id] = { ...challenger, population: 6, maturity: 'town', buildings: ['shrine'], ownedTiles: [] };

    const result = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true });
    const events = buildTerritoryTileFlippedEvents(state, result.state, result.resolutions);

    expect(events).toEqual([
      expect.objectContaining({
        coord: overlap,
        previousOwner: 'player',
        newOwner: 'ai-1',
        improvement: 'farm',
        constructionCancelled: false,
      }),
    ]);
  });

  it('marks tile-flipped events when in-progress construction is cancelled by a border shift', () => {
    const state = createNewGame(undefined, 'territory-transfer-cancel-event');
    state.cities = {};
    const holder = addCity(state, 'player', 10, 10);
    const challenger = addCity(state, 'ai-1', 13, 10);
    const overlap = { q: 12, r: 10 };
    owned(state, 'map').tiles[hexKey(overlap)] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey(overlap)])),
      terrain: 'grassland',
      owner: 'player',
      improvement: 'farm',
      improvementTurnsLeft: 2,
    };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [overlap] };
    state.cities[challenger.id] = { ...challenger, population: 6, maturity: 'town', buildings: ['shrine'], ownedTiles: [] };

    const result = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true });
    const events = buildTerritoryTileFlippedEvents(state, result.state, result.resolutions);

    expect(events).toEqual([
      expect.objectContaining({
        coord: overlap,
        previousOwner: 'player',
        newOwner: 'ai-1',
        improvement: 'none',
        constructionCancelled: true,
      }),
    ]);
  });

  it('records frontier progress for contested held tiles before flipping', () => {
    const state = createNewGame(undefined, 'territory-frontier-progress');
    // Neither side may be France: its culture bonus (#1692) would decide this contest instead of city size.
    owned(state.civilizations, 'player').civType = 'egypt';
    owned(state.civilizations, 'ai-1').civType = 'egypt';
    state.territoryFrontiers = {};
    state.cities = {};
    const holder = addCity(state, 'player', 10, 10);
    const challenger = addCity(state, 'ai-1', 13, 10);
    const coord = { q: 12, r: 10 };
    owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(coord)])), terrain: 'grassland', owner: 'player' };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [coord] };
    state.cities[challenger.id] = { ...challenger, population: 3, maturity: 'outpost', ownedTiles: [] };

    const result = processTerritoryFrontiers(state);
    const frontier = result.territoryFrontiers?.[hexKey(coord)];

    expect(frontier).toMatchObject({
      holderCivId: 'player',
      challengerCivId: 'ai-1',
      holderCityId: holder.id,
      challengerCityId: challenger.id,
    });
    expect(frontier?.reason).toContain('cultural pressure');
  });

  it('keeps frontier progress below flip threshold after one marginal pressure turn', () => {
    const state = createNewGame(undefined, 'territory-balance-marginal-frontier');
    state.cities = {};
    const holder = addCity(state, 'player', 10, 10);
    const challenger = addCity(state, 'ai-1', 13, 10);
    const coord = { q: 12, r: 10 };
    owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(coord)])), terrain: 'grassland', owner: 'player' };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [coord] };
    state.cities[challenger.id] = { ...challenger, population: 3, maturity: 'outpost', ownedTiles: [] };

    const result = processTerritoryFrontiers(state);
    const frontier = result.territoryFrontiers?.[hexKey(coord)];

    expect(frontier?.progress).toBeGreaterThan(0);
    expect(frontier?.progress).toBeLessThan(TERRITORY_PRESSURE_BALANCE.frontierFlipProgress);
    expect(fixtureValue(result.map.tiles[hexKey(coord)]).owner).toBe('player');
  });

  it('uses named balance thresholds for likely-to-flip and final frontier flips', () => {
    expect(TERRITORY_PRESSURE_BALANCE.softTrimMargin).toBe(2);
    expect(TERRITORY_PRESSURE_BALANCE.likelyToFlipProgress).toBe(8);
    expect(TERRITORY_PRESSURE_BALANCE.frontierFlipProgress).toBe(10);
  });

  it('returns finite territory radius and tile pressure when city population is non-finite', () => {
    const state = createNewGame(undefined, 'territory-nan-pop');
    state.cities = {};
    const city = { ...addCity(state, 'player', 10, 10), population: Number.NaN, maturity: 'outpost' as const, buildings: [] };
    state.cities[city.id] = city;
    expect(getCulturalTerritoryRadius(city)).toBe(2);
    expect(Number.isFinite(calculateCityPressureForTile(state, city, { q: 11, r: 10 }))).toBe(true);
  });

  it('flips a contested frontier tile when accumulated progress reaches the threshold', () => {
    const state = createNewGame(undefined, 'territory-frontier-threshold-flip');
    state.cities = {};
    const holder = addCity(state, 'player', 10, 10);
    const challenger = addCity(state, 'ai-1', 13, 10);
    const coord = { q: 12, r: 10 };
    owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(coord)])), terrain: 'grassland', owner: 'player' };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [coord], workedTiles: [coord] };
    state.cities[challenger.id] = { ...challenger, population: 3, maturity: 'outpost', ownedTiles: [] };
    state.territoryFrontiers = {
      [hexKey(coord)]: {
        coord,
        holderCivId: 'player',
        challengerCivId: 'ai-1',
        holderCityId: holder.id,
        challengerCityId: challenger.id,
        progress: 9,
        trend: 'likely-to-flip',
        reason: 'ai-1 cultural pressure is challenging player.',
      },
    };

    const result = processTerritoryFrontiers(state);

    expect(fixtureValue(result.map.tiles[hexKey(coord)]).owner).toBe('ai-1');
    expect(fixtureValue(result.cities[holder.id]).ownedTiles.map(hexKey)).not.toContain(hexKey(coord));
    expect(fixtureValue(result.cities[holder.id]).workedTiles).toEqual([]);
    expect(fixtureValue(result.cities[challenger.id]).ownedTiles.map(hexKey)).toContain(hexKey(coord));
    expect(result.territoryFrontiers?.[hexKey(coord)]).toBeUndefined();
  });

  // #1985: a flipped tile was appended to the winning city's list, while the territory pass and a reload list a city's
  // tiles in claim order, so a save made in a round with a frontier flip reloaded with its cities' tiles reordered.
  it('leaves the borders a reload computes after a frontier flips', () => {
    const state = createNewGame(undefined, 'territory-frontier-flip-fixed-point');
    state.cities = {};
    const holder = addCity(state, 'player', 10, 10);
    const challenger = addCity(state, 'ai-1', 13, 10);
    const coord = { q: 12, r: 10 };
    owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(coord)])), terrain: 'grassland', owner: 'player' };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [coord], workedTiles: [coord] };
    state.cities[challenger.id] = { ...challenger, population: 3, maturity: 'outpost', ownedTiles: [] };
    state.territoryFrontiers = {
      [hexKey(coord)]: {
        coord, holderCivId: 'player', challengerCivId: 'ai-1', holderCityId: holder.id, challengerCityId: challenger.id,
        progress: 9, trend: 'likely-to-flip', reason: 'ai-1 cultural pressure is challenging player.',
      },
    };

    const result = processTerritoryFrontiers(state);
    const reloaded = recalculateTerritory(result, { reason: 'load', preserveForeignHolders: true, preserveCurrentHolderOnTie: true }).state;

    expect(fixtureValue(result.map.tiles[hexKey(coord)]).owner).toBe('ai-1');
    for (const city of Object.values(result.cities)) {
      expect(city.ownedTiles.map(hexKey), city.id).toEqual(reloaded.cities[city.id]!.ownedTiles.map(hexKey));
    }
  });

  it('cleans frontier records when a source city is gone', () => {
    const state = createNewGame(undefined, 'territory-frontier-cleanup');
    state.territoryFrontiers = {
      '5,5': {
        coord: { q: 5, r: 5 },
        holderCivId: 'player',
        challengerCivId: 'ai-1',
        holderCityId: 'missing-city',
        challengerCityId: 'also-missing',
        progress: 3,
        trend: 'contested',
        reason: 'Stale frontier',
      },
    };

    const result = cleanupTerritoryFrontiers(state);

    expect(result.territoryFrontiers).toEqual({});
  });

  it('cleans frontier records when the challenger no longer has a stronger competing claim', () => {
    const state = createNewGame(undefined, 'territory-frontier-cleanup-no-competition');
    state.cities = {};
    const holder = addCity(state, 'player', 10, 10);
    const challenger = addCity(state, 'ai-1', 20, 20);
    const coord = { q: 12, r: 10 };
    owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(coord)])), terrain: 'grassland', owner: 'player' };
    state.territoryFrontiers = {
      [hexKey(coord)]: {
        coord,
        holderCivId: 'player',
        challengerCivId: 'ai-1',
        holderCityId: holder.id,
        challengerCityId: challenger.id,
        progress: 4,
        trend: 'contested',
        reason: 'Stale frontier',
      },
    };

    const result = cleanupTerritoryFrontiers(state);

    expect(result.territoryFrontiers).toEqual({});
  });
});

describe('work claim indexing', () => {
  it('stores wrapped coordinates canonically', () => {
    const state = createNewGame(undefined, 'city-canonical-coord');
    expect(canonicalizeCityCoord({ q: -1, r: 2 }, state.map)).toEqual({ q: state.map.width - 1, r: 2 });
  });

  it('indexes at most one active city claim per tile', () => {
    const state = createNewGame(undefined, 'city-claim-index');
    const first = addCity(state, 'player', 10, 10);
    const second = addCity(state, 'player', 15, 10);
    const shared = { q: 11, r: 10 };
    fixtureValue(owned(state, 'map').tiles['11,10']).owner = 'player';
    first.workedTiles = [shared];
    second.workedTiles = [shared];

    const normalized = normalizeCityWorkClaims(state);
    const index = buildCityWorkClaimIndex(normalized.state);
    expect(Object.values(index).filter(claim => claim.coord.q === 11 && claim.coord.r === 10)).toHaveLength(1);
    expect(normalized.changedCityIds.length).toBeGreaterThan(0);
  });

  it('removes worked claims when the city no longer controls the tile', () => {
    const state = createNewGame(undefined, 'city-claim-foreign-owner');
    const city = addCity(state, 'player', 10, 10);
    const lostTile = { q: 11, r: 10 };
    fixtureValue(owned(state, 'map').tiles['11,10']).owner = 'ai-1';
    city.workedTiles = [lostTile];

    const normalized = normalizeCityWorkClaims(state);

    expect(fixtureValue(normalized.state.cities[city.id]).workedTiles).toEqual([]);
    expect(normalized.changedCityIds).toContain(city.id);
  });
});

describe('minor-civ placement and founding distance invariant', () => {
  it('no city-state city is within MIN_CITY_CENTER_DISTANCE wrapped hexes of a player start position', () => {
    const state = createNewGame(undefined, 'minor-civ-wrap-placement');
    const settlerPositions = Object.values(state.units)
      .filter(u => u.type === 'settler')
      .map(u => u.position);

    for (const city of Object.values(state.cities)) {
      if (!city.owner.startsWith('mc-')) continue;
      for (const settlerPos of settlerPositions) {
        const dist = cityDistance(city.position, settlerPos, state.map);
        expect(dist).toBeGreaterThanOrEqual(MIN_CITY_CENTER_DISTANCE);
      }
    }
  });
});

describe('#593 MR6 — faith territory pressure', () => {
  it('adds +1 pressure when the city follows its own civ faith, +2 more (so +3 total) if that civ boon is Fervor', () => {
    const state = createNewGame(undefined, 'faith-pressure-own');
    const city = addCity(state, 'player', 10, 10);
    const coord = { q: 11, r: 10 };
    const base = calculateCityPressureForTile(state, city, coord);

    state.cityFaith = { [city.id]: { religionId: 'religion-player' } };
    state.religions = { 'religion-player': { id: 'religion-player', name: 'Test Faith', ownerCivId: 'player', foundedTurn: 1 } };
    expect(calculateCityPressureForTile(state, city, coord)).toBe(base + 1);

    owned(state.religions, 'religion-player').boon = 'fervor';
    expect(calculateCityPressureForTile(state, city, coord)).toBe(base + 3);
  });

  it('adds no bonus when the city follows a foreign faith', () => {
    const state = createNewGame(undefined, 'faith-pressure-foreign');
    const city = addCity(state, 'player', 10, 10);
    const coord = { q: 11, r: 10 };
    const base = calculateCityPressureForTile(state, city, coord);

    state.cityFaith = { [city.id]: { religionId: 'religion-ai-1' } };
    state.religions = { 'religion-ai-1': { id: 'religion-ai-1', name: 'Rival Faith', ownerCivId: 'ai-1', boon: 'fervor', foundedTurn: 1 } };
    expect(calculateCityPressureForTile(state, city, coord)).toBe(base);
  });
});

describe('isCityCenterTerrain', () => {
  const ALL_TERRAIN = [
    'grassland', 'plains', 'desert', 'tundra', 'snow',
    'forest', 'hills', 'mountain', 'ocean', 'coast',
    'jungle', 'swamp', 'volcanic',
  ] as const satisfies readonly TerrainType[];

  // COMPILE-TIME exhaustiveness. A hardcoded array alone would silently keep
  // passing when a TerrainType is added; this makes `yarn build` fail until the
  // new terrain is listed and someone decides which side of the rule it is on.
  type UncoveredTerrain = Exclude<TerrainType, typeof ALL_TERRAIN[number]>;
  const _allTerrainCovered: UncoveredTerrain extends never ? true : never = true;
  void _allTerrainCovered;

  const BLOCKED: readonly TerrainType[] = ['ocean', 'coast', 'mountain'];

  it.each(ALL_TERRAIN)('classifies %s', terrain => {
    expect(isCityCenterTerrain(terrain)).toBe(!BLOCKED.includes(terrain));
  });
});

describe('resource outposts hold their own tile', () => {
  function emptyWorld(seed: string): WorkingState {
    const state = createNewGame(undefined, seed);
    state.cities = {};
    for (const civ of ownedAll(state.civilizations)) civ.cities = [];
    return state;
  }

  function withOutpost(state: GameState, q: number, r: number, owner: string, turnsLeft: number): string {
    const key = hexKey({ q, r });
    owned(state, 'map').tiles[key] = {
      ...draftOf(state.map.tiles[key]!), terrain: 'grassland', resource: 'iron',
      improvement: 'resource_outpost', improvementTurnsLeft: turnsLeft, owner,
    };
    return key;
  }

  it('keeps a finished and an unfinished outpost when no city claims the tile', () => {
    const state = emptyWorld('outpost-holds-tile');
    const done = withOutpost(state, 10, 10, 'player', 0);
    const building = withOutpost(state, 20, 10, 'player', 2);
    const result = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true });
    expect(result.state.map.tiles[done]).toMatchObject({ owner: 'player', improvement: 'resource_outpost', improvementTurnsLeft: 0 });
    expect(result.state.map.tiles[building]).toMatchObject({ owner: 'player', improvement: 'resource_outpost', improvementTurnsLeft: 2 });
    expect(result.resolutions).toEqual([]);
  });

  it('releases the outpost tile of an eliminated civilization', () => {
    const state = emptyWorld('outpost-dead-owner');
    const key = withOutpost(state, 10, 10, 'ai-1', 0);
    state.civilizations['ai-1'] = { ...state.civilizations['ai-1']!, isEliminated: true };
    const result = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true });
    expect(result.state.map.tiles[key]!.owner).toBeNull();
  });

  it('still loses the tile to a city whose territory covers it', () => {
    const state = emptyWorld('outpost-city-claim');
    addCity(state, 'ai-1', 10, 10);
    const key = withOutpost(state, 11, 10, 'player', 0);
    const result = recalculateTerritory(state, { reason: 'turn', preserveCurrentHolderOnTie: true });
    expect(result.state.map.tiles[key]!.owner).toBe('ai-1');
  });

  it('sanitizes non-finite frontier progress and competing claim pressures', async () => {
    const { applyTerritoryFrontierProgressWithEvents } = await import('@/domain/cities/territory-frontiers.turn');
    const state = emptyWorld('frontier-nan-guard');
    const coord = { q: 10, r: 10 };
    const key = '10,10';
    state.territoryFrontiers = {
      [key]: {
        coord,
        holderCivId: 'player',
        challengerCivId: 'ai-1',
        holderCityId: 'c-p',
        challengerCityId: 'c-a',
        progress: Number.NaN,
        trend: 'contested',
        reason: 'contested',
      },
    };
    const res = applyTerritoryFrontierProgressWithEvents({
      state,
      resolutions: [],
      contestedResolutions: [{
        coord,
        previousOwner: 'player',
        winningCityId: 'c-a',
        winningCivId: 'ai-1',
        reason: 'turn',
        competingClaims: [
          { civId: 'player', cityId: 'c-p', coord, radiusBand: 1, pressure: Number.NaN, reason: 'turn' },
          { civId: 'ai-1', cityId: 'c-a', coord, radiusBand: 1, pressure: Number.NaN, reason: 'turn' },
        ],
      }],
    });
    const nextFrontier = res.state.territoryFrontiers?.[key];
    expect(nextFrontier === undefined || Number.isFinite(nextFrontier.progress)).toBe(true);
  });
});
