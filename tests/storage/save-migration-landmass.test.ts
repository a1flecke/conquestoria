import { draftOf, type Draft } from '@/kernel/immutability';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import type { GameState, HexTile } from '@/core/types';

vi.mock('@/adapters/storage/db', () => ({
  dbGet: vi.fn(),
  dbPut: vi.fn(),
  dbDelete: vi.fn(),
  dbGetAllKeys: vi.fn(async () => []),
  dbBatch: vi.fn(),
}));

import { vi } from 'vitest';
import { normalizeLoadedState as normalizeLoadedStateForTest } from '@/engine/persistence/save-state-normalization';

function makeLegacyState(): GameState {
  const tiles: Draft<Record<string, HexTile>> = {
    '0,0': { coord: { q:0, r:0 }, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
    '1,0': { coord: { q:1, r:0 }, terrain: 'plains', elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
    '0,1': { coord: { q:0, r:1 }, terrain: 'ocean', elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
  };
  return {
    map: { width: 5, height: 5, tiles, wrapsHorizontally: false, rivers: [] },
    civilizations: {},
    units: {},
    cities: {},
    barbarianCamps: {},
    minorCivs: {},
    currentPlayer: 'p1',
    turn: 1,
    era: 1,
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    gameOver: false,
    winner: null,
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
  } as unknown as GameState;
}

describe('pirate fleet migration defaults', () => {
  it('adds pirateFleets: {} to old saves lacking the field', () => {
    const state = makeLegacyState();
    expect((state as any).pirateFleets).toBeUndefined();
    const normalized = normalizeLoadedStateForTest(state);
    expect(normalized.pirateFleets).toBeDefined();
    expect(typeof normalized.pirateFleets).toBe('object');
  });

  it('adds pirateFleetCooldownByCivLandmass: {} to old saves lacking the field', () => {
    const state = makeLegacyState();
    expect((state as any).pirateFleetCooldownByCivLandmass).toBeUndefined();
    const normalized = normalizeLoadedStateForTest(state);
    expect(normalized.pirateFleetCooldownByCivLandmass).toBeDefined();
    expect(typeof normalized.pirateFleetCooldownByCivLandmass).toBe('object');
  });

  it('retires malformed legacy fleet and cooldown remnants with no backing ship', () => {
    const state = makeLegacyState();
    (state as any).pirateFleets = { 'unit-42': { id: 'unit-42' } };
    (state as any).pirateFleetCooldownByCivLandmass = { 'p1:continent-0': 5 };

    const normalized = normalizeLoadedStateForTest(state);
    expect(normalized.pirateFleets).toEqual({});
    expect(normalized.pirateFleetCooldownByCivLandmass).toEqual({});
  });
});

describe('normalizeLandmassKeys migration', () => {
  it('adds regionKey to land tiles on old saves with no regionKey', () => {
    const state = makeLegacyState();
    expect(fixtureValue(state.map.tiles['0,0']).regionKey).toBeUndefined();

    const normalized = normalizeLoadedStateForTest(state);
    expect(fixtureValue(normalized.map.tiles['0,0']).regionKey).toMatch(/^(continent|island)-\d+$/);
    expect(fixtureValue(normalized.map.tiles['1,0']).regionKey).toMatch(/^(continent|island)-\d+$/);
    expect(fixtureValue(normalized.map.tiles['0,1']).regionKey).toBeUndefined();
  });

  it('is idempotent — already-tagged tiles are not re-tagged', () => {
    const state = makeLegacyState();
    owned(state, 'map').tiles['0,0'] = { ...draftOf(fixtureValue(state.map.tiles['0,0'])), regionKey: 'continent-0' };
    owned(state, 'map').tiles['1,0'] = { ...draftOf(fixtureValue(state.map.tiles['1,0'])), regionKey: 'continent-0' };

    const normalized = normalizeLoadedStateForTest(state);
    expect(fixtureValue(normalized.map.tiles['0,0']).regionKey).toBe('continent-0');
    expect(fixtureValue(normalized.map.tiles['1,0']).regionKey).toBe('continent-0');
  });
});
