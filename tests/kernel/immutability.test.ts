import { createNewGame } from '@/engine/setup/game-state';
import { owned, ownedDiplomacy, ownedPirates } from '../helpers/owned-state';
import { describe, expect, it } from 'vitest';
import type { GameSession, GameStateReader } from '@/application/ports';
import { draftOf, type DeepReadonly, type Draft } from '@/kernel/immutability';
import { freezePublishedState } from '@/systems/published-state-freeze';
import type { GameState, Unit } from '@/core/types';
import type { IdCounters } from '@/kernel/ids';
import { workingStateOf, type WorkingState } from '@/core/working-state';

// #1976: what the immutable-state types refuse at compile time (the `@ts-expect-error` lines fail `tsc` if a write
// ever becomes legal), what an owner may still do, and what the runtime freeze (#1996) catches when a cast escapes
// the types.

interface UnitShape { hp: number; position: { q: number; r: number }; tags: string[] }
interface StateShape {
  turn: number;
  units: Record<string, UnitShape>;
  log: string[];
  pair: [number, number];
  byId: Map<string, UnitShape>;
  seen: Set<string>;
}
type State = DeepReadonly<StateShape>;

function makeState(): Draft<State> {
  return {
    turn: 1,
    units: { u1: { hp: 10, position: { q: 0, r: 0 }, tags: ['scout'] } },
    log: [],
    pair: [1, 2],
    byId: new Map(),
    seen: new Set(),
  };
}

/** A function that writes in place: it says so by taking a Draft. */
function healInPlace(state: Draft<State>, id: string): void {
  const unit = state.units[id];
  if (unit) unit.hp = 10;
}

/** A pure transition: reads `State`, returns a new one. */
function nextTurn(state: State): State {
  return { ...state, turn: state.turn + 1, log: [...state.log, `turn ${state.turn + 1}`] };
}

// The compile-time fixtures live in functions that never run: `tsc` checks them, and a write that slipped through
// could not change the state a later assertion reads.
function refusedWrites(state: State): void {
    const unit = state.units.u1!;
    // @ts-expect-error a direct field write
    state.turn = 2;
    // @ts-expect-error a nested field write
    unit.position.q = 3;
    // @ts-expect-error replacing an entry of a record
    state.units.u2 = unit;
    // @ts-expect-error deleting an entry of a record
    delete state.units.u1;
    // @ts-expect-error growing an array in place
    state.log.push('x');
    // @ts-expect-error sorting an array in place
    unit.tags.sort();
    // @ts-expect-error writing a tuple element
    state.pair[0] = 5;
    // @ts-expect-error writing a map
    state.byId.set('u1', unit);
    // @ts-expect-error writing a set
    state.seen.add('u1');
}

function refusedOwnership(state: State): void {
    const alias = state;
    // @ts-expect-error the published value is not a Draft
    healInPlace(state, 'u1');
    // @ts-expect-error an alias is the same type
    healInPlace(alias, 'u1');
    // @ts-expect-error neither is a mutable parameter of the shape it was built from
    const unsafe: StateShape = state;
    void unsafe;
}

function refusedPublication(reader: GameStateReader): void {
    // @ts-expect-error commit belongs to the writer port
    void reader.commit;
    // @ts-expect-error a reader is not a session
    const session: GameSession = reader;
    void session;
}

function refusedGameStateWrites(state: GameState, unit: Unit): void {
    // @ts-expect-error a slot of the published game state
    state.turn = 2;
    // @ts-expect-error an entry of one of its tables
    state.units['unit-1'] = unit;
    // @ts-expect-error deleting one
    delete state.cities['city-1'];
    const alias = state;
    const { civilizations } = alias;
    // @ts-expect-error a table reached through an alias of the state
    delete civilizations.player;
    // @ts-expect-error a list of the published game state
    state.embargoes?.push();
    // @ts-expect-error published state is not a working state
    const working: WorkingState = state;
    // @ts-expect-error nor is a spread of it: its tables are still the published ones
    const spread: WorkingState = { ...state };
    // @ts-expect-error published counters are not a draft an id allocator may advance
    const counters: Draft<IdCounters> = state.idCounters;
    void [working, spread, counters];
}

function refusedWorkingStateWrites(state: WorkingState): void {
    // @ts-expect-error the records inside a working state stay immutable: replace the unit, never write its fields
    state.units['unit-1']!.health = 1;
    // @ts-expect-error a list inside a record is part of the record
    state.civilizations.player!.cities.push('city-1');
}

describe('#1976 immutable state: refused at compile time', () => {
  it('declares its refusals as compile-time fixtures', () => {
    // direct, nested, record, delete, array, tuple, map and set writes; a Draft parameter given published state or an
    // alias of it; a reader used as a session. Each `@ts-expect-error` above fails `tsc` if its write becomes legal.
    expect([refusedWrites, refusedOwnership, refusedPublication, refusedGameStateWrites, refusedWorkingStateWrites].every(f => typeof f === 'function')).toBe(true);
  });
});

describe('#1976 immutable state: what an owner may do', () => {
  it('lets a constructor hand out a Draft that its caller edits, then passes it on as State', () => {
    const fixture = makeState();
    fixture.units.u1!.hp = 3;
    fixture.log.push('setup');
    const state: State = fixture;
    expect(nextTurn(state)).toMatchObject({ turn: 2, log: ['setup', 'turn 2'] });
  });

  it('draftOf clones published, frozen state into a copy the owner may write, and leaves the original alone', () => {
    const published: State = freezePublishedState(makeState());
    const draft = draftOf(published);
    healInPlace(draft, 'u1');
    draft.units.u1!.position.q = 4;
    draft.log.push('edited');
    draft.byId.set('u1', draft.units.u1!);
    expect(published.units.u1!.position.q).toBe(0);
    expect(published.log).toEqual([]);
    expect(Object.isFrozen(draft)).toBe(false);
    const committed: State = draft;
    expect(committed.units.u1!.position.q).toBe(4);
  });
});

describe('#1976 immutable state: a working state', () => {
  it('lets its owner write slots, tables and counters without reaching the published state', () => {
    const published = freezePublishedState(createNewGame('rome', 'working-state', 'small'));
    const before = structuredClone(published);
    const working = workingStateOf(published);
    const [id, unit] = Object.entries(working.units)[0]!;
    working.turn += 1;
    working.units[id] = { ...unit, health: 1 };
    delete working.minorCivs[Object.keys(working.minorCivs)[0]!];
    working.idCounters.nextUnitId += 1;
    expect(published).toEqual(before);
    expect(working.units[id]).toMatchObject({ health: 1 });
  });

  it('shares every record it did not replace, so nothing deeper is copied', () => {
    const published = createNewGame('rome', 'working-state-shares', 'small');
    const working = workingStateOf(published);
    expect(working.units).not.toBe(published.units);
    for (const [id, unit] of Object.entries(published.units)) expect(working.units[id]).toBe(unit);
    expect(working.map.tiles).toBe(published.map.tiles);
  });
});

describe('#1976 immutable state: an escape from the types still meets the runtime freeze', () => {
  it('throws on a write through a cast to the writable shape', () => {
    const published: State = freezePublishedState(makeState());
    // This cast is what the ratchet refuses in src (`as Draft<…>`); it compiles here only to prove the backstop.
    const escaped = published as unknown as Draft<State>;
    expect(() => { escaped.turn = 9; }).toThrow(TypeError);
    expect(() => { escaped.units.u1!.position.q = 9; }).toThrow(TypeError);
    expect(() => { escaped.log.push('x'); }).toThrow(TypeError);
    expect(published.turn).toBe(1);
  });

  it('throws on Object.assign, which TypeScript accepts for a readonly target', () => {
    const published: State = freezePublishedState(makeState());
    // Object.assign's target is typed `T extends {}`, so `readonly` does not stop it: the freeze does.
    expect(() => Object.assign(published.units, { u3: published.units.u1 })).toThrow(TypeError);
    expect(Object.keys(published.units)).toEqual(['u1']);
  });
});

describe('the fixture ownership helpers (tests/helpers/owned-state.ts)', () => {
  it('hand back the same copy while the state holds it, so an installed record stays live', () => {
    const state = createNewGame('rome', 'owned-state-helpers', 'small');
    const published = state.pirates;
    const owned = ownedPirates(state);
    expect(owned).not.toBe(published);
    expect(state.pirates).toBe(owned);
    expect(ownedPirates(state)).toBe(owned);
  });

  it('take a new copy for another state, so the first is never written through it', () => {
    const state = createNewGame('rome', 'owned-state-helpers', 'small');
    ownedPirates(state).nextSpawnCheckTurn = 5;
    const next = { ...state };
    ownedPirates(next).nextSpawnCheckTurn = 9;
    expect(state.pirates?.nextSpawnCheckTurn).toBe(5);
    expect(next.pirates?.nextSpawnCheckTurn).toBe(9);
  });

  it('take a new copy once something else replaced the slice, and fail on a missing holder', () => {
    const state = createNewGame('rome', 'owned-state-helpers', 'small');
    const civ = owned(state.civilizations, 'player');
    const first = ownedDiplomacy(civ);
    if (civ) civ.diplomacy = { ...first, treacheryScore: 3 };
    expect(ownedDiplomacy(civ)).not.toBe(first);
    expect(ownedDiplomacy(civ).treacheryScore).toBe(3);
    expect(() => ownedDiplomacy(owned(state.civilizations, 'nobody'))).toThrow(/undefined/);
  });
});
