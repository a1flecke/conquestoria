import type { WorkingState } from '@/core/working-state';
import type { EspionageCivState } from '@/core/types';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
// tests/domain/visibility/apparent-units.queries.test.ts
import { describe, it, expect } from 'vitest';
import { getVisibleUnitsForPlayer } from '@/domain/visibility/apparent-units.queries';
import { createEspionageCivState, createSpyFromUnit, setDisguise } from '@/systems/espionage-system';

function makeStealthState(disguise?: string): WorkingState {
  let civEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
  const { state: esp } = createSpyFromUnit(civEsp, 'unit-1', 'player', 'spy_scout', 'stealth-seed');
  civEsp = disguise
    ? setDisguise(esp, 'unit-1', disguise as any)
    : esp;
  return {
    espionage: { player: civEsp, 'ai-egypt': createEspionageCivState() },
    map: { width: 40, height: 40, wrapsHorizontally: false, tiles: {}, rivers: [] },
    units: {
      'unit-1': {
        id: 'unit-1', type: 'spy_scout', owner: 'player',
        position: { q: 5, r: 3 },
        health: 100, maxHealth: 100,
        movementPointsLeft: 2, movement: 2,
        hasActed: false,
        status: 'idle',
      } as any,
    },
    civilizations: {
      player: { techState: { completed: ['espionage-scouting', 'disguise'] } },
      'ai-egypt': { techState: { completed: [] } },
    },
  } as unknown as WorkingState;
}

describe('getVisibleUnitsForPlayer', () => {
  it('spy without disguise is visible to enemy as spy unit', () => {
    const state = makeStealthState();
    const visible = getVisibleUnitsForPlayer(state.units, state, 'ai-egypt');
    expect(fixtureValue(visible['unit-1']).type).toBe('spy_scout');
    expect(fixtureValue(visible['unit-1']).owner).toBe('player');
  });

  it('spy disguised as barbarian appears as barbarian warrior to enemy', () => {
    const state = makeStealthState('barbarian');
    const visible = getVisibleUnitsForPlayer(state.units, state, 'ai-egypt');
    expect(fixtureValue(visible['unit-1']).type).toBe('warrior');
    expect(fixtureValue(visible['unit-1']).owner).toBe('barbarian');
  });

  it('spy disguised as barbarian appears as true self to owner', () => {
    const state = makeStealthState('barbarian');
    const visible = getVisibleUnitsForPlayer(state.units, state, 'player');
    expect(fixtureValue(visible['unit-1']).type).toBe('spy_scout');
    expect(fixtureValue(visible['unit-1']).owner).toBe('player');
  });

  it('enemy scout_hound unit sees through barbarian disguise', () => {
    const state = makeStealthState('barbarian');
    (state.units as any)['hound-1'] = {
      id: 'hound-1', type: 'scout_hound', owner: 'ai-egypt',
      position: { q: 5, r: 3 },
      health: 100, maxHealth: 100,
      movementPointsLeft: 3, movement: 3,
      hasActed: false, status: 'idle',
    };
    const visible = getVisibleUnitsForPlayer(state.units, state, 'ai-egypt');
    expect(fixtureValue(visible['unit-1']).type).toBe('spy_scout');
    expect(fixtureValue(visible['unit-1']).owner).toBe('player');
  });

  it('transported scout_hound does not reveal a disguised spy', () => {
    const state = makeStealthState('barbarian');
    (state.units as any)['hound-1'] = {
      id: 'hound-1', type: 'scout_hound', owner: 'ai-egypt',
      position: { q: 5, r: 3 },
      health: 100, maxHealth: 100,
      movementPointsLeft: 3, movement: 3,
      hasActed: false, status: 'idle', transportId: 'transport-1',
    };
    const visible = getVisibleUnitsForPlayer(state.units, state, 'ai-egypt');
    expect(fixtureValue(visible['unit-1']).type).toBe('warrior');
    expect(fixtureValue(visible['unit-1']).owner).toBe('barbarian');
  });

  it('spy disguised as archer appears as archer', () => {
    const state = makeStealthState('archer');
    const visible = getVisibleUnitsForPlayer(state.units, state, 'ai-egypt');
    expect(fixtureValue(visible['unit-1']).type).toBe('archer');
    expect(fixtureValue(visible['unit-1']).owner).toBe('player');
  });

  it('stationed spy is not affected by disguise filter (not idle)', () => {
    const state = makeStealthState('barbarian');
    fixtureValue(owned(state.espionage, 'player').spies['unit-1']).status = 'stationed';
    const visible = getVisibleUnitsForPlayer(state.units, state, 'ai-egypt');
    // stationed spy has no physical unit on map but if it were, it would show as-is
    expect(fixtureValue(visible['unit-1']).type).toBe('spy_scout');
  });

  it('on_mission spy is not filtered — disguise only applies when idle', () => {
    const state = makeStealthState('barbarian');
    fixtureValue(owned(state.espionage, 'player').spies['unit-1']).status = 'on_mission' as any;
    const visible = getVisibleUnitsForPlayer(state.units, state, 'ai-egypt');
    expect(fixtureValue(visible['unit-1']).type).toBe('spy_scout');
  });

  it('friendly detector owned by owner does not help a third-party viewer see through disguise', () => {
    const state = makeStealthState('barbarian');
    (state.units as any)['hound-owner'] = {
      id: 'hound-owner', type: 'scout_hound', owner: 'player',
      position: { q: 5, r: 3 },
      health: 100, maxHealth: 100,
      movementPointsLeft: 3, movement: 3,
      hasActed: false, status: 'idle',
    };
    // ai-egypt is the viewer — the player-owned hound is irrelevant to their detection
    const visible = getVisibleUnitsForPlayer(state.units, state, 'ai-egypt');
    expect(fixtureValue(visible['unit-1']).type).toBe('warrior');
    expect(fixtureValue(visible['unit-1']).owner).toBe('barbarian');
  });

  it('does not return loaded cargo as a visible map unit', () => {
    const state = makeStealthState();
    state.units = {
      transport: {
        id: 'transport',
        type: 'transport',
        owner: 'player',
        position: { q: 5, r: 3 },
        health: 100,
        maxHealth: 100,
        movementPointsLeft: 3,
        hasActed: false,
        cargoUnitIds: ['cargo'],
      } as any,
      cargo: {
        id: 'cargo',
        type: 'warrior',
        owner: 'player',
        position: { q: 5, r: 3 },
        health: 100,
        maxHealth: 100,
        movementPointsLeft: 2,
        hasActed: true,
        transportId: 'transport',
      } as any,
    };

    const visible = getVisibleUnitsForPlayer(state.units, state, 'player');

    expect(visible.transport?.id).toBe('transport');
    expect(visible.cargo).toBeUndefined();
  });

  it('hides a concealed basilisk from a viewer civ with no adjacent units', () => {
    const jungleTile = { coord: { q: 5, r: 3 }, terrain: 'jungle', elevation: 'flat', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    const grassTile  = { coord: { q: 7, r: 3 }, terrain: 'grassland', elevation: 'flat', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    const map = { width: 40, height: 30, tiles: { '5,3': jungleTile, '7,3': grassTile }, wrapsHorizontally: false } as any;

    const basilisk = { id: 'basilisk', type: 'beast_basilisk', owner: 'beasts', position: { q: 5, r: 3 }, health: 100, movementPointsLeft: 2, hasActed: false } as any;
    const farViewer = { id: 'viewer',  type: 'warrior',        owner: 'player',  position: { q: 7, r: 3 }, health: 100, movementPointsLeft: 2, hasActed: false } as any;
    const state = { map, units: { basilisk, viewer: farViewer }, espionage: {}, civilizations: {} } as any;

    const visible = getVisibleUnitsForPlayer(state.units, state, 'player');
    expect(visible['basilisk']).toBeUndefined();
    expect(visible['viewer']).toEqual(farViewer);
  });

  it('reveals a concealed basilisk when the viewer has an adjacent unit', () => {
    const jungleTile = { coord: { q: 5, r: 3 }, terrain: 'jungle', elevation: 'flat', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    const adjTile    = { coord: { q: 6, r: 3 }, terrain: 'grassland', elevation: 'flat', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    const map = { width: 40, height: 30, tiles: { '5,3': jungleTile, '6,3': adjTile }, wrapsHorizontally: false } as any;

    const basilisk    = { id: 'basilisk', type: 'beast_basilisk', owner: 'beasts', position: { q: 5, r: 3 }, health: 100, movementPointsLeft: 2, hasActed: false } as any;
    const adjViewer   = { id: 'viewer',  type: 'warrior',        owner: 'player',  position: { q: 6, r: 3 }, health: 100, movementPointsLeft: 2, hasActed: false } as any;
    const state = { map, units: { basilisk, viewer: adjViewer }, espionage: {}, civilizations: {} } as any;

    const visible = getVisibleUnitsForPlayer(state.units, state, 'player');
    expect(visible['basilisk']).toEqual(basilisk);
  });

  it('does not count transported cargo as an adjacent revealer (only the ship itself counts)', () => {
    // Cargo is adjacent to the basilisk but its transportId marks it as below-deck.
    // The ship is far away; only the cargo position is adjacent.
    // Expectation: basilisk remains concealed because the cargo unit should be excluded.
    const jungleTile = { coord: { q: 5, r: 3 }, terrain: 'jungle', elevation: 'flat', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    const adjTile    = { coord: { q: 6, r: 3 }, terrain: 'coast',  elevation: 'flat', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    const farTile    = { coord: { q: 9, r: 3 }, terrain: 'ocean',  elevation: 'flat', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    const map = { width: 40, height: 30, tiles: { '5,3': jungleTile, '6,3': adjTile, '9,3': farTile }, wrapsHorizontally: false } as any;

    const basilisk = { id: 'basilisk', type: 'beast_basilisk', owner: 'beasts',  position: { q: 5, r: 3 }, health: 100, movementPointsLeft: 2, hasActed: false } as any;
    // Ship is far away (q:9,r:3); cargo position matches ship position in normal gameplay but
    // we set it adjacent (q:6,r:3) to simulate the transported-position-without-ship scenario
    // and verify that cargo with transportId is excluded from the revealer list.
    const ship  = { id: 'ship',  type: 'galley',  owner: 'player', position: { q: 9, r: 3 }, health: 100, movementPointsLeft: 2, hasActed: false } as any;
    const cargo = { id: 'cargo', type: 'warrior', owner: 'player', position: { q: 6, r: 3 }, health: 100, movementPointsLeft: 2, hasActed: false, transportId: 'ship' } as any;
    const state = { map, units: { basilisk, ship, cargo }, espionage: {}, civilizations: {} } as any;

    const visible = getVisibleUnitsForPlayer(state.units, state, 'player');
    expect(visible['basilisk']).toBeUndefined();
  });

  it('hides dead units and ignores dead or air-based detectors when projecting disguised spies', () => {
    const map = { width: 40, height: 30, tiles: {}, wrapsHorizontally: false } as any;
    const spyUnit = { id: 'spy-1', type: 'spy_scout', owner: 'ai-1', position: { q: 5, r: 3 }, health: 100, movementPointsLeft: 2, hasActed: false } as any;
    const deadUnit = { id: 'dead-1', type: 'warrior', owner: 'ai-1', position: { q: 5, r: 4 }, health: 0, movementPointsLeft: 0, hasActed: false } as any;
    const deadDetector = { id: 'hound-dead', type: 'scout_hound', owner: 'player', position: { q: 5, r: 3 }, health: 0, movementPointsLeft: 2, hasActed: false } as any;
    const airDetector = { id: 'hound-air', type: 'scout_hound', owner: 'player', position: { q: 5, r: 3 }, health: 100, movementPointsLeft: 2, hasActed: false, airBase: { kind: 'city', cityId: 'c1' } } as any;
    const state = {
      map,
      units: { 'spy-1': spyUnit, 'dead-1': deadUnit, 'hound-dead': deadDetector, 'hound-air': airDetector },
      espionage: {
        'ai-1': {
          ...createEspionageCivState(),
          spies: { 'spy-1': { id: 'spy-1', owner: 'ai-1', status: 'idle', disguiseAs: 'warrior' } },
        },
      },
      civilizations: {},
    } as any;

    const visible = getVisibleUnitsForPlayer(state.units, state, 'player');
    expect(visible['dead-1']).toBeUndefined();
    expect(visible['spy-1']?.type).toBe('warrior');
  });

  it('hides units with non-finite health and ignores detectors with non-finite health', () => {
    const state = makeStealthState('barbarian');
    (state.units as any)['nan-unit'] = {
      id: 'nan-unit', type: 'warrior', owner: 'player',
      position: { q: 5, r: 4 },
      health: Number.NaN, maxHealth: 100,
      movementPointsLeft: 2, movement: 2,
      hasActed: false, status: 'idle',
    };
    (state.units as any)['hound-nan'] = {
      id: 'hound-nan', type: 'scout_hound', owner: 'ai-egypt',
      position: { q: 5, r: 3 },
      health: Number.NaN, maxHealth: 100,
      movementPointsLeft: 3, movement: 3,
      hasActed: false, status: 'idle',
    };

    const visible = getVisibleUnitsForPlayer(state.units, state, 'ai-egypt');
    expect(visible['nan-unit']).toBeUndefined();
    expect(visible['unit-1']?.type).toBe('warrior');
    expect(visible['unit-1']?.owner).toBe('barbarian');
  });
});

describe('setDisguise', () => {
  it('sets disguiseAs on the spy record', () => {
    let civEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
    const { state: esp } = createSpyFromUnit(civEsp, 'spy-x', 'player', 'spy_scout', 'seed-x');
    civEsp = setDisguise(esp, 'spy-x', 'warrior');
    expect(fixtureValue(civEsp.spies['spy-x']).disguiseAs).toBe('warrior');
  });

  it('clears disguise when passed null', () => {
    let civEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
    const { state: esp } = createSpyFromUnit(civEsp, 'spy-x', 'player', 'spy_scout', 'seed-x');
    civEsp = setDisguise(esp, 'spy-x', 'warrior');
    civEsp = setDisguise(civEsp, 'spy-x', null);
    expect(fixtureValue(civEsp.spies['spy-x']).disguiseAs).toBeNull();
  });

  it('throws if spy not found', () => {
    const civEsp = createEspionageCivState();
    expect(() => setDisguise(civEsp, 'nonexistent', 'warrior')).toThrow();
  });

  it('throws if spy is not idle', () => {
    let civEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
    const { state: esp } = createSpyFromUnit(civEsp, 'spy-x', 'player', 'spy_scout', 'seed-x');
    civEsp = { ...esp, spies: { ...esp.spies, 'spy-x': { ...fixtureValue(esp.spies['spy-x']), status: 'stationed' as any } } };
    expect(() => setDisguise(civEsp, 'spy-x', 'warrior')).toThrow();
  });
});
