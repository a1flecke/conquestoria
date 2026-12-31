import type { WorkingState } from '@/core/working-state';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { getBestiaryEntriesForPlayer, recordBeastSightings } from '@/systems/beast-presentation';
import { createNewGame } from '@/engine/setup/game-state';
import type { Unit } from '@/core/types';

function stateWithLair(): WorkingState {
  const state = createNewGame('rome', 'bestiary-seed', 'small', 'Bestiary Test');
  state.beasts = {
    mode: 'wild',
    lairs: {
      'lair-giant_boar': {
        id: 'lair-giant_boar', beastId: 'giant_boar', position: { q: 10, r: 10 },
        status: 'awake', strength: 0, unitIds: ['beast-1'],
      },
    },
    sightingsByCiv: {},
  };
  state.units['beast-1'] = {
    id: 'beast-1', type: 'beast_boar', owner: 'beasts', position: { q: 10, r: 10 },
    movementPointsLeft: 2, health: 100, experience: 0,
    hasMoved: false, hasActed: false, isResting: false,
  } as Unit;
  return state;
}

describe('getBestiaryEntriesForPlayer', () => {
  it('masks EVERYTHING except the hint for unsighted beasts', () => {
    const entries = getBestiaryEntriesForPlayer(stateWithLair(), 'player');
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(fixtureValue(entry).status).toBe('unknown');
    expect(fixtureValue(entry).hint.length).toBeGreaterThan(10);
    expect(fixtureValue(entry).name).toBeUndefined();
    expect(fixtureValue(entry).unitType).toBeUndefined();
    expect(fixtureValue(entry).tier).toBeUndefined();
    expect(fixtureValue(entry).slainBy).toBeUndefined();
  });

  it('reveals name/tier/unitType after sighting, per civ', () => {
    const state = stateWithLair();
    owned(state, 'beasts').sightingsByCiv['player'] = ['giant_boar'];
    const mine = getBestiaryEntriesForPlayer(state, 'player');
    expect(fixtureValue(mine[0]).status).toBe('sighted');
    expect(fixtureValue(mine[0]).name).toBe('Giant Boar');
    expect(fixtureValue(mine[0]).unitType).toBe('beast_boar');
    const theirs = getBestiaryEntriesForPlayer(state, 'ai-1');
    expect(fixtureValue(theirs[0]).status).toBe('unknown');
    expect(fixtureValue(theirs[0]).name).toBeUndefined();
  });

  it('shows slain status with slayer to everyone', () => {
    const state = stateWithLair();
    fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']).status = 'slain';
    fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']).slainBy = 'ai-1';
    fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']).slainTurn = 12;
    const entries = getBestiaryEntriesForPlayer(state, 'player');
    expect(fixtureValue(entries[0]).status).toBe('slain');
    expect(fixtureValue(entries[0]).name).toBe('Giant Boar');
    expect(fixtureValue(entries[0]).slainBy).toBe('ai-1');
    expect(fixtureValue(entries[0]).slainTurn).toBe(12);
  });

  it('lists only beasts whose lairs exist on this map', () => {
    const state = stateWithLair();
    const entries = getBestiaryEntriesForPlayer(state, 'player');
    expect(entries.map(e => e.lairId)).toEqual(['lair-giant_boar']);
  });

  it('shows slain status for claimed lairs (hoard already taken)', () => {
    const state = stateWithLair();
    fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']).status = 'claimed';
    fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']).slainBy = 'player';
    fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']).slainTurn = 5;
    const entries = getBestiaryEntriesForPlayer(state, 'ai-1');
    expect(fixtureValue(entries[0]).status).toBe('slain');
    expect(fixtureValue(entries[0]).name).toBe('Giant Boar');
    expect(fixtureValue(entries[0]).slainBy).toBe('player');
  });

  it('returns empty array for legacy saves with no beasts state', () => {
    const state = stateWithLair();
    state.beasts = undefined;
    expect(getBestiaryEntriesForPlayer(state, 'player')).toEqual([]);
  });
});

describe('recordBeastSightings', () => {
  it('returns new sightings exactly once (transition-owned)', () => {
    const state = stateWithLair();
    const visible = new Set(['10,10']);   // beast position is visible
    const first = recordBeastSightings(state, 'player', visible);
    expect(first.newSightings).toEqual(['giant_boar']);
    expect(first.state.beasts!.sightingsByCiv['player']).toEqual(['giant_boar']);
    const second = recordBeastSightings(first.state, 'player', visible);
    expect(second.newSightings).toEqual([]);
    // input state not mutated
    expect(state.beasts!.sightingsByCiv['player']).toBeUndefined();
  });

  it('does not sight beasts outside visible tiles', () => {
    const result = recordBeastSightings(stateWithLair(), 'player', new Set(['0,0']));
    expect(result.newSightings).toEqual([]);
  });

  it('returns unmodified state for legacy saves with no beasts', () => {
    const state = stateWithLair();
    state.beasts = undefined;
    const result = recordBeastSightings(state, 'player', new Set(['10,10']));
    expect(result.newSightings).toEqual([]);
    expect(result.state).toBe(state);
  });

  it('does not sight a beast whose tile key was stripped by the caller (concealment contract)', () => {
    // The caller (scanBeastSightings) strips concealed-beast tile keys before passing visibleKeys.
    // This test verifies that recordBeastSightings respects that contract — it must NOT sight a
    // beast whose position is absent from visibleKeys, even if it is otherwise on the map.
    const result = recordBeastSightings(stateWithLair(), 'player', new Set(/* empty — beast tile stripped */));
    expect(result.newSightings).toEqual([]);
    expect(result.state.beasts!.sightingsByCiv['player']).toBeUndefined();
  });

  it('skips eliminated viewers and dead or embarked beasts when recording sightings', () => {
    const elimState = stateWithLair();
    owned(elimState.civilizations, 'player').isEliminated = true;
    expect(recordBeastSightings(elimState, 'player', new Set(['10,10'])).newSightings).toEqual([]);

    const deadBeastState = stateWithLair();
    deadBeastState.units['beast-1'] = { ...deadBeastState.units['beast-1']!, health: 0 };
    expect(recordBeastSightings(deadBeastState, 'player', new Set(['10,10'])).newSightings).toEqual([]);

    const embarkedBeastState = stateWithLair();
    embarkedBeastState.units['beast-1'] = { ...embarkedBeastState.units['beast-1']!, transportId: 'ship-1' };
    expect(recordBeastSightings(embarkedBeastState, 'player', new Set(['10,10'])).newSightings).toEqual([]);
  });

  it('exposes lairGrowth and territoryRange on sighted bestiary entries without leaking them on unknown entries (#2333 F11)', () => {
    const state = stateWithLair();
    const boarLair = state.beasts!.lairs['lair-giant_boar']!;
    state.beasts = {
      ...state.beasts!,
      lairs: {
        ...state.beasts!.lairs,
        'lair-giant_boar': { ...boarLair, strength: 4 },
      },
    };
    const unknownEntry = getBestiaryEntriesForPlayer(state, 'player')[0]!;
    expect(unknownEntry.status).toBe('unknown');
    expect(unknownEntry.lairGrowth).toBeUndefined();
    expect(unknownEntry.territoryRange).toBeUndefined();

    const sightedState = recordBeastSightings(state, 'player', new Set(['10,10'])).state;
    const sightedEntry = getBestiaryEntriesForPlayer(sightedState, 'player')[0]!;
    expect(sightedEntry.status).toBe('sighted');
    expect(sightedEntry.lairGrowth).toBe(4);
    expect(sightedEntry.territoryRange).toBe(5);
  });
});
