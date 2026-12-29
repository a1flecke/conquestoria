import { fixtureValue } from '../../helpers/fixture-value';
import { afterEach, vi } from 'vitest';
import { createNewGame, createHotSeatGame, createDefaultSettings } from '@/engine/setup/game-state';
import { EARTH_START_POSITIONS } from '@/domain/world/earth-start-anchors.catalog';
import { restoreGeoStartCapacity, shrinkGeoStartCapacity } from '../../helpers/geo-start-capacity-override';
vi.mock('@/domain/world/geo-start-capacity.catalog', async importActual => ({
  GEO_START_CAPACITY: structuredClone((await importActual<typeof import('@/domain/world/geo-start-capacity.catalog')>()).GEO_START_CAPACITY),
}));
afterEach(() => restoreGeoStartCapacity());
import type { CustomCivDefinition, GameState, HexCoord, HotSeatConfig, MapScript, ResourceType } from '@/core/types';
import { getMinimumStartDistance, getStartPositionDistance } from '@/domain/world/start-spacing.queries';
import { RESOURCE_DEFINITIONS } from '@/domain/resources/resource-definitions.catalog';
import { preloadGeoMapData } from '../../helpers/geo-map-data';
import { hexKey } from '@/kernel/hex-utils';
import { getWrappedHexesInRange } from '@/kernel/deterministic-hex-plane';

const customCiv: CustomCivDefinition = {
  id: 'custom-sunfolk',
  name: 'Sunfolk',
  color: '#d9a441',
  leaderName: 'Aurelia',
  cityNames: ['Solara', 'Embergate', 'Sunspire', 'Goldmere', 'Dawnwatch', 'Auric'],
  primaryTrait: 'scholarly',
  temperamentTraits: ['diplomatic', 'trader'],
};

function getMajorSettlerStarts(state: GameState): HexCoord[] {
  return Object.values(state.units)
    .filter(unit => unit.type === 'settler' && !unit.owner.startsWith('mc-'))
    .map(unit => unit.position);
}

function expectMajorStartsToRespectSpacing(state: GameState): void {
  const starts = getMajorSettlerStarts(state);
  const minimumDistance = getMinimumStartDistance(state.map);

  for (let i = 0; i < starts.length; i++) {
    for (let j = i + 1; j < starts.length; j++) {
      expect(getStartPositionDistance(state.map, fixtureValue(starts[i]), fixtureValue(starts[j]))).toBeGreaterThanOrEqual(minimumDistance);
    }
  }
}

const LUXURY_IDS = new Set<ResourceType>(
  RESOURCE_DEFINITIONS.filter(def => def.type === 'luxury').map(def => def.id),
);
const STRATEGIC_IDS = new Set<ResourceType>(
  RESOURCE_DEFINITIONS.filter(def => def.type === 'strategic').map(def => def.id),
);
const LATE_STRATEGIC_IDS = new Set<ResourceType>([
  'coal', 'oil', 'aluminum', 'uranium', 'rare-earth-elements', 'battery-minerals',
]);

function getStartingSettlerByOwner(state: GameState, owner: string): HexCoord {
  const settler = Object.values(state.units).find(unit => unit.owner === owner && unit.type === 'settler');
  expect(settler, `expected starting Settler for ${owner}`).toBeDefined();
  return settler!.position;
}

function expectResourceTypeNearStart(
  state: GameState,
  start: HexCoord,
  resourceIds: Set<ResourceType>,
): void {
  const hasResource = getWrappedHexesInRange(start, 5, state.map.width).some(coord => {
    const resource = state.map.tiles[hexKey(coord)]?.resource;
    return resource !== null && resource !== undefined && resourceIds.has(resource as ResourceType);
  });
  expect(hasResource, `expected resource within radius 5 of ${hexKey(start)}`).toBe(true);
}

function expectAllMajorStartsHaveGuaranteedResources(state: GameState): void {
  for (const civId of Object.keys(state.civilizations)) {
    const start = getStartingSettlerByOwner(state, civId);
    expectResourceTypeNearStart(state, start, LUXURY_IDS);
    expectResourceTypeNearStart(state, start, STRATEGIC_IDS);
  }
}

describe('createNewGame', () => {
  it('creates a valid initial game state', () => {
    const state = createNewGame(undefined, 'test-seed');

    expect(state.turn).toBe(1);
    expect(state.era).toBe(1);
    expect(state.gameOver).toBe(false);

    // Should have player civ and AI civ
    const civs = Object.values(state.civilizations);
    expect(civs.length).toBe(2);
    expect(civs.filter(c => c.isHuman).length).toBe(1);
    expect(civs.filter(c => !c.isHuman).length).toBe(1);
  });

  it('initializes an empty minor-civ league state after placing city-states (#496)', () => {
    const state = createNewGame(undefined, 'minor-civ-league-defaults', 'small');

    expect(state.minorCivLeagues).toEqual({
      leagues: {},
      nextId: 1,
      nextCheckTurn: 20,
      lastProcessedTurn: -1,
      eligibleAfterTurnByMinorCiv: Object.fromEntries(
        Object.keys(state.minorCivs).sort().map(minorCivId => [minorCivId, 11]),
      ),
    });
  });

  it('gives each civ starting units', () => {
    const state = createNewGame(undefined, 'test-seed');
    const units = Object.values(state.units);
    expect(units.length).toBeGreaterThanOrEqual(4);
  });

  it('generates a map', () => {
    const state = createNewGame(undefined, 'test-seed');
    expect(state.map.width).toBe(30);
    expect(state.map.height).toBe(30);
    expect(Object.keys(state.map.tiles).length).toBe(900);
  });

  it.each(['procedural', 'balanced', 'single-continent'] as const)(
    'places late resources only after protected %s-map setup',
    mapScript => {
      const state = createNewGame({
        civType: 'rome',
        seed: `late-resource-finalization-${mapScript}`,
        mapSize: 'small',
        opponentCount: 2,
        gameTitle: 'Late Resource Finalization',
        mapScript,
      });
      const starts = new Set(getMajorSettlerStarts(state).map(hexKey));

      const placed = new Set<ResourceType>();
      for (const tile of Object.values(state.map.tiles)) {
        if (tile.resource && LATE_STRATEGIC_IDS.has(tile.resource as ResourceType)) {
          placed.add(tile.resource as ResourceType);
          expect(starts.has(hexKey(tile.coord))).toBe(false);
          expect(tile.wonder).toBeNull();
        }
      }
      expect(placed).toEqual(LATE_STRATEGIC_IDS);
    },
  );

  it('places barbarian camps', () => {
    const state = createNewGame(undefined, 'test-seed');
    expect(Object.keys(state.barbarianCamps).length).toBeGreaterThanOrEqual(1);
  });

  it('initializes idCounters and they reflect the number of entities created', () => {
    const state = createNewGame(undefined, 'test-seed');
    // counters must be present
    expect(state.idCounters).toBeDefined();

    // Each nextX counter must be strictly greater than the highest entity id of that type
    const maxUnitId = Math.max(
      0,
      ...Object.keys(state.units)
        .map(id => { const m = /^unit-(\d+)$/.exec(id); return m ? +fixtureValue(m[1]) : 0; }),
    );
    const maxCityId = Math.max(
      0,
      ...Object.keys(state.cities)
        .map(id => { const m = /^city-(\d+)$/.exec(id); return m ? +fixtureValue(m[1]) : 0; }),
    );
    const maxCampId = Math.max(
      0,
      ...Object.keys(state.barbarianCamps)
        .map(id => { const m = /^camp-(\d+)$/.exec(id); return m ? +fixtureValue(m[1]) : 0; }),
    );
    expect(state.idCounters.nextUnitId).toBeGreaterThan(maxUnitId);
    expect(state.idCounters.nextCityId).toBeGreaterThan(maxCityId);
    expect(state.idCounters.nextCampId).toBeGreaterThan(maxCampId);
  });

  it('initializes tutorial state', () => {
    const state = createNewGame(undefined, 'test-seed');
    expect(state.tutorial.active).toBe(true);
    expect(state.tutorial.currentStep).toBe('welcome');
  });

  it('creates civilizations with civType and diplomacy', () => {
    const state = createNewGame('egypt', 'test-seed');
    expect(fixtureValue(state.civilizations.player).civType).toBe('egypt');
    expect(fixtureValue(state.civilizations.player).diplomacy).toBeDefined();
    expect(fixtureValue(state.civilizations.player).diplomacy.relationships).toHaveProperty('ai-1');
    expect(fixtureValue(state.civilizations['ai-1']).civType).not.toBe('egypt');
    expect(fixtureValue(state.civilizations['ai-1']).diplomacy).toBeDefined();
  });

  it('applies Greece diplomacy start bonus', () => {
    const state = createNewGame('greece', 'test-seed');
    expect(fixtureValue(state.civilizations.player).diplomacy.relationships['ai-1']).toBe(20);
  });

  it('defaults to generic civType when no civType provided', () => {
    const state = createNewGame(undefined, 'test-seed');
    expect(fixtureValue(state.civilizations.player).civType).toBe('generic');
  });

  it('createNewGame accepts mapSize parameter', () => {
    const state = createNewGame(undefined, 'test-seed', 'medium');
    expect(state.map.width).toBe(50);
    expect(state.map.height).toBe(50);
    expect(state.settings.mapSize).toBe('medium');
  });

  it('stores a caller-supplied campaign title and game id for solo games', () => {
    const state = createNewGame('egypt', 'title-seed', 'small', 'Rise of the Nile');
    expect(state.gameTitle).toBe('Rise of the Nile');
    expect(state.gameId).toMatch(/^game-/);
  });

  it('gameId is a pure function of the seed (reproducible across independent calls); playthroughId is not', () => {
    const a = createNewGame('egypt', 'reproducible-seed', 'small');
    const b = createNewGame('egypt', 'reproducible-seed', 'small');

    expect(a.gameId).toBe(b.gameId);
    expect(a.playthroughId).toMatch(/^playthrough-/);
    expect(a.playthroughId).not.toBe(b.playthroughId);
  });

  it('a different seed produces a different gameId', () => {
    const a = createNewGame('egypt', 'seed-one', 'small');
    const b = createNewGame('egypt', 'seed-two', 'small');

    expect(a.gameId).not.toBe(b.gameId);
  });

  it('passes the chosen title into object-based createNewGame config', () => {
    const state = createNewGame({
      civType: 'rome',
      seed: 'seed-1',
      mapSize: 'medium',
      opponentCount: 3,
      gameTitle: 'Wife Test Campaign',
    });

    expect(state.gameTitle).toBe('Wife Test Campaign');
    expect(state.settings.mapSize).toBe('medium');
    expect(Object.keys(state.civilizations)).toHaveLength(4);
  });

  it('stores Standard opponent challenge for new solo campaigns', () => {
    const state = createNewGame({
      civType: 'rome',
      seed: 'challenge-standard',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Standard Challenge',
    });

    expect(state.opponentChallenge).toBe('standard');
    expect(state.opponentAI?.version).toBe(1);
  });

  it('stores an explicitly selected solo challenge', () => {
    const state = createNewGame({
      civType: 'rome',
      seed: 'challenge-explorer',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Explorer Challenge',
      opponentChallenge: 'explorer',
    });

    expect(state.opponentChallenge).toBe('explorer');
  });

  it('can seed a new campaign from persisted app settings without re-listing defaults', () => {
    const state = createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Quiet Council',
      seed: 'quiet-council',
      settingsOverrides: {
        councilTalkLevel: 'quiet',
      },
    });

    expect(state.settings.councilTalkLevel).toBe('quiet');
  });

  it('new games default supplyWarningPreference to all (#544 MR2)', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 'Settings Test', seed: 'supply-warning-default' });
    expect(state.settings.supplyWarningPreference).toBe('all');
  });

  it('initializes pending diplomacy requests for new solo games', () => {
    const state = createNewGame(undefined, 'pending-diplomacy-seed');

    expect(state.pendingDiplomacyRequests).toEqual([]);
  });

  it('createNewGame can start from a saved custom civ registry', () => {
    const state = createNewGame({
      civType: 'custom-sunfolk',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Custom Civ Test',
      seed: 'custom-civ-test',
      customCivilizations: [customCiv],
    });

    expect(fixtureValue(state.civilizations.player).civType).toBe('custom-sunfolk');
    expect(fixtureValue(state.civilizations.player).name).toBe('Sunfolk');
  });

  it('AI opponents can be assigned Wakanda or Avalon from the playable civ pool', () => {
    const aiCivTypes = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const state = createNewGame({
        civType: 'rome',
        mapSize: 'small',
        opponentCount: 3,
        gameTitle: `AI Pool Test ${i}`,
        seed: `ai-pool-${i}`,
      });
      for (const [civId, civ] of Object.entries(state.civilizations)) {
        if (civId !== 'player') aiCivTypes.add(civ.civType);
      }
    }
    expect(aiCivTypes.has('wakanda') || aiCivTypes.has('avalon')).toBe(true);
  });

  it('spaces solo major civilizations by wrapped distance so rivals cannot start next door', () => {
    const state = createNewGame({
      civType: 'germany',
      seed: 'issue-172-germany-greece-wrap',
      mapSize: 'small',
      opponentCount: 2,
      gameTitle: 'Issue 172 Regression',
    });

    expectMajorStartsToRespectSpacing(state);
  });

  it('guarantees luxury and strategic resources near each major civ start', () => {
    const state = createNewGame({
      civType: 'egypt',
      seed: 'resource-red-solo-4',
      mapSize: 'small',
      opponentCount: 2,
      mapScript: 'procedural',
      gameTitle: 'Resource Guarantee Solo',
    });

    expectAllMajorStartsHaveGuaranteedResources(state);
  });
});

describe('minor civ integration', () => {
  it('createNewGame places minor civs on medium map', () => {
    const state = createNewGame(undefined, 'mc-integration', 'medium');
    expect(Object.keys(state.minorCivs).length).toBeGreaterThanOrEqual(4);
    for (const mc of Object.values(state.minorCivs)) {
      expect(state.cities[mc.cityId]).toBeDefined();
      expect(fixtureValue(state.cities[mc.cityId]).owner).toMatch(/^mc-/);
    }
  });

  it('createHotSeatGame places minor civs', () => {
    const config: HotSeatConfig = {
      playerCount: 2,
      mapSize: 'medium' as const,
      players: [
        { name: 'Alice', slotId: 'slot-0', civType: 'egypt' as any, isHuman: true },
        { name: 'Bob', slotId: 'slot-1', civType: 'rome' as any, isHuman: true },
      ],
    };
    const state = createHotSeatGame(config, 'mc-hotseat');
    expect(Object.keys(state.minorCivs).length).toBeGreaterThanOrEqual(2);
  });
});

describe('createDefaultSettings', () => {
  it('defaults superweapons to "on" for new games (#545 MR7)', () => {
    const settings = createDefaultSettings('small');
    expect(settings.superweapons).toBe('on');
  });

  it('respects an explicit override', () => {
    const settings = createDefaultSettings('small', { superweapons: 'off' });
    expect(settings.superweapons).toBe('off');
  });
});

describe('createHotSeatGame', () => {
  it('initializes empty tactical wonder effect state for solo and hot-seat games', () => {
    const solo = createNewGame('rome', 'tactical-wonder-solo', 'small') as GameState & {
      legendaryWonderTacticalEffects?: unknown;
    };
    const hotSeat = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Player One', slotId: 'slot-0', civType: 'rome', isHuman: true },
        { name: 'Player Two', slotId: 'slot-1', civType: 'zulu', isHuman: true },
      ],
    }, 'tactical-wonder-hot-seat') as GameState & {
      legendaryWonderTacticalEffects?: unknown;
    };

    expect(solo.legendaryWonderTacticalEffects).toEqual({ trainingGrantsByCiv: {}, interceptionClaimTurnByCiv: {} });
    expect(hotSeat.legendaryWonderTacticalEffects).toEqual({ trainingGrantsByCiv: {}, interceptionClaimTurnByCiv: {} });
  });

  const config: HotSeatConfig = {
    playerCount: 3,
    mapSize: 'medium',
    players: [
      { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
      { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
      { name: 'AI Greece', slotId: 'ai-1', civType: 'greece', isHuman: false },
    ],
  };

  it('creates correct number of civs', () => {
    const state = createHotSeatGame(config, 'hs-test');
    expect(Object.keys(state.civilizations)).toHaveLength(3);
    expect(state.hotSeat).toBeDefined();
    expect(state.hotSeat!.playerCount).toBe(3);
    expect(state.currentPlayer).toBe('player-1');
    expect(fixtureValue(state.civilizations['player-1']).civType).toBe('egypt');
    expect(fixtureValue(state.civilizations['ai-1']).isHuman).toBe(false);
    expect(state.map.width).toBe(50);
  });

  it('disables tutorial for hot seat games', () => {
    const state = createHotSeatGame(config, 'hs-test');
    expect(state.tutorial.active).toBe(false);
    expect(state.settings.tutorialEnabled).toBe(false);
  });

  it('initializes pending events', () => {
    const state = createHotSeatGame(config, 'hs-test');
    expect(state.pendingEvents).toEqual({});
  });

  it('initializes idCounters reflecting entities created during hot seat setup', () => {
    const state = createHotSeatGame(config, 'hs-idcounters');
    expect(state.idCounters).toBeDefined();

    const maxUnitId = Math.max(
      0,
      ...Object.keys(state.units)
        .map(id => { const m = /^unit-(\d+)$/.exec(id); return m ? +fixtureValue(m[1]) : 0; }),
    );
    const maxCityId = Math.max(
      0,
      ...Object.keys(state.cities)
        .map(id => { const m = /^city-(\d+)$/.exec(id); return m ? +fixtureValue(m[1]) : 0; }),
    );
    expect(state.idCounters.nextUnitId).toBeGreaterThan(maxUnitId);
    expect(state.idCounters.nextCityId).toBeGreaterThan(maxCityId);
  });

  it('stores a caller-supplied campaign title and game id for hot seat games', () => {
    const state = createHotSeatGame(config, 'hs-title', 'Friends Campaign');
    expect(state.gameTitle).toBe('Friends Campaign');
    expect(state.gameId).toMatch(/^game-/);
  });

  it('gameId is a pure function of the seed for hot-seat games too; playthroughId is not', () => {
    const a = createHotSeatGame(config, 'hs-reproducible-seed');
    const b = createHotSeatGame(config, 'hs-reproducible-seed');

    expect(a.gameId).toBe(b.gameId);
    expect(a.playthroughId).not.toBe(b.playthroughId);
  });

  it('stores hot-seat challenge only at campaign level', () => {
    const state = createHotSeatGame(config, 'hs-challenge', 'Friends Campaign', 'veteran');

    expect(state.opponentChallenge).toBe('veteran');
    expect(state.opponentAI?.version).toBe(1);
    expect(state.hotSeat).not.toHaveProperty('opponentChallenge');
  });

  it('initializes pending diplomacy requests for hot seat games', () => {
    const state = createHotSeatGame(config, 'hs-pending-diplomacy');

    expect(state.pendingDiplomacyRequests).toEqual([]);
  });

  it('spaces hot-seat major civilizations by wrapped distance at the selected map limit', () => {
    const state = createHotSeatGame({
      playerCount: 3,
      mapSize: 'small',
      players: [
        { name: 'Germany', slotId: 'player-1', civType: 'germany', isHuman: true },
        { name: 'Greece', slotId: 'player-2', civType: 'greece', isHuman: true },
        { name: 'Rome', slotId: 'ai-1', civType: 'rome', isHuman: false },
      ],
    }, 'issue-172-hotseat-wrap');

    expectMajorStartsToRespectSpacing(state);
  });

  it('guarantees luxury and strategic resources near each hot-seat civ start', () => {
    const state = createHotSeatGame({
      playerCount: 3,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
        { name: 'AI Greece', slotId: 'ai-1', civType: 'greece', isHuman: false },
      ],
      mapScript: 'procedural',
    }, 'resource-red-hotseat-2');

    expectAllMajorStartsHaveGuaranteedResources(state);
  });

  it('respects settingsOverrides (#545 MR7 -- pre-existing dead field, fixed here)', () => {
    const state = createHotSeatGame(
      { ...config, settingsOverrides: { superweapons: 'off' } },
      'hs-settings-overrides-test',
    );
    expect(state.settings.superweapons).toBe('off');
  });
});

describe('createHotSeatGame — mapScript', () => {
  beforeAll(() => preloadGeoMapData()); // #1456: geographic data is loaded on demand

  const baseConfig: HotSeatConfig = {
    playerCount: 2,
    mapSize: 'small',
    players: [
      { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
      { name: 'Bob',   slotId: 'player-2', civType: 'rome',  isHuman: true },
    ],
  };

  it('uses True Start on a real-world map too small for separated starts, like the setup screens (design 2026-11-25)', () => {
    shrinkGeoStartCapacity('earth', 'small', 1);
    shrinkGeoStartCapacity('new-world', 'small', 1);
    const hotSeat = createHotSeatGame({ ...baseConfig, mapScript: 'earth', startPlacementMode: 'balanced' }, 'seed-small-earth');
    expect(hotSeat.startPlacementMode).toBe('historical');
    const solo = createNewGame({
      civType: 'rome', seed: 'seed-small-earth', mapSize: 'small', opponentCount: 2,
      mapScript: 'new-world', startPlacementMode: 'balanced', gameTitle: 't',
    });
    expect(solo.startPlacementMode).toBe('historical');
    const roomy = createNewGame({
      civType: 'rome', seed: 'seed-medium-earth', mapSize: 'medium', opponentCount: 2,
      mapScript: 'earth', startPlacementMode: 'balanced', gameTitle: 't',
    });
    expect(roomy.startPlacementMode).toBe('balanced');
  });

  it('defaults to procedural when mapScript is omitted', () => {
    const state = createHotSeatGame(baseConfig, 'seed-proc');
    expect(state.mapScript).toBe('procedural');
  });

  it('stores the mapScript from config on the returned state — regression guard', () => {
    // If HotSeatConfig ever loses mapScript this test will stop compiling or fail at runtime.
    const scripts: MapScript[] = [
      'procedural', 'earth', 'old-world', 'new-world', 'balanced', 'single-continent',
    ];
    for (const script of scripts) {
      const state = createHotSeatGame({ ...baseConfig, mapScript: script }, 'seed-' + script);
      expect(state.mapScript).toBe(script);
      const untagged = Object.values(state.map.tiles).filter(tile =>
        tile.terrain !== 'ocean' && tile.terrain !== 'coast' && !tile.regionKey);
      expect(untagged, script).toHaveLength(0);
    }
  });

  it('generates a small map for the balanced script', () => {
    const state = createHotSeatGame({ ...baseConfig, mapScript: 'balanced' }, 'seed-bal');
    expect(state.map.width).toBe(30);
    expect(state.map.height).toBe(30);
    expect(state.mapScript).toBe('balanced');
  });

  it('generates a small map for the single-continent script', () => {
    const state = createHotSeatGame({ ...baseConfig, mapScript: 'single-continent' }, 'seed-sc');
    expect(state.map.width).toBe(30);
    expect(state.mapScript).toBe('single-continent');
  });

  it('generates a small map for the earth script', () => {
    const state = createHotSeatGame({ ...baseConfig, mapScript: 'earth' }, 'seed-earth');
    expect(state.map.width).toBe(30);
    expect(state.mapScript).toBe('earth');
  });

  it('defaults new geographic games to balanced placement', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'large',
      mapScript: 'earth',
      players: [
        { name: 'England', slotId: 'player-1', civType: 'england', isHuman: true },
        { name: 'Germany', slotId: 'player-2', civType: 'germany', isHuman: true },
        { name: 'Rome', slotId: 'ai-1', civType: 'rome', isHuman: false },
      ],
    }, 'issue-439-balanced-creation');

    expect(state.startPlacementMode).toBe('balanced');
    expectMajorStartsToRespectSpacing(state);
  });

  it('preserves exact known anchors only when historical placement is requested', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'large',
      mapScript: 'earth',
      startPlacementMode: 'historical',
      players: [
        { name: 'England', slotId: 'player-1', civType: 'england', isHuman: true },
        { name: 'Germany', slotId: 'player-2', civType: 'germany', isHuman: true },
        { name: 'Rome', slotId: 'ai-1', civType: 'rome', isHuman: false },
      ],
    }, 'issue-439-historical-creation');

    expect(state.startPlacementMode).toBe('historical');
    // The first homeland is exact. A later one closer than a capital may be founded is placed elsewhere
    // (design 2026-11-25, B4), so every civilization can found its capital where it stands.
    expect(getStartingSettlerByOwner(state, 'player-1')).toEqual(EARTH_START_POSITIONS.large.england);
    const starts = ['player-1', 'player-2', 'ai-1'].map(owner => getStartingSettlerByOwner(state, owner)!);
    for (let i = 0; i < starts.length; i++) {
      for (let j = i + 1; j < starts.length; j++) {
        expect(getStartPositionDistance(state.map, fixtureValue(starts[i]), fixtureValue(starts[j]))).toBeGreaterThanOrEqual(4);
      }
    }
  });

  it('#1830: createHotSeatGame honors settingsOverrides.beastsMode before placing beast lairs', () => {
    const offState = createHotSeatGame({
      ...baseConfig,
      settingsOverrides: { beastsMode: 'off' },
    }, 'hotseat-beasts-off');
    expect(offState.settings.beastsMode).toBe('off');
    expect(offState.beasts?.mode).toBe('off');
    expect(Object.keys(offState.beasts?.lairs ?? {})).toHaveLength(0);

    const calmState = createHotSeatGame({
      ...baseConfig,
      settingsOverrides: { beastsMode: 'calm' },
    }, 'hotseat-beasts-calm');
    expect(calmState.settings.beastsMode).toBe('calm');
    expect(calmState.beasts?.mode).toBe('calm');
  });

  it('#1830: solo createNewGame scales initial barbarian camp count with map size', () => {
    const small = createNewGame('rome', 'camp-scale-seed', 'small');
    const medium = createNewGame('rome', 'camp-scale-seed', 'medium');
    const large = createNewGame('rome', 'camp-scale-seed', 'large');

    expect(Object.keys(small.barbarianCamps).length).toBeLessThanOrEqual(3);
    expect(Object.keys(medium.barbarianCamps).length).toBeGreaterThan(3);
    expect(Object.keys(medium.barbarianCamps).length).toBeLessThanOrEqual(5);
    expect(Object.keys(large.barbarianCamps).length).toBeGreaterThan(5);
    expect(Object.keys(large.barbarianCamps).length).toBeLessThanOrEqual(8);
  });
});
