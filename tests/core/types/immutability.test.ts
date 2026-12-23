import { createNewGame } from '@/core/game-state';
import { owned, ownedDiplomacy, ownedPirates } from '../../helpers/owned-state';
import { describe, expect, it } from 'vitest';
import type { GameSession, GameStateReader } from '@/app/ports';
import { draftOf, type DeepReadonly, type Draft } from '@/core/types/immutability';
import { freezePublishedState } from '@/systems/published-state-freeze';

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

describe('#1976 immutable state: refused at compile time', () => {
  it('declares its refusals as compile-time fixtures', () => {
    // direct, nested, record, delete, array, tuple, map and set writes; a Draft parameter given published state or an
    // alias of it; a reader used as a session. Each `@ts-expect-error` above fails `tsc` if its write becomes legal.
    expect([refusedWrites, refusedOwnership, refusedPublication].every(f => typeof f === 'function')).toBe(true);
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
