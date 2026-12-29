import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { buildSelectedUnitHighlights } from '@/application/map-intents/selected-unit-highlights';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { resolveMapTapIntent } from '@/application/map-intents/map-tap-intent';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('selected-unit-highlights', () => {
  it('highlights visible coastal targets for a selected unit aboard a transport', () => {
    const state = createNewGame(undefined, 'embarked-highlight', 'small');
    state.currentPlayer = 'player';
    owned(state, 'map').tiles['1,1'] = { ...draftOf(fixtureValue(state.map.tiles['1,1'])), terrain: 'coast' };
    owned(state, 'map').tiles['2,1'] = { ...draftOf(fixtureValue(state.map.tiles['2,1'])), terrain: 'plains' };
    state.units = {
      transport: {
        ...createUnit('troop_transport', 'player', { q: 1, r: 1 }, mkC()),
        id: 'transport', cargoUnitIds: ['cargo'],
      },
      cargo: {
        ...createUnit('warrior', 'player', { q: 1, r: 1 }, mkC()),
        id: 'cargo', transportId: 'transport', movementPointsLeft: 2,
      },
      enemy: { ...createUnit('warrior', 'ai-1', { q: 2, r: 1 }, mkC()), id: 'enemy' },
    };
    owned(state.civilizations, 'player').units = ['transport', 'cargo'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '1,1': 'visible', '2,1': 'visible' };

    expect(buildSelectedUnitHighlights(state, 'cargo').highlights).toContainEqual({
      coord: { q: 2, r: 1 }, type: 'attack',
    });
  });

  // #974: a city is highlighted when the resolver has ANY legal action against it, replacing
  // the old `domain === 'naval'` guess. That guess highlighted a city for a Frigate whose tap
  // then produced a rejected move, and hid it from land ranged units that can now bombard.
  it('highlights a hostile city for any unit with a legal action, and not for one without', () => {
    const state = createNewGame(undefined, 'naval-city-highlight', 'small');
    state.currentPlayer = 'player';
    state.units = {
      ship: { ...createUnit('frigate', 'player', { q: 1, r: 1 }, mkC()), id: 'ship', movementPointsLeft: 3 },
      catapult: { ...createUnit('catapult', 'player', { q: 1, r: 2 }, mkC()), id: 'catapult', movementPointsLeft: 2 },
      scout: { ...createUnit('scout', 'player', { q: 5, r: 5 }, mkC()), id: 'scout', movementPointsLeft: 2 },
    };
    owned(state.civilizations, 'player').units = ['ship', 'catapult', 'scout'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '1,1': 'visible', '1,2': 'visible', '2,1': 'visible', '5,5': 'visible' };
    const city = foundCity('ai-1', { q: 2, r: 1 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'ai-1').cities = [city.id];

    // In range and able to bombard.
    expect(buildSelectedUnitHighlights(state, 'ship').highlights).toContainEqual({ coord: { q: 2, r: 1 }, type: 'attack' });
    expect(buildSelectedUnitHighlights(state, 'catapult').highlights).toContainEqual({ coord: { q: 2, r: 1 }, type: 'attack' });
    // Far away, and a Scout cannot bombard anyway -- no highlight, no lie.
    expect(buildSelectedUnitHighlights(state, 'scout').highlights).not.toContainEqual({ coord: { q: 2, r: 1 }, type: 'attack' });
  });

  // #843: an undefended enemy city radiates no Zone of Control (unlike a hostile unit), so
  // it was previously treated as ordinary walkable terrain -- highlighted "reachable" from
  // arbitrarily far away, with the BFS walking straight through it to tiles beyond. Tapping
  // that false highlight while not yet adjacent produced a confusing "Move adjacent, then
  // use the city assault action" rejection despite the tile appearing reachable.
  it('excludes a non-adjacent undefended enemy city (and tiles beyond it) from movementRange/highlights', () => {
    const state = createNewGame(undefined, 'undefended-city-highlight', 'small');
    state.currentPlayer = 'player';
    for (const key of ['0,0', '1,0', '2,0', '3,0']) {
      owned(state, 'map').tiles[key] = { ...draftOf(fixtureValue(state.map.tiles[key])), terrain: 'plains' };
    }
    state.units = {
      scout: { ...createUnit('scout', 'player', { q: 0, r: 0 }, mkC()), id: 'scout', movementPointsLeft: 3 },
    };
    owned(state.civilizations, 'player').units = ['scout'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'visible', '1,0': 'visible', '2,0': 'visible', '3,0': 'visible' };
    const city = foundCity('ai-1', { q: 2, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'ai-1').cities = [city.id];

    const result = buildSelectedUnitHighlights(state, 'scout');
    const movementKeys = result.movementRange.map(hexKey);
    const highlightKeys = result.highlights.map(h => hexKey(h.coord));

    expect(movementKeys).not.toContain('2,0');
    expect(movementKeys).not.toContain('3,0');
    expect(highlightKeys).not.toContain('2,0');
    expect(highlightKeys).not.toContain('3,0');
  });

  // #965: a pirate coastal-enclave anchors on land but is razed only by a warship from the
  // sea. A land unit must never see its anchor as a move (or attack) highlight -- not even
  // when adjacent -- so the tap surfaces a plain "assault it by sea" explanation instead of
  // walking the unit onto the structure.
  it('never highlights a pirate coastal-enclave anchor as reachable for an adjacent land unit', () => {
    const state = createNewGame(undefined, 'pirate-enclave-highlight', 'small');
    state.currentPlayer = 'player';
    for (const key of ['0,0', '1,0', '2,0']) {
      owned(state, 'map').tiles[key] = { ...draftOf(fixtureValue(state.map.tiles[key])), terrain: 'plains' };
    }
    state.units = {
      scout: { ...createUnit('scout', 'player', { q: 1, r: 0 }, mkC()), id: 'scout', movementPointsLeft: 3 },
    };
    owned(state.civilizations, 'player').units = ['scout'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'visible', '1,0': 'visible', '2,0': 'visible' };
    state.pirates = {
      version: 1, factions: {
        'pirate-1': {
          id: 'pirate-1', name: 'The Salt Reavers', spawnedRound: 1, behavior: 'raiding',
          maritimeStage: 2, notoriety: 2, shipIds: [],
          headquarters: { kind: 'coastal-enclave', position: { q: 2, r: 0 }, integrity: 100, maxIntegrity: 100 },
          tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null,
          transitionGuards: { emittedEventKeys: [] },
        },
      },
      history: [], pressure: { value: 0, suppression: [] }, intelByCiv: {},
      nextSpawnCheckTurn: 0, activatedTurn: null, activationWarningDeliveredByCiv: {},
    };

    const result = buildSelectedUnitHighlights(state, 'scout');
    expect(result.movementRange.map(hexKey)).not.toContain('2,0');
    expect(result.highlights.map(h => hexKey(h.coord))).not.toContain('2,0');
  });

  it('still highlights an undefended enemy city as reachable once the unit is actually adjacent', () => {
    const state = createNewGame(undefined, 'undefended-city-adjacent-highlight', 'small');
    state.currentPlayer = 'player';
    for (const key of ['0,0', '1,0']) {
      owned(state, 'map').tiles[key] = { ...draftOf(fixtureValue(state.map.tiles[key])), terrain: 'plains' };
    }
    state.units = {
      scout: { ...createUnit('scout', 'player', { q: 0, r: 0 }, mkC()), id: 'scout', movementPointsLeft: 3 },
    };
    owned(state.civilizations, 'player').units = ['scout'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'visible', '1,0': 'visible' };
    const city = foundCity('ai-1', { q: 1, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'ai-1').cities = [city.id];

    const result = buildSelectedUnitHighlights(state, 'scout');

    expect(result.movementRange.map(hexKey)).toContain('1,0');
  });

  it('marks visible ZOC terminal destinations with a non-attack movement highlight', () => {
    const state = createNewGame(undefined, 'zoc-highlight', 'small');
    state.currentPlayer = 'player';
    state.units = {
      mover: { ...createUnit('warrior', 'player', { q: 4, r: 5 }, mkC()), id: 'mover', movementPointsLeft: 2 },
      enemy: { ...createUnit('warrior', 'ai-1', { q: 6, r: 4 }, mkC()), id: 'enemy' },
    };
    owned(state.civilizations, 'player').units = ['mover'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = {
      '4,5': 'visible', '5,5': 'visible', '6,4': 'visible',
    };

    const result = buildSelectedUnitHighlights(state, 'mover');

    expect(result.zocLimitedRange).toContainEqual({ q: 5, r: 5 });
    expect(result.highlights).toContainEqual({ coord: { q: 5, r: 5 }, type: 'zoc-limited' });
  });

  it('removes the zone-of-control warning input after the active hot-seat player kills the nearby enemy', () => {
    const state = createNewGame(undefined, 'zoc-clears-after-combat', 'small');
    state.currentPlayer = 'ai-1';
    state.hotSeat = {
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Player One', slotId: 'player', civType: 'rome', isHuman: true },
        { name: 'Player Two', slotId: 'ai-1', civType: 'egypt', isHuman: true },
      ],
    };
    state.units = {
      mover: { ...createUnit('warrior', 'ai-1', { q: 4, r: 5 }, mkC()), id: 'mover', movementPointsLeft: 2 },
      enemy: { ...createUnit('warrior', 'player', { q: 6, r: 4 }, mkC()), id: 'enemy' },
    };
    owned(state.civilizations, 'player').units = ['enemy'];
    owned(state.civilizations, 'ai-1').units = ['mover'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles = {
      '4,5': 'visible', '5,5': 'visible', '6,4': 'visible',
    };

    expect(buildSelectedUnitHighlights(state, 'mover').zocLimitedRange).not.toEqual([]);

    delete state.units.enemy;

    expect(buildSelectedUnitHighlights(state, 'mover').zocLimitedRange).toEqual([]);
  });

  it('marks legal non-combat land exits as water-recovery without changing movement truth', () => {
    const state = createNewGame(undefined, 'water-recovery-highlight', 'small');
    state.currentPlayer = 'player';
    state.units = {
      warrior: {
        ...createUnit('warrior', 'player', { q: 1, r: 1 }, mkC()),
        id: 'warrior',
        movementPointsLeft: 2,
      },
    };
    owned(state.civilizations, 'player').units = ['warrior'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '1,1': 'visible', '2,1': 'visible' };
    owned(state, 'map').tiles['1,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['1,1'])),
      coord: { q: 1, r: 1 },
      terrain: 'coast',
    };
    owned(state, 'map').tiles['2,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,1'])),
      coord: { q: 2, r: 1 },
      terrain: 'plains',
    };

    const result = buildSelectedUnitHighlights(state, 'warrior');

    expect(result.waterRecovery.kind).toBe('recoverable');
    expect(result.movementRange.map(hexKey)).toContain('2,1');
    expect(result.highlights).toContainEqual({
      coord: { q: 2, r: 1 },
      type: 'water-recovery',
    });
  });

  it('derives recovery for the active hot-seat player instead of a hardcoded owner', () => {
    const state = createNewGame(undefined, 'water-recovery-hot-seat-viewer', 'small');
    state.currentPlayer = 'ai-1';
    state.hotSeat = {
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Player One', slotId: 'player', civType: 'generic', isHuman: true },
        { name: 'Player Two', slotId: 'ai-1', civType: 'generic', isHuman: true },
      ],
    };
    state.units = {
      warrior: {
        ...createUnit('warrior', 'ai-1', { q: 1, r: 1 }, mkC()),
        id: 'warrior',
        movementPointsLeft: 2,
      },
    };
    owned(state.civilizations, 'player').units = [];
    owned(state.civilizations, 'ai-1').units = ['warrior'];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles = { '1,1': 'visible', '2,1': 'visible' };
    owned(state, 'map').tiles['1,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['1,1'])),
      coord: { q: 1, r: 1 },
      terrain: 'coast',
    };
    owned(state, 'map').tiles['2,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,1'])),
      coord: { q: 2, r: 1 },
      terrain: 'plains',
    };

    const result = buildSelectedUnitHighlights(state, 'warrior');

    expect(result.waterRecovery.kind).toBe('recoverable');
    expect(result.highlights).toContainEqual({
      coord: { q: 2, r: 1 },
      type: 'water-recovery',
    });
  });

  it('keeps hostile land targets as attack highlights during water recovery', () => {
    const state = createNewGame(undefined, 'water-recovery-attack', 'small');
    state.currentPlayer = 'player';
    state.units = {
      warrior: {
        ...createUnit('warrior', 'player', { q: 1, r: 1 }, mkC()),
        id: 'warrior',
        movementPointsLeft: 2,
      },
      enemy: {
        ...createUnit('warrior', 'ai-1', { q: 2, r: 1 }, mkC()),
        id: 'enemy',
      },
    };
    owned(state.civilizations, 'player').units = ['warrior'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '1,1': 'visible', '2,1': 'visible' };
    owned(state, 'map').tiles['1,1'] = { ...draftOf(fixtureValue(state.map.tiles['1,1'])), terrain: 'coast' };
    owned(state, 'map').tiles['2,1'] = { ...draftOf(fixtureValue(state.map.tiles['2,1'])), terrain: 'plains' };

    const result = buildSelectedUnitHighlights(state, 'warrior');

    expect(result.highlights).toContainEqual({
      coord: { q: 2, r: 1 },
      type: 'attack',
    });
    expect(result.highlights).not.toContainEqual({
      coord: { q: 2, r: 1 },
      type: 'water-recovery',
    });
  });

  it('does not offer water recovery to a route-committed land unit', () => {
    const state = createNewGame(undefined, 'water-recovery-committed-route', 'small');
    state.currentPlayer = 'player';
    state.units = {
      caravan: {
        ...createUnit('caravan', 'player', { q: 1, r: 1 }, mkC()),
        id: 'caravan',
        movementPointsLeft: 3,
        committedToRouteId: 'route-1',
      },
    };
    owned(state.civilizations, 'player').units = ['caravan'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '1,1': 'visible', '2,1': 'visible' };
    owned(state, 'map').tiles['1,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['1,1'])),
      coord: { q: 1, r: 1 },
      terrain: 'coast',
    };
    owned(state, 'map').tiles['2,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,1'])),
      coord: { q: 2, r: 1 },
      terrain: 'plains',
    };

    const result = buildSelectedUnitHighlights(state, 'caravan');

    expect(result.waterRecovery).toEqual({ kind: 'none', destinations: [] });
    expect(result.movementRange).toEqual([]);
    expect(result.attackTargets).toEqual([]);
    expect(result.highlights).toEqual([]);
  });

  it('does not mark non-adjacent melee targets as attack highlights', () => {
    const state = createNewGame(undefined, 'melee-highlight', 'small');
    state.currentPlayer = 'player';
    state.units = {
      warrior: { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'warrior', movementPointsLeft: 2 },
      enemy: { ...createUnit('warrior', 'ai-1', { q: 2, r: 0 }, mkC()), id: 'enemy' },
    };
    owned(state.civilizations, 'player').units = ['warrior'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '2,0': 'visible' };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];

    const result = buildSelectedUnitHighlights(state, 'warrior');

    expect(result.attackTargets.map(target => hexKey(target.coord))).not.toContain('2,0');
    expect(result.highlights.filter(h => h.type === 'attack').map(h => hexKey(h.coord))).not.toContain('2,0');
  });

  it('marks visible archer targets as attack and not movement', () => {
    const state = createNewGame(undefined, 'archer-highlight', 'small');
    state.currentPlayer = 'player';
    state.units = {
      archer: { ...createUnit('archer', 'player', { q: 0, r: 0 }, mkC()), id: 'archer', movementPointsLeft: 2 },
      enemy: { ...createUnit('warrior', 'ai-1', { q: 2, r: 0 }, mkC()), id: 'enemy' },
    };
    owned(state.civilizations, 'player').units = ['archer'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '2,0': 'visible' };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];

    const result = buildSelectedUnitHighlights(state, 'archer');

    expect(result.attackTargets.map(target => hexKey(target.coord))).toContain('2,0');
    expect(result.highlights).toContainEqual({ coord: { q: 2, r: 0 }, type: 'attack' });
    expect(result.highlights.filter(h => h.type === 'move').map(h => hexKey(h.coord))).not.toContain('2,0');
  });

  it('does not highlight fogged archer targets', () => {
    const state = createNewGame(undefined, 'archer-fog-highlight', 'small');
    state.currentPlayer = 'player';
    state.units = {
      archer: { ...createUnit('archer', 'player', { q: 0, r: 0 }, mkC()), id: 'archer', movementPointsLeft: 2 },
      enemy: { ...createUnit('warrior', 'ai-1', { q: 2, r: 0 }, mkC()), id: 'enemy' },
    };
    owned(state.civilizations, 'player').units = ['archer'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '2,0': 'fog' };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];

    const result = buildSelectedUnitHighlights(state, 'archer');

    expect(result.attackTargets.map(target => hexKey(target.coord))).not.toContain('2,0');
    expect(result.highlights.filter(h => h.type === 'attack')).toHaveLength(0);
  });

  // #974 replaced the old rule (cities were never attack targets for a land unit) with the
  // resolver. The invariant that rule was really protecting -- a city tap must not become a
  // unit-combat preview -- now lives in map-tap-intent, which routes every hostile city tap
  // to the city-action preview. This asserts the highlight AND that invariant together.
  it('marks an adjacent hostile city a target for a melee unit that can capture it', () => {
    const state = createNewGame(undefined, 'city-highlight', 'small');
    state.currentPlayer = 'player';
    state.units = {
      warrior: { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'warrior', movementPointsLeft: 2 },
    };
    owned(state.civilizations, 'player').units = ['warrior'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'visible', '1,0': 'visible' };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    state.cities.enemyCity = {
      ...foundCity('ai-1', { q: 1, r: 0 }, state.map, mkC()),
      id: 'enemyCity',
      name: 'Enemy City',
      owner: 'ai-1',
      position: { q: 1, r: 0 },
      population: 4,
      ownedTiles: [{ q: 1, r: 0 }],
    };

    const result = buildSelectedUnitHighlights(state, 'warrior');
    expect(result.attackTargets.map(target => hexKey(target.coord))).toContain('1,0');

    // The tap still opens the city-action preview, never a unit-combat preview.
    const intent = resolveMapTapIntent(state, {
      selectedUnitId: 'warrior',
      movementRange: result.movementRange,
      attackRange: result.attackTargets.map(t => t.coord),
      pendingIntent: { kind: 'none' },
      waterRecovery: result.waterRecovery,
    }, { q: 1, r: 0 }, false);
    expect(intent).toMatchObject({ kind: 'assault-preview', cityId: 'enemyCity' });
  });

  it('adds worker guidance highlights for buildable, owned-blocked, and foreign-blocked movement-preview tiles', () => {
    const state = createNewGame(undefined, 'worker-guidance-highlight', 'small');
    state.currentPlayer = 'player';
    state.units = {
      worker: { ...createUnit('worker', 'player', { q: 0, r: 0 }, mkC()), id: 'worker', movementPointsLeft: 2 },
    };
    owned(state.civilizations, 'player').units = ['worker'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = {
      '0,0': 'visible',
      '1,0': 'visible',
      '29,0': 'visible',
      '1,-1': 'visible',
    };
    owned(state, 'map').tiles['1,0'] = { coord: { q: 1, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: null, owner: 'player', improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    // S2a: tundra is now buildable (camp improvement is valid there) — use snow for "owned-blocked" since no improvements work on snow
    owned(state, 'map').tiles['29,0'] = { coord: { q: 29, r: 0 }, terrain: 'snow', elevation: 'lowland', resource: null, owner: 'player', improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    owned(state, 'map').tiles['1,-1'] = { coord: { q: 1, r: -1 }, terrain: 'plains', elevation: 'lowland', resource: null, owner: 'ai-1', improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null };

    const result = buildSelectedUnitHighlights(state, 'worker');

    expect(result.highlights).toContainEqual({ coord: { q: 1, r: 0 }, type: 'worker-buildable' });
    expect(result.highlights).toContainEqual({ coord: { q: 29, r: 0 }, type: 'worker-owned-blocked' });
    expect(result.highlights).toContainEqual({ coord: { q: 1, r: -1 }, type: 'worker-foreign-blocked' });
  });

  it('shows worker-buildable (restore_land) on a currently-devastated tile, and stops once devastation naturally expires (MR2 catastrophe)', () => {
    const state = createNewGame(undefined, 'restore-land-highlight', 'small');
    state.currentPlayer = 'player';
    state.turn = 40;
    state.units = {
      worker: { ...createUnit('worker', 'player', { q: 0, r: 0 }, mkC()), id: 'worker', movementPointsLeft: 2 },
    };
    owned(state.civilizations, 'player').units = ['worker'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'visible', '1,0': 'visible' };
    // snow has no valid worker improvement (see the "owned-blocked" test above), so any
    // worker-buildable highlight here is caused specifically by restore_land eligibility.
    owned(state, 'map').tiles['1,0'] = {
      coord: { q: 1, r: 0 }, terrain: 'snow', elevation: 'lowland', resource: null,
      owner: 'player', improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      devastatedUntilTurn: 45, // still devastated at turn 40
    };

    const stillDevastated = buildSelectedUnitHighlights(state, 'worker');
    expect(stillDevastated.highlights).toContainEqual({ coord: { q: 1, r: 0 }, type: 'worker-buildable' });

    // Devastation has passed (state.turn now equals the old devastatedUntilTurn) — the
    // stale field lingers on the tile (nothing clears it automatically), so eligibility
    // must be gated on currentTurn, not just "field is present".
    state.turn = 45;
    const expired = buildSelectedUnitHighlights(state, 'worker');
    expect(expired.highlights).not.toContainEqual({ coord: { q: 1, r: 0 }, type: 'worker-buildable' });
  });

  it('neutral (non-war) AI unit hex does not appear as a move highlight (#250)', () => {
    const state = createNewGame(undefined, 'neutral-stack-highlight', 'small');
    state.currentPlayer = 'player';
    state.units = {
      warrior: { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'warrior', movementPointsLeft: 2 },
      neutral: { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'neutral' },
    };
    owned(state.civilizations, 'player').units = ['warrior'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '1,0': 'visible' };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];  // ai-1 is NOT at war — neutral

    const result = buildSelectedUnitHighlights(state, 'warrior');

    expect(result.movementRange.some(c => hexKey(c) === '1,0')).toBe(false);
    expect(result.highlights.some(h => hexKey(h.coord) === '1,0')).toBe(false);
  });

  it('at-war AI unit hex still appears as a move highlight (#250)', () => {
    const state = createNewGame(undefined, 'atwar-stack-highlight', 'small');
    state.currentPlayer = 'player';
    state.units = {
      warrior: { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'warrior', movementPointsLeft: 2 },
      enemy: { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'enemy' },
    };
    owned(state.civilizations, 'player').units = ['warrior'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '1,0': 'visible' };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];

    const result = buildSelectedUnitHighlights(state, 'warrior');

    expect(result.movementRange.some(c => hexKey(c) === '1,0')).toBe(true);
  });

  it('shows only one-step exploratory movement into unexplored tiles', () => {
    const state = createNewGame(undefined, 'movement-preview-unexplored-step-limit', 'small');
    state.currentPlayer = 'player';
    state.units = {
      scout: { ...createUnit('scout', 'player', { q: 0, r: 0 }, mkC()), id: 'scout', movementPointsLeft: 3 },
    };
    owned(state.civilizations, 'player').units = ['scout'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = {
      '0,0': 'visible',
      '1,0': 'unexplored',
      '2,0': 'unexplored',
    };
    owned(state, 'map').tiles['1,0'] = { coord: { q: 1, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: null, owner: null, improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    owned(state, 'map').tiles['2,0'] = { coord: { q: 2, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: null, owner: null, improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null };

    const result = buildSelectedUnitHighlights(state, 'scout');

    expect(result.movementRange.map(hexKey)).toContain('1,0');
    expect(result.movementRange.map(hexKey)).not.toContain('2,0');
    expect(result.highlights.filter(h => h.type === 'move').map(h => hexKey(h.coord))).not.toContain('2,0');

    // A remembered destination still requires crossing the unexplored intermediate tile.
    const visibility = owned(owned(state.civilizations, 'player'), 'visibility');
    visibility.tiles['2,0'] = 'fog';
    const acrossGap = buildSelectedUnitHighlights(state, 'scout');
    expect(acrossGap.movementRange.map(hexKey)).not.toContain('2,0');
    expect(acrossGap.highlights.map(h => hexKey(h.coord))).not.toContain('2,0');

    visibility.tiles['1,0'] = 'fog';
    expect(buildSelectedUnitHighlights(state, 'scout').movementRange.map(hexKey)).toContain('2,0');
  });

  it('does not add foreign-blocked worker guidance on unexplored plausible terrain', () => {
    const state = createNewGame(undefined, 'worker-guidance-unexplored-no-leak', 'small');
    state.currentPlayer = 'player';
    state.units = {
      worker: { ...createUnit('worker', 'player', { q: 0, r: 0 }, mkC()), id: 'worker', movementPointsLeft: 2 },
    };
    owned(state.civilizations, 'player').units = ['worker'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = {
      '0,0': 'visible',
      '1,0': 'visible',
    };
    owned(state, 'map').tiles['1,-1'] = {
      coord: { q: 1, r: -1 },
      terrain: 'plains',
      elevation: 'lowland',
      resource: null,
      owner: 'ai-1',
      improvement: 'none',
      improvementTurnsLeft: 0,
      hasRiver: false,
      wonder: null,
    };

    const result = buildSelectedUnitHighlights(state, 'worker');

    expect(result.highlights).not.toContainEqual({ coord: { q: 1, r: -1 }, type: 'worker-foreign-blocked' });
  });

  it('highlights coast but never ocean for a coastal-only Transport, regardless of tech (#751)', () => {
    const state = createNewGame(undefined, 'transport-highlight-hull-class', 'small');
    state.currentPlayer = 'player';
    state.units = {
      transport: { ...createUnit('transport', 'player', { q: 0, r: 0 }, mkC()), id: 'transport', movementPointsLeft: 3 },
    };
    owned(state.civilizations, 'player').units = ['transport'];
    owned(state, 'map').tiles['0,0'] = {
      coord: { q: 0, r: 0 },
      terrain: 'coast',
      elevation: 'lowland',
      resource: null,
      owner: null,
      improvement: 'none',
      improvementTurnsLeft: 0,
      hasRiver: false,
      wonder: null,
    };
    owned(state, 'map').tiles['1,0'] = {
      coord: { q: 1, r: 0 },
      terrain: 'coast',
      elevation: 'lowland',
      resource: null,
      owner: null,
      improvement: 'none',
      improvementTurnsLeft: 0,
      hasRiver: false,
      wonder: null,
    };
    owned(state, 'map').tiles['2,0'] = {
      coord: { q: 2, r: 0 },
      terrain: 'ocean',
      elevation: 'lowland',
      resource: null,
      owner: null,
      improvement: 'none',
      improvementTurnsLeft: 0,
      hasRiver: false,
      wonder: null,
    };

    // Coast is highlighted with no techs at all — hull class governs this now, not research.
    expect(buildSelectedUnitHighlights(state, 'transport').movementRange.map(hexKey)).toContain('1,0');

    // Ocean is never highlighted for a coastal-only hull, even with every relevant tech completed.
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['galleys', 'celestial-navigation'];
    expect(buildSelectedUnitHighlights(state, 'transport').movementRange.map(hexKey)).not.toContain('2,0');
  });

  describe('#544 MR2 — live projected supply coverage', () => {
    it('a selected naval transport shows projected supply highlights within its projectsLandSupplyRange', () => {
      const state = createNewGame(undefined, 'supply-projection-ship', 'small');
      state.currentPlayer = 'player';
      state.units = {
        ship: { ...createUnit('transport', 'player', { q: 5, r: 5 }, mkC()), id: 'ship', movementPointsLeft: 3 },
      };
      owned(state.civilizations, 'player').units = ['ship'];

      const result = buildSelectedUnitHighlights(state, 'ship');
      const projected = result.highlights.filter(h => h.type === 'supply-projected');
      expect(projected.length).toBeGreaterThan(0);
      expect(projected.every(h => hexDistance(h.coord, { q: 5, r: 5 }) <= 1)).toBe(true); // transport's projectsLandSupplyRange is 1
    });

    it('a selected Warrior (non-logistics, non-Worker) shows no projected supply highlights', () => {
      const state = createNewGame(undefined, 'supply-projection-warrior', 'small');
      state.currentPlayer = 'player';
      state.units = {
        soldier: { ...createUnit('warrior', 'player', { q: 5, r: 5 }, mkC()), id: 'soldier', movementPointsLeft: 2 },
      };
      owned(state.civilizations, 'player').units = ['soldier'];

      const result = buildSelectedUnitHighlights(state, 'soldier');
      expect(result.highlights.some(h => h.type === 'supply-projected')).toBe(false);
    });

    it('a selected Worker standing on a tile eligible to build a Fort shows the Fort-tier projected radius', () => {
      const state = createNewGame(undefined, 'supply-projection-worker', 'small');
      state.currentPlayer = 'player';
      // Fort capacity is derived from owned city count (getFortificationCapacity) --
      // a fresh createNewGame() has no founded city yet (just a starting settler),
      // so cityCount would be 0 and every placement would fail on 'empire-cap'
      // without founding one first, same as this file's own naval-bombardment
      // fixture already does for the opposing civ.
      const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
      state.cities[city.id] = city;
      owned(state.civilizations, 'player').cities = [city.id];
      owned(state, 'map').tiles['5,5'] = {
        coord: { q: 5, r: 5 }, terrain: 'plains', elevation: 'lowland', resource: null,
        owner: 'player', improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
      state.units = {
        worker: { ...createUnit('worker', 'player', { q: 5, r: 5 }, mkC()), id: 'worker', movementPointsLeft: 2 },
      };
      owned(state.civilizations, 'player').units = ['worker'];

      const result = buildSelectedUnitHighlights(state, 'worker');
      const projected = result.highlights.filter(h => h.type === 'supply-projected');
      expect(projected.length).toBeGreaterThan(0);
    });

    it('a selected Worker NOT eligible to build a Fort here (e.g. outside territory) shows no projected supply highlights', () => {
      const state = createNewGame(undefined, 'supply-projection-worker-ineligible', 'small');
      state.currentPlayer = 'player';
      owned(state, 'map').tiles['5,5'] = {
        coord: { q: 5, r: 5 }, terrain: 'plains', elevation: 'lowland', resource: null,
        owner: null, improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
      state.units = {
        worker: { ...createUnit('worker', 'player', { q: 5, r: 5 }, mkC()), id: 'worker', movementPointsLeft: 2 },
      };
      owned(state.civilizations, 'player').units = ['worker'];

      const result = buildSelectedUnitHighlights(state, 'worker');
      expect(result.highlights.some(h => h.type === 'supply-projected')).toBe(false);
    });

    it('never emits off-map projected supply highlights for a Worker or naval transport at the map edge', () => {
      const state = createNewGame(undefined, 'supply-projection-edge', 'small');
      state.currentPlayer = 'player';
      const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
      state.cities[city.id] = city;
      owned(state.civilizations, 'player').cities = [city.id];
      owned(state, 'map').tiles['3,0'] = {
        coord: { q: 3, r: 0 }, terrain: 'tundra', elevation: 'lowland', resource: null,
        owner: 'player', improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
      owned(state, 'map').tiles['0,0'] = {
        coord: { q: 0, r: 0 }, terrain: 'coast', elevation: 'lowland', resource: null,
        owner: null, improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
      state.units = {
        worker: { ...createUnit('worker', 'player', { q: 3, r: 0 }, mkC()), id: 'worker', movementPointsLeft: 2 },
        ship: { ...createUnit('transport', 'player', { q: 0, r: 0 }, mkC()), id: 'ship', movementPointsLeft: 3 },
      };
      owned(state.civilizations, 'player').units = ['worker', 'ship'];

      const workerResult = buildSelectedUnitHighlights(state, 'worker');
      const workerProjected = workerResult.highlights.filter(h => h.type === 'supply-projected');
      expect(workerProjected.length).toBeGreaterThan(0);
      expect(workerProjected.every(h => Boolean(state.map.tiles[hexKey(h.coord)]))).toBe(true);
      expect(workerResult.highlights.every(h => Boolean(state.map.tiles[hexKey(h.coord)]))).toBe(true);

      const shipResult = buildSelectedUnitHighlights(state, 'ship');
      const shipProjected = shipResult.highlights.filter(h => h.type === 'supply-projected');
      expect(shipProjected.length).toBeGreaterThan(0);
      expect(shipProjected.every(h => Boolean(state.map.tiles[hexKey(h.coord)]))).toBe(true);
      expect(shipResult.highlights.every(h => Boolean(state.map.tiles[hexKey(h.coord)]))).toBe(true);
    });

    it('highlights an adjacent boardable friendly transport for a selected land unit (#1941)', () => {
      const state = createNewGame(undefined, 'board-highlight-1941', 'small');
      owned(state, 'map').tiles['0,0'] = {
        coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null,
        owner: 'player', improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
      owned(state, 'map').tiles['1,0'] = {
        coord: { q: 1, r: 0 }, terrain: 'coast', elevation: 'lowland', resource: null,
        owner: null, improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
      state.units = {
        warrior: { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'warrior', movementPointsLeft: 2 },
        ship: { ...createUnit('transport', 'player', { q: 1, r: 0 }, mkC()), id: 'ship', movementPointsLeft: 3 },
      };
      owned(state.civilizations, 'player').units = ['warrior', 'ship'];

      const result = buildSelectedUnitHighlights(state, 'warrior');
      expect(result.highlights).toContainEqual({ coord: { q: 1, r: 0 }, type: 'board-transport' });
    });
  });
});
