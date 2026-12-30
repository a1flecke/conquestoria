import { workingStateOf } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnitVisionBonus } from '@/domain/units/unit-vision.queries';
import { updateAndRefreshVisibility } from '@/domain/units/vision-refresh.commands';
import { createLastSeenTilePresentation, isTrustedObservedLastSeenTile } from '@/domain/visibility/last-seen.queries';
import {
  reconstructLastSeenFromMap,
  refreshLastSeenPresentationsForCiv,
  rememberTilesLearnedSecondHand,
  seeTilesWithOtherEyes,
} from '@/domain/visibility/last-seen.commands';
import {
  applyReconReveals,
  getCivCityVisionBonus,
  withCivilizationContactsFromVisibility,
  withVisionMoveDiagnostics,
} from '@/domain/visibility';
import { processWonderDiscovery } from '@/domain/wonders';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { EventBus, publish } from '@/kernel/event-bus';
import { createUnit } from '@/domain/units/unit-creation.commands';
import {
  createEspionageCivState,
  createSpyFromUnit,
  setDisguise,
} from '@/systems/espionage-system';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { updateVisibility } from '@/domain/visibility/sight.commands';
import { getFreeStandingOwnedUnits, getOwnedUnits, withMajorCiv } from '@/domain/civs';
import { executeUnitMove } from '@/domain/units/movement.commands';
import type { GameState, HexCoord, Unit } from '@/core/types';
import { buildCrowdedGame } from '../../perf/fixtures/crowded-state';
import { owned } from '../../helpers/owned-state';

describe('last-seen-presentation', () => {
  it('recognizes only structurally valid observed snapshots as trusted AI intel', () => {
    const state = createNewGame(undefined, 'trusted-last-seen', 'small');
    const valid = createLastSeenTilePresentation(
      state,
      'player',
      fixtureValue(state.map.tiles['0,0']),
    );

    expect(isTrustedObservedLastSeenTile(valid)).toBe(true);
    expect(isTrustedObservedLastSeenTile({
      ...valid,
      coord: null,
    })).toBe(false);
    expect(isTrustedObservedLastSeenTile({
      ...valid,
      source: 'legacy-reconstructed',
      observedTurn: undefined,
    })).toBe(false);
  });

  it('captures serializable tile presentation for visible tiles', () => {
    const state = createNewGame(undefined, 'last-seen-visible', 'small');
    const tile = fixtureValue(owned(state, 'map').tiles['0,0']);
    tile.terrain = 'forest';
    tile.elevation = 'highland';
    tile.resource = 'deer';
    tile.owner = 'player';
    tile.improvement = 'farm';
    tile.improvementTurnsLeft = 0;

    const snapshot = createLastSeenTilePresentation(state, 'player', tile);

    expect(snapshot).toMatchObject({
      coord: tile.coord,
      terrain: 'forest',
      elevation: 'highland',
      resource: 'deer',
      owner: 'player',
      improvement: 'farm',
      improvementTurnsLeft: 0,
      hasRiver: tile.hasRiver,
      wonder: tile.wonder,
    });
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
  });

  it('bakes hasRail true at capture time for a road tile owned by a civ with railway-expansion', () => {
    const state = createNewGame(undefined, 'last-seen-rail-upgraded', 'small');
    const tile = fixtureValue(owned(state, 'map').tiles['0,0']);
    tile.owner = 'player';
    tile.hasRoad = true;
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('railway-expansion');

    const snapshot = createLastSeenTilePresentation(state, 'player', tile);

    expect(snapshot.hasRail).toBe(true);
  });

  it('bakes hasRail false at capture time for a road tile without railway-expansion (negative)', () => {
    const state = createNewGame(undefined, 'last-seen-rail-not-upgraded', 'small');
    const tile = fixtureValue(owned(state, 'map').tiles['0,0']);
    tile.owner = 'player';
    tile.hasRoad = true;

    const snapshot = createLastSeenTilePresentation(state, 'player', tile);

    expect(snapshot.hasRail).toBe(false);
  });

  it('updates only currently visible tiles for the viewer', () => {
    const state = createNewGame(undefined, 'last-seen-refresh', 'small');
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'visible', '1,0': 'fog' };
    fixtureValue(owned(state, 'map').tiles['0,0']).terrain = 'forest';
    fixtureValue(owned(state, 'map').tiles['1,0']).terrain = 'desert';

    const next = refreshLastSeenPresentationsForCiv(state, 'player');

    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']?.terrain).toBe('forest');
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']?.units).toBeUndefined();
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['1,0']).toBeUndefined();
  });

  it('keeps hot-seat viewers separate', () => {
    const state = createNewGame(undefined, 'last-seen-hotseat', 'small');
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'visible' };
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles = { '0,0': 'fog' };

    const next = refreshLastSeenPresentationsForCiv(state, 'player');

    expect(Object.keys(fixtureValue(next.civilizations.player).visibility.lastSeen ?? {})).toContain('0,0');
    expect(fixtureValue(next.civilizations['ai-1']).visibility.lastSeen?.['0,0']).toBeUndefined();
  });

  it('records trusted, coarse unit intel without transported or concealed units', () => {
    const state = createNewGame(undefined, 'last-seen-units', 'small');
    state.turn = 9;
    const coord = { q: 8, r: 4 };
    const key = '8,4';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { [key]: 'visible' };

    const visible = createUnit('warrior', 'barbarian', coord, state.idCounters);
    visible.id = 'visible-unit';
    visible.health = 45;
    const cargo = createUnit('warrior', 'ai-1', coord, state.idCounters);
    cargo.id = 'cargo-unit';
    cargo.transportId = 'transport-1';
    const concealed = createUnit('warrior', 'ai-1', coord, state.idCounters);
    concealed.id = 'concealed-unit';
    owned(state.civilizations, 'ai-1').civType = 'lothlorien';
    fixtureValue(owned(state, 'map').tiles[key]).terrain = 'forest';
    state.units = {
      ...state.units,
      [visible.id]: visible,
      [cargo.id]: cargo,
      [concealed.id]: concealed,
    };

    // Supply visible intel without placing a viewer-owned detector in the forest.
    for (const playerUnit of getOwnedUnits(state, 'player')) {
      owned(state.units, playerUnit.id).position = { q: 0, r: 0 };
    }

    const next = refreshLastSeenPresentationsForCiv(state, 'player');

    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.[key]).toMatchObject({
      observedTurn: 9,
      source: 'observed',
      units: [{
        id: visible.id,
        owner: 'barbarian',
        type: 'warrior',
        healthBand: 'damaged',
      }],
    });
  });

  it('stores the viewer-facing disguise instead of a spy true identity', () => {
    const state = createNewGame(undefined, 'last-seen-disguise', 'small');
    const coord = { q: 8, r: 4 };
    const key = hexKey(coord);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { [key]: 'visible' };
    const spyUnit = createUnit('spy_scout', 'ai-1', coord, state.idCounters);
    spyUnit.id = 'disguised-spy';
    state.units[spyUnit.id] = spyUnit;
    owned(state.civilizations, 'ai-1').units.push(spyUnit.id);
    const created = createSpyFromUnit(
      createEspionageCivState(),
      spyUnit.id,
      'ai-1',
      'spy_scout',
      'last-seen-disguise',
    );
    state.espionage = {
      'ai-1': setDisguise(created.state, spyUnit.id, 'barbarian'),
    };

    const next = refreshLastSeenPresentationsForCiv(state, 'player');

    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.[key]?.units).toContainEqual(
      expect.objectContaining({
        id: spyUnit.id,
        owner: 'barbarian',
        type: 'warrior',
      }),
    );
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.[key]?.units)
      .not.toContainEqual(expect.objectContaining({ type: 'spy_scout' }));
  });

  it('records the same city as a single-tile capture, the first in roster order when two share a tile (#1934)', () => {
    const state = createNewGame(undefined, 'last-seen-city-index', 'small');
    const city = (id: string, name: string, q: number) => ({
      id, name, owner: 'ai-1', position: { q, r: 0 }, population: 2, buildings: ['walls'],
      productionQueue: [], productionProgress: 0, food: 0, foodNeeded: 10, workedTiles: [], ownedTiles: [{ q, r: 0 }],
      focus: 'balanced' as const, maturity: 'outpost' as const, unrestLevel: 0 as const, unrestTurns: 0, spyUnrestBonus: 0,
    });
    state.cities.first = city('first', 'First', 0);
    state.cities.second = city('second', 'Second', 0);
    state.cities.other = city('other', 'Other', 2);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'visible', '1,0': 'visible', '2,0': 'visible' };

    const next = refreshLastSeenPresentationsForCiv(state, 'player');

    for (const key of ['0,0', '1,0', '2,0']) {
      expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.[key])
        .toStrictEqual(createLastSeenTilePresentation(state, 'player', fixtureValue(state.map.tiles[key])));
    }
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']?.city?.id).toBe('first');
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['2,0']?.city?.id).toBe('other');
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['1,0']?.city).toBeUndefined();
  });

  it('does not update fogged city presentation from live city changes', () => {
    const state = createNewGame(undefined, 'last-seen-city', 'small');
    state.cities.enemyCity = {
      id: 'enemyCity',
      name: 'Old City',
      owner: 'ai-1',
      position: { q: 0, r: 0 },
      population: 2,
      buildings: [],
      productionQueue: ['warrior'],
      productionProgress: 0,
      food: 0,
      foodNeeded: 10,
      workedTiles: [],
      ownedTiles: [{ q: 0, r: 0 }],
      focus: 'balanced',
      maturity: 'outpost',
      unrestLevel: 0,
      unrestTurns: 0,
      spyUnrestBonus: 0,
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'visible' };
    let next = workingStateOf(refreshLastSeenPresentationsForCiv(state, 'player'));

    owned(owned(next.civilizations, 'player'), 'visibility').tiles = { '0,0': 'fog' };
    next.cities.enemyCity = { ...fixtureValue(next.cities.enemyCity), name: 'Live City', owner: 'player', population: 9 };
    next = workingStateOf(refreshLastSeenPresentationsForCiv(next, 'player'));

    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']?.city).toEqual({
      id: 'enemyCity',
      name: 'Old City',
      owner: 'ai-1',
      population: 2,
      defense: 'open',
      hpBand: 'healthy',
    });
  });
});

describe('updateAndRefreshVisibility', () => {
  it('#1199: returns a new GameState and leaves the input untouched', () => {
    const state = createNewGame(undefined, 'atomic-helper-purity', 'small');
    // Plant a stale visible tile that the refresh must downgrade; this makes the
    // mutation observable instead of a net no-op.
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['99,99'] = 'visible';
    const before = structuredClone(state);

    const next = updateAndRefreshVisibility(state, 'player');

    expect(state).toEqual(before);
    expect(next).not.toBe(state);
    expect(fixtureValue(next.civilizations.player).visibility.tiles['99,99']).toBe('fog');
  });

  it('populates lastSeen for all visible tiles', () => {
    const state = createNewGame(undefined, 'atomic-helper-visible', 'small');
    // Clear any snapshots from game init so we prove the helper re-populates them
    owned(owned(state.civilizations, 'player'), 'visibility').lastSeen = {};

    const next = updateAndRefreshVisibility(state, 'player');

    const visibleKeys = Object.entries(fixtureValue(next.civilizations.player).visibility.tiles)
      .filter(([, v]) => v === 'visible')
      .map(([k]) => k);
    expect(visibleKeys.length).toBeGreaterThan(0);
    const { lastSeen } = fixtureValue(next.civilizations.player).visibility;
    expect(visibleKeys.filter(key => !lastSeen?.[key])).toEqual([]);
  });

  it('preserves existing fog snapshots and does not clear them', () => {
    const state = createNewGame(undefined, 'atomic-helper-fog', 'small');
    // Plant a fog snapshot at a fake key — the helper must not wipe it
    owned(owned(state.civilizations, 'player'), 'visibility').lastSeen = {
      '99,99': {
        coord: { q: 99, r: 99 },
        terrain: 'plains',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        owner: null,
        hasRiver: false,
        wonder: null,
      },
    };

    const next = updateAndRefreshVisibility(state, 'player');

    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['99,99']?.terrain).toBe('plains');
  });
});

describe('reconstructLastSeenFromMap', () => {
  it('populates lastSeen for fogged tiles that have no snapshot (old-save migration)', () => {
    const state = createNewGame(undefined, 'reconstruct-fog', 'small');

    // Mark a known tile as fog with no snapshot
    fixtureValue(owned(state, 'map').tiles['0,0']).terrain = 'desert';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['0,0'] = 'fog';
    owned(owned(state.civilizations, 'player'), 'visibility').lastSeen = {};

    const next = reconstructLastSeenFromMap(state, 'player');

    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']?.terrain).toBe('desert');
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']).toMatchObject({
      source: 'legacy-reconstructed',
    });
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']?.observedTurn).toBeUndefined();
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']?.units).toBeUndefined();
  });

  it('does not overwrite existing lastSeen entries or snapshot unexplored tiles', () => {
    const state = createNewGame(undefined, 'reconstruct-preserve', 'small');

    // Pre-existing snapshot at '0,0' (fog)
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['0,0'] = 'fog';
    owned(owned(state.civilizations, 'player'), 'visibility').lastSeen = {
      '0,0': {
        coord: { q: 0, r: 0 },
        terrain: 'forest',
        elevation: 'highland',
        resource: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        owner: null,
        hasRiver: false,
        wonder: null,
      },
    };
    // Unexplored tile — must not get a snapshot
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['1,0'] = 'unexplored';

    const next = reconstructLastSeenFromMap(state, 'player');

    // Existing snapshot must be unchanged
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']?.terrain).toBe('forest');
    // Unexplored tile must remain absent
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['1,0']).toBeUndefined();
  });
});

// #1934: a refresh given the visibility update visits only the revealed tiles; it must equal the full map walk,
// key order included (new keys are added in map key order).
describe('refreshLastSeenPresentationsForCiv with the visibility update (#1934)', () => {
  function walkAndRevealed(state: GameState, civId: string): { walked: GameState; revealed: GameState } {
    const civ = state.civilizations[civId]!;
    const update = updateVisibility(civ.visibility, getOwnedUnits(state, civId), state.map);
    const next: GameState = {
      ...state,
      civilizations: { ...state.civilizations, [civId]: { ...civ, visibility: update.visibility } },
    };
    return {
      walked: refreshLastSeenPresentationsForCiv(next, civId),
      revealed: refreshLastSeenPresentationsForCiv(next, civId, update),
    };
  }

  function expectSameMemory(walked: GameState, revealed: GameState, civId: string): void {
    const a = walked.civilizations[civId]!.visibility.lastSeen ?? {};
    const b = revealed.civilizations[civId]!.visibility.lastSeen ?? {};
    expect(Object.keys(b)).toEqual(Object.keys(a));
    expect(b).toEqual(a);
  }

  it('equals the map walk as units move, with old, new and interleaved keys', () => {
    let state = createNewGame(undefined, 'last-seen-revealed-keys', 'small');
    const civId = 'player';
    const unitId = getOwnedUnits(state, civId)[0]!.id;
    const start = state.units[unitId]!.position;
    // Keep only every third remembered tile, so revealed tiles mix remembered and new ones.
    const memory = state.civilizations[civId]!.visibility.lastSeen ?? {};
    owned(owned(state.civilizations, civId), 'visibility').lastSeen = draftOf(Object.fromEntries(
      Object.entries(memory).filter((_, index) => index % 3 === 0),
    ));
    let newKeysSeen = 0;
    for (let step = 0; step < 6; step++) {
      const position = { q: start.q + step, r: start.r - Math.floor(step / 2) };
      state = { ...state, units: { ...state.units, [unitId]: { ...state.units[unitId]!, position } } };
      const before = Object.keys(state.civilizations[civId]!.visibility.lastSeen ?? {}).length;
      const { walked, revealed } = walkAndRevealed(state, civId);
      expectSameMemory(walked, revealed, civId);
      newKeysSeen += Object.keys(walked.civilizations[civId]!.visibility.lastSeen ?? {}).length - before;
      state = workingStateOf(walked);
    }
    expect(newKeysSeen).toBeGreaterThan(1);
  });

  it('walks the map when the state no longer holds the update\'s visibility', () => {
    const state = createNewGame(undefined, 'last-seen-stale-update', 'small');
    const civ = state.civilizations.player!;
    const update = updateVisibility(civ.visibility, getOwnedUnits(state, 'player'), state.map);
    const tiles = { ...update.visibility.tiles };
    const far = Object.keys(state.map.tiles).find(key => tiles[key] !== 'visible')!;
    tiles[far] = 'visible';
    const next: GameState = {
      ...state,
      civilizations: { ...state.civilizations, player: { ...civ, visibility: { ...update.visibility, tiles } } },
    };

    const refreshed = refreshLastSeenPresentationsForCiv(next, 'player', update);

    expect(Object.keys(refreshed.civilizations.player!.visibility.lastSeen ?? {})).toContain(far);
    expect(refreshed).toEqual(refreshLastSeenPresentationsForCiv(next, 'player'));
  });

  it('walks the map when a revealed key does not name its own tile', () => {
    const state = createNewGame(undefined, 'last-seen-moved-coord', 'small');
    const civ = state.civilizations.player!;
    const update = updateVisibility(civ.visibility, getOwnedUnits(state, 'player'), state.map);
    const revealedKey = update.visibleKeys[0]!;
    const otherKey = Object.keys(state.map.tiles).find(key => !update.visibleKeys.includes(key))!;
    // The tile stored under `otherKey` claims the revealed coordinate; the walk remembers it under its own key.
    const tiles = { ...state.map.tiles, [otherKey]: { ...state.map.tiles[otherKey]!, coord: state.map.tiles[revealedKey]!.coord } };
    tiles[revealedKey] = { ...tiles[revealedKey]!, coord: { q: 999, r: 999 } };
    const next: GameState = {
      ...state,
      map: { ...state.map, tiles },
      civilizations: { ...state.civilizations, player: { ...civ, visibility: update.visibility } },
    };

    const refreshed = refreshLastSeenPresentationsForCiv(next, 'player', update);

    expect(refreshed).toEqual(refreshLastSeenPresentationsForCiv(next, 'player'));
  });
});

// #1934: interrogation's map intel turned unexplored tiles into fog with no memory of them, so every load rebuilt one
// ('legacy-reconstructed') and a reloaded game diverged from a live one.
describe('rememberTilesLearnedSecondHand (#1934)', () => {
  function setup() {
    const state = createNewGame(undefined, 'second-hand-map', 'small');
    const visibility = owned(owned(state.civilizations, 'player'), 'visibility');
    visibility.tiles = { ...visibility.tiles, '0,0': 'unexplored', '1,0': 'visible', '2,0': 'fog' };
    visibility.lastSeen = {};
    fixtureValue(owned(state, 'map').tiles['0,0']).terrain = 'desert';
    return state;
  }

  it('turns an unexplored tile into fog with a memory of how it stands now', () => {
    const state = setup();
    const next = rememberTilesLearnedSecondHand(state, 'player', [{ q: 0, r: 0 }]);

    expect(fixtureValue(next.civilizations.player).visibility.tiles['0,0']).toBe('fog');
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']).toMatchObject({
      terrain: 'desert', source: 'observed', observedTurn: state.turn,
    });
  });

  it('leaves no fogged tile without a memory, so a load has nothing to reconstruct', () => {
    const next = rememberTilesLearnedSecondHand(setup(), 'player', [{ q: 0, r: 0 }]);
    const reloaded = reconstructLastSeenFromMap(structuredClone(next), 'player');

    expect(fixtureValue(reloaded.civilizations.player).visibility.lastSeen?.['0,0'])
      .toEqual(fixtureValue(next.civilizations.player).visibility.lastSeen?.['0,0']);
  });

  it('never downgrades a tile the viewer sees now, nor touches a tile it has already explored', () => {
    const state = setup();
    const next = rememberTilesLearnedSecondHand(state, 'player', [{ q: 1, r: 0 }, { q: 2, r: 0 }]);

    expect(fixtureValue(next.civilizations.player).visibility.tiles['1,0']).toBe('visible');
    expect(fixtureValue(next.civilizations.player).visibility.tiles['2,0']).toBe('fog');
    expect(fixtureValue(next.civilizations.player).visibility.lastSeen).toEqual({});
  });

  it('does not write into the state it was given', () => {
    const state = setup();
    const before = structuredClone(fixtureValue(state.civilizations.player).visibility);
    rememberTilesLearnedSecondHand(state, 'player', [{ q: 0, r: 0 }]);

    expect(fixtureValue(state.civilizations.player).visibility).toEqual(before);
  });
});

// #1985: a spy's view (scout_area, a stationed or infiltrated spy) was written as visible alone, so once it faded to fog
// the tile had no memory; every load fills a memoryless fogged tile, so a reloaded game diverged from a live one.
describe('seeTilesWithOtherEyes', () => {
  it('remembers a tile it reveals, so it fades to fog with the memory a reload keeps', () => {
    const state = createNewGame(undefined, 'other-eyes', 'small');
    const civ = state.civilizations.player!;
    const coord = Object.values(state.map.tiles).map(tile => tile.coord)
      .find(c => (civ.visibility.tiles[hexKey(c)] ?? 'unexplored') === 'unexplored')!;

    const seen = seeTilesWithOtherEyes(state, 'player', [coord]);
    const visibility = seen.civilizations.player!.visibility;
    expect(visibility.tiles[hexKey(coord)]).toBe('visible');
    expect(Object.keys(visibility.lastSeen ?? {})).toContain(hexKey(coord));

    const faded = updateVisibility(visibility, getOwnedUnits(seen, 'player'), seen.map,
      Object.values(seen.cities).filter(city => city.owner === 'player').map(city => city.position)).visibility;
    expect(faded.tiles[hexKey(coord)]).toBe('fog');
    const afterFade = { ...seen, civilizations: { ...seen.civilizations, player: { ...seen.civilizations.player!, visibility: faded } } };
    const reconstructed = reconstructLastSeenFromMap(afterFade, 'player');
    expect(reconstructed.civilizations.player!.visibility.lastSeen).toEqual(afterFade.civilizations.player!.visibility.lastSeen);
  });

  it('leaves state untouched for a civ with no map', () => {
    const state = createNewGame(undefined, 'other-eyes-none', 'small');
    expect(seeTilesWithOtherEyes(state, 'nobody', [{ q: 0, r: 0 }])).toBe(state);
  });
});

describe('#2450 incremental move visibility and last-seen reuse', () => {
  interface RecordedEvent {
    event: string;
    payload: unknown;
  }

  function createEventRecorder(): { bus: EventBus; events: RecordedEvent[] } {
    const bus = new EventBus();
    const events: RecordedEvent[] = [];
    for (const name of [
      'unit:move',
      'fog:revealed',
      'civilization:first-contact',
      'wonder:discovered',
      'village:visited',
    ] as const) {
      bus.on(name, (payload: unknown) => {
        events.push({ event: name, payload });
      });
    }
    return { bus, events };
  }

  function runFullReferenceMove(
    preMoveState: GameState,
    unitId: string,
    to: HexCoord,
    civId: string,
  ): {
    result: ReturnType<typeof executeUnitMove>;
    events: RecordedEvent[];
    fullVisibility: GameState['civilizations'][string]['visibility'];
  } {
    return withVisionMoveDiagnostics(() => {
      const isolated = structuredClone(preMoveState);
      const { bus, events } = createEventRecorder();
      const result = executeUnitMove(isolated, unitId, to, { actor: 'player', civId });
      if (!result.ok) {
        return { result, events, fullVisibility: isolated.civilizations[civId]!.visibility };
      }
      publish(bus, result.events);

      const postMove = result.state;
      const civ = postMove.civilizations[civId]!;
      const cityPositions = civ.cities
        .map(id => postMove.cities[id]?.position)
        .filter((pos): pos is HexCoord => pos !== undefined);
      const plainPreVis = structuredClone(preMoveState.civilizations[civId]!.visibility);
      const fullUpdate = updateVisibility(
        plainPreVis,
        getFreeStandingOwnedUnits(postMove, civId),
        postMove.map,
        cityPositions,
        createUnitVisionBonus(postMove, civId),
        getCivCityVisionBonus(postMove, civId),
      );
      let referenceState = withMajorCiv(postMove, civId, current => ({
        ...current,
        visibility: fullUpdate.visibility,
      }));
      referenceState = refreshLastSeenPresentationsForCiv(referenceState, civId);
      const synced = withCivilizationContactsFromVisibility(referenceState, civId);
      referenceState = synced.state;
      for (const coord of fullUpdate.newlyRevealed) {
        const tile = referenceState.map.tiles[hexKey(coord)];
        if (tile?.wonder) {
          const rewarded = workingStateOf(referenceState);
          processWonderDiscovery(rewarded, civId, tile.wonder);
          referenceState = rewarded;
        }
      }

      return {
        result,
        events,
        fullVisibility: referenceState.civilizations[civId]!.visibility,
      };
    }).result;
  }

  function moveAndAssertParity(
    state: GameState,
    unitId: string,
    to: HexCoord,
    civId = 'player',
  ): GameState {
    const reference = runFullReferenceMove(state, unitId, to, civId);
    const { bus, events } = createEventRecorder();
    const actual = executeUnitMove(state, unitId, to, { actor: 'player', civId });

    expect(actual.ok).toBe(true);
    expect(reference.result.ok).toBe(true);
    if (!actual.ok || !reference.result.ok) {
      throw new Error('Expected both actual and reference moves to succeed');
    }
    publish(bus, actual.events);

    const actualVis = actual.state.civilizations[civId]!.visibility;
    const refVis = reference.result.state.civilizations[civId]!.visibility;

    expect(Object.keys(actualVis.tiles)).toEqual(Object.keys(refVis.tiles));
    expect(actualVis.tiles).toEqual(refVis.tiles);
    expect(Object.keys(actualVis.lastSeen ?? {})).toEqual(Object.keys(refVis.lastSeen ?? {}));
    expect(actualVis.lastSeen).toEqual(refVis.lastSeen);
    expect(actualVis.tiles).toEqual(reference.fullVisibility.tiles);
    expect(actualVis.lastSeen).toEqual(reference.fullVisibility.lastSeen);
    expect(actual.revealedTiles).toEqual(reference.result.revealedTiles);
    expect(actual.discoveredWonders).toEqual(reference.result.discoveredWonders);
    expect(actual.state.civilizations[civId]!.knownCivilizations)
      .toEqual(reference.result.state.civilizations[civId]!.knownCivilizations);
    expect(events).toEqual(reference.events);

    return actual.state;
  }

  function makeFlatGrasslandState(
    width: number,
    height: number,
    wrapsHorizontally: boolean,
    seed: string,
  ): GameState {
    const state = createNewGame(undefined, seed, 'small');
    const draft = workingStateOf(state);
    const tiles: Record<string, GameState['map']['tiles'][string]> = {};
    for (let q = 0; q < width; q++) {
      for (let r = 0; r < height; r++) {
        tiles[hexKey({ q, r })] = {
          coord: { q, r },
          terrain: 'grassland',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          improvementTurnsLeft: 0,
          owner: null,
          hasRiver: false,
          wonder: null,
        };
      }
    }
    draft.map = { width, height, wrapsHorizontally, tiles, rivers: [] };
    draft.units = {};
    draft.cities = {};
    draft.tribalVillages = {};
    draft.barbarianCamps = {};
    for (const civId of Object.keys(draft.civilizations)) {
      const civ = owned(draft.civilizations, civId);
      civ.units = [];
      civ.cities = [];
      civ.knownCivilizations = [];
      civ.visibility = { tiles: {}, lastSeen: {} };
    }
    return draft;
  }

  function addUnit(
    state: GameState,
    civId: string,
    type: Unit['type'],
    position: HexCoord,
    id: string,
    extra: Partial<Unit> = {},
  ): GameState {
    const draft = workingStateOf(state);
    const unit = createUnit(type, civId, position, draft.idCounters);
    unit.id = id;
    unit.movementPointsLeft = 10;
    Object.assign(unit, extra);
    draft.units[id] = unit;
    if (draft.civilizations[civId]) {
      owned(draft.civilizations, civId).units.push(id);
    }
    return draft;
  }

  it('matches full recomputation across overlapping sight, entering and leaving fog, and re-entry', () => {
    let state = makeFlatGrasslandState(16, 12, false, 'vision-overlap');
    state = addUnit(state, 'player', 'scout', { q: 5, r: 5 }, 'scout-a');
    state = addUnit(state, 'player', 'scout', { q: 6, r: 5 }, 'scout-b');
    state = updateAndRefreshVisibility(state, 'player');

    const { result: finalState, diagnostics } = withVisionMoveDiagnostics(() => {
      let current = state;
      current = moveAndAssertParity(current, 'scout-a', { q: 4, r: 5 });
      current = moveAndAssertParity(current, 'scout-a', { q: 3, r: 5 });
      current = moveAndAssertParity(current, 'scout-b', { q: 7, r: 5 });
      current = moveAndAssertParity(current, 'scout-b', { q: 8, r: 5 });
      current = moveAndAssertParity(current, 'scout-a', { q: 4, r: 5 });
      current = moveAndAssertParity(current, 'scout-a', { q: 5, r: 5 });
      return current;
    });

    expect(finalState.units['scout-a']?.position).toEqual({ q: 5, r: 5 });
    expect(diagnostics.moves).toBe(6);
    expect(diagnostics.incrementalSightHits).toBe(6);
    expect(diagnostics.incrementalLastSeenHits).toBe(6);
    expect(diagnostics.sightSourcesVisited).toBe(6);
  });

  it('matches full recomputation across horizontal wrapping seams, including tiny maps', () => {
    let state = makeFlatGrasslandState(6, 6, true, 'vision-wrap');
    state = addUnit(state, 'player', 'scout', { q: 0, r: 2 }, 'wrap-scout');
    state = addUnit(state, 'player', 'warrior', { q: 3, r: 2 }, 'anchor');
    state = updateAndRefreshVisibility(state, 'player');

    const { diagnostics } = withVisionMoveDiagnostics(() => {
      let current = state;
      current = moveAndAssertParity(current, 'wrap-scout', { q: 5, r: 2 });
      current = moveAndAssertParity(current, 'wrap-scout', { q: 4, r: 2 });
      current = moveAndAssertParity(current, 'wrap-scout', { q: 5, r: 2 });
      current = moveAndAssertParity(current, 'wrap-scout', { q: 0, r: 2 });
      return current;
    });

    expect(diagnostics.incrementalSightHits).toBe(4);
    expect(diagnostics.incrementalLastSeenHits).toBe(4);
  });

  it('preserves parity for naval transport cargo and carrier-based aircraft', () => {
    let state = makeFlatGrasslandState(14, 10, false, 'vision-cargo-carrier');
    const draft = workingStateOf(state);
    const coastTiles: Record<string, GameState['map']['tiles'][string]> = {};
    for (const [key, tile] of Object.entries(draft.map.tiles)) {
      coastTiles[key] = { ...tile, terrain: 'coast' };
    }
    draft.map = { ...draft.map, tiles: coastTiles };
    owned(owned(draft.civilizations, 'player'), 'techState').completed.push('navigation', 'astronomy');
    state = draft;
    state = addUnit(state, 'player', 'transport', { q: 4, r: 4 }, 'ship-1', { cargoUnitIds: ['cargo-1'] });
    state = addUnit(state, 'player', 'warrior', { q: 4, r: 4 }, 'cargo-1', { transportId: 'ship-1' });
    state = addUnit(state, 'player', 'carrier', { q: 6, r: 4 }, 'carrier-1');
    state = addUnit(state, 'player', 'biplane', { q: 6, r: 4 }, 'plane-1', {
      airBase: { kind: 'carrier', unitId: 'carrier-1' },
    });
    state = updateAndRefreshVisibility(state, 'player');

    const { result: finalState, diagnostics } = withVisionMoveDiagnostics(() => {
      let current = state;
      current = moveAndAssertParity(current, 'ship-1', { q: 3, r: 4 });
      current = moveAndAssertParity(current, 'carrier-1', { q: 7, r: 4 });
      current = moveAndAssertParity(current, 'carrier-1', { q: 8, r: 4 });
      return current;
    });

    expect(finalState.units['cargo-1']?.position).toEqual({ q: 3, r: 4 });
    expect(finalState.units['plane-1']?.position).toEqual({ q: 8, r: 4 });
    expect(diagnostics.incrementalSightHits).toBe(3);
    expect(diagnostics.incrementalLastSeenHits).toBe(3);
  });

  it('updates already-visible tiles when unit moves reveal or re-conceal forest, submarine, and spy units', () => {
    let state = makeFlatGrasslandState(16, 12, false, 'vision-concealment');
    const draft = workingStateOf(state);
    const updatedTiles: Record<string, GameState['map']['tiles'][string]> = { ...draft.map.tiles };
    updatedTiles['6,5'] = { ...fixtureValue(updatedTiles['6,5']), terrain: 'forest' };
    for (let q = 8; q <= 13; q++) {
      for (let r = 3; r <= 7; r++) {
        const key = hexKey({ q, r });
        updatedTiles[key] = { ...fixtureValue(updatedTiles[key]), terrain: 'ocean' };
      }
    }
    draft.map = { ...draft.map, tiles: updatedTiles };
    owned(draft.civilizations, 'ai-1').civType = 'lothlorien';
    state = draft;

    state = addUnit(state, 'player', 'scout', { q: 4, r: 5 }, 'anchor-land');
    state = addUnit(state, 'player', 'warrior', { q: 4, r: 6 }, 'land-detector');
    state = addUnit(state, 'ai-1', 'warrior', { q: 6, r: 5 }, 'forest-hidden');

    state = addUnit(state, 'ai-1', 'spy_scout', { q: 5, r: 4 }, 'enemy-spy');
    const spyCreated = createSpyFromUnit(createEspionageCivState(), 'enemy-spy', 'ai-1', 'spy_scout', 'vision-concealment');
    const spyDraft = workingStateOf(state);
    spyDraft.espionage = { 'ai-1': setDisguise(spyCreated.state, 'enemy-spy', 'barbarian') };
    state = spyDraft;
    state = addUnit(state, 'player', 'spy_scout', { q: 2, r: 4 }, 'friendly-spy');

    state = addUnit(state, 'player', 'scout', { q: 8, r: 5 }, 'coast-watcher');
    state = addUnit(state, 'player', 'destroyer', { q: 12, r: 5 }, 'asw-ship');
    state = addUnit(state, 'ai-1', 'submarine', { q: 9, r: 5 }, 'enemy-sub');

    state = updateAndRefreshVisibility(state, 'player');

    const { diagnostics } = withVisionMoveDiagnostics(() => {
      let current = state;
      current = moveAndAssertParity(current, 'land-detector', { q: 5, r: 5 });
      expect(current.civilizations.player!.visibility.lastSeen?.['6,5']?.units?.some(u => u.id === 'forest-hidden')).toBe(true);
      current = moveAndAssertParity(current, 'land-detector', { q: 4, r: 6 });
      expect(current.civilizations.player!.visibility.lastSeen?.['6,5']?.units).toBeUndefined();

      current = moveAndAssertParity(current, 'friendly-spy', { q: 4, r: 4 });
      expect(current.civilizations.player!.visibility.lastSeen?.['5,4']?.units).toContainEqual(
        expect.objectContaining({ id: 'enemy-spy', type: 'spy_scout', owner: 'ai-1' }),
      );
      current = moveAndAssertParity(current, 'friendly-spy', { q: 1, r: 4 });
      expect(current.civilizations.player!.visibility.lastSeen?.['5,4']?.units).toContainEqual(
        expect.objectContaining({ id: 'enemy-spy', type: 'warrior', owner: 'barbarian' }),
      );

      current = moveAndAssertParity(current, 'asw-ship', { q: 10, r: 5 });
      expect(current.civilizations.player!.visibility.lastSeen?.['9,5']?.units?.some(u => u.id === 'enemy-sub')).toBe(true);
      current = moveAndAssertParity(current, 'asw-ship', { q: 13, r: 5 });
      expect(current.civilizations.player!.visibility.lastSeen?.['9,5']?.units).toBeUndefined();
      return current;
    });

    expect(diagnostics.incrementalSightHits).toBe(6);
    expect(diagnostics.incrementalLastSeenHits).toBe(6);
  });

  it('matches full recomputation with coastal city bonus, tech vision bonus, contact, and wonder discovery', () => {
    let state = makeFlatGrasslandState(16, 12, false, 'vision-bonus-contact-wonder');
    const draft = workingStateOf(state);
    owned(draft.civilizations, 'player').civType = 'england';
    owned(owned(draft.civilizations, 'player'), 'techState').completed.push('optics');
    draft.map = {
      ...draft.map,
      tiles: {
        ...draft.map.tiles,
        '2,2': { ...fixtureValue(draft.map.tiles['2,2']), terrain: 'coast' },
        '10,5': { ...fixtureValue(draft.map.tiles['10,5']), wonder: 'grand_canyon' },
      },
    };
    draft.cities['city-1'] = {
      id: 'city-1',
      name: 'London',
      owner: 'player',
      position: { q: 3, r: 2 },
      population: 3,
      buildings: [],
      productionQueue: [],
      productionProgress: 0,
      food: 0,
      foodNeeded: 10,
      workedTiles: [],
      ownedTiles: [{ q: 3, r: 2 }],
      focus: 'balanced',
      maturity: 'outpost',
      unrestLevel: 0,
      unrestTurns: 0,
      spyUnrestBonus: 0,
    };
    owned(draft.civilizations, 'player').cities.push('city-1');
    state = draft;

    state = addUnit(state, 'player', 'scout', { q: 5, r: 5 }, 'explorer');
    state = addUnit(state, 'ai-1', 'warrior', { q: 11, r: 5 }, 'foreign-unit');
    state = updateAndRefreshVisibility(state, 'player');

    let current = state;
    current = moveAndAssertParity(current, 'explorer', { q: 6, r: 5 });
    current = moveAndAssertParity(current, 'explorer', { q: 7, r: 5 });
    current = moveAndAssertParity(current, 'explorer', { q: 8, r: 5 });

    expect(current.civilizations.player!.knownCivilizations).toContain('ai-1');
    expect(current.discoveredWonders?.grand_canyon).toBe('player');
  });

  it('falls back cleanly after recon overlays and stays pure across branching lookahead moves', () => {
    let state = makeFlatGrasslandState(14, 10, false, 'vision-fallback-branch');
    state = addUnit(state, 'player', 'scout', { q: 5, r: 5 }, 'branch-scout');
    state = updateAndRefreshVisibility(state, 'player');

    const branchA = moveAndAssertParity(state, 'branch-scout', { q: 6, r: 5 });
    const branchB = moveAndAssertParity(state, 'branch-scout', { q: 4, r: 5 });
    expect(branchA.units['branch-scout']?.position).toEqual({ q: 6, r: 5 });
    expect(branchB.units['branch-scout']?.position).toEqual({ q: 4, r: 5 });

    const withReconDraft = workingStateOf(branchA);
    withReconDraft.reconReveals = [{
      ownerCivId: 'player',
      center: { q: 12, r: 8 },
      range: 1,
      expiresAtTurn: withReconDraft.turn,
    }];
    const withRecon = applyReconReveals(withReconDraft, 'player');
    const { diagnostics } = withVisionMoveDiagnostics(() => moveAndAssertParity(withRecon, 'branch-scout', { q: 7, r: 5 }));
    expect(diagnostics.fullSightFallbacks).toBe(1);
  });

  it('reduces sight sources and last-seen work per move on the crowded AI round fixture', () => {
    const crowded = buildCrowdedGame({ entityScale: 1 });
    const { result, diagnostics } = withVisionMoveDiagnostics(() =>
      processNonHumanMajorRound(crowded, new EventBus()),
    );

    expect(result.planningErrors).toEqual([]);
    expect(diagnostics.moves).toBeGreaterThan(10);
    expect(diagnostics.incrementalSightHits).toBeGreaterThan(0);
    expect(diagnostics.incrementalLastSeenHits).toBeGreaterThan(0);
    expect(diagnostics.sightSourcesVisited / diagnostics.moves).toBeLessThan(8);
  }, 60_000);

  it('handles multi-step movement on a real generated map with full parity', () => {
    let state: GameState = createNewGame(undefined, 'vision-real-map-parity', 'small');
    const playerUnits = getFreeStandingOwnedUnits(state, 'player');
    const mover = playerUnits[0]!;
    state = updateAndRefreshVisibility(state, 'player');

    let current: GameState = state;
    for (let step = 0; step < 3; step++) {
      const live = current.units[mover.id]!;
      const draft = workingStateOf(current);
      owned(draft.units, mover.id).movementPointsLeft = 6;
      current = draft;
      const neighbors = mapNeighbors(current.map, live.position);
      let moved = false;
      for (const nextCoord of neighbors) {
        const probe = executeUnitMove(current, mover.id, nextCoord, { actor: 'player', civId: 'player' });
        if (probe.ok) {
          current = moveAndAssertParity(current, mover.id, nextCoord, 'player');
          moved = true;
          break;
        }
      }
      if (!moved) break;
    }
  });
});
