import { workingStateOf } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { updateAndRefreshVisibility } from '@/systems/civ-vision-refresh';
import { createLastSeenTilePresentation, isTrustedObservedLastSeenTile } from '@/domain/visibility/last-seen.queries';
import {
  reconstructLastSeenFromMap,
  refreshLastSeenPresentationsForCiv,
  rememberTilesLearnedSecondHand,
  seeTilesWithOtherEyes,
} from '@/domain/visibility/last-seen.commands';
import { createUnit } from '@/systems/unit-lifecycle';
import {
  createEspionageCivState,
  createSpyFromUnit,
  setDisguise,
} from '@/systems/espionage-system';
import { hexKey } from '@/kernel/hex-utils';
import { updateVisibility } from '@/domain/visibility/sight.commands';
import { getOwnedUnits } from '@/domain/civs/unit-ownership.queries';
import type { GameState } from '@/core/types';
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

    const visible = createUnit('warrior', 'ai-1', coord, state.idCounters);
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

    // Keep viewer pieces away so Lothlorien's enemy unit remains concealed.
    const playerUnit = owned(state.units, fixtureValue(state.civilizations.player).units.find(id => state.units[id])!);
    playerUnit.position = { q: 0, r: 0 };
    visible.owner = 'player';

    const next = refreshLastSeenPresentationsForCiv(state, 'player');

    expect(fixtureValue(next.civilizations.player).visibility.lastSeen?.[key]).toMatchObject({
      observedTurn: 9,
      source: 'observed',
      units: [{
        id: visible.id,
        owner: 'player',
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
