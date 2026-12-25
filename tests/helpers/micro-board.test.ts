import { describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import * as mapGenerator from '@/engine/worldgen/map-generator';
import { assertGameStateInvariants } from './game-state-invariants';
import { createMicroBoard } from './micro-board';

describe('createMicroBoard', () => {
  it('has the same top-level and civilization slots as a real new game, so it cannot drift from one', () => {
    const real = createNewGame(undefined, 'micro-board-shape', 'small');
    const board = createMicroBoard();

    expect(Object.keys(board).sort()).toEqual(Object.keys(real).sort());
    expect(Object.keys(board.civilizations)).toEqual(Object.keys(real.civilizations));
    expect(Object.keys(board.civilizations['ai-1']!).sort()).toEqual(Object.keys(real.civilizations['ai-1']!).sort());
    expect(Object.keys(board.settings).sort()).toEqual(Object.keys(real.settings).sort());
  });

  it('gives each civilization a settler and a warrior that see their surroundings', () => {
    const board = createMicroBoard();

    for (const civ of Object.values(board.civilizations)) {
      expect(civ.units.map(id => board.units[id]!.type).sort()).toEqual(['settler', 'warrior']);
      const start = board.units[civ.units[0]!]!.position;
      expect(civ.visibility.tiles[hexKey(start)]).toBe('visible');
    }
    expect(Object.keys(board.map.tiles)).toHaveLength(board.map.width * board.map.height);
    expect(board.cities).toEqual({});
    expect(board.barbarianCamps).toEqual({});
    expect(board.minorCivs).toEqual({});
  });

  it('starts every civilization on a tile of its own', () => {
    const board = createMicroBoard({ civs: { 'ai-2': {}, 'ai-3': {}, 'ai-4': {}, 'ai-5': {} } });
    const starts = Object.values(board.civilizations).map(civ => hexKey(board.units[civ.units[0]!]!.position));

    expect(new Set(starts).size).toBe(6);
  });

  it('places the terrain, cities, units, war, camps and city-states it is told to', () => {
    const board = createMicroBoard({
      width: 12,
      height: 8,
      wraps: true,
      terrain: 'plains',
      tiles: { '5,5': { terrain: 'ocean' }, '2,3': { resource: 'iron' } },
      civs: {
        player: { cities: [{ q: 1, r: 1 }], units: [['swordsman', { q: 2, r: 1 }]] },
        'ai-1': { civType: 'rome', start: { q: 8, r: 4 }, atWarWith: ['player'], techs: ['archery'] },
      },
      units: [{ type: 'warrior', owner: 'barbarian', at: { q: 4, r: 4 }, id: 'raider' }],
      camps: [{ id: 'camp-a', at: { q: 6, r: 2 } }],
      minorCivs: [{ definitionId: 'sparta', at: { q: 10, r: 6 } }],
    });

    expect(board.map).toMatchObject({ width: 12, height: 8, wrapsHorizontally: true });
    expect(board.map.tiles['5,5']!.terrain).toBe('ocean');
    expect(board.map.tiles['2,3']!.resource).toBe('iron');
    expect(board.civilizations.player!.cities.map(id => board.cities[id]!.position)).toEqual([{ q: 1, r: 1 }]);
    expect(board.civilizations.player!.units.map(id => board.units[id]!.type)).toEqual(['swordsman']);
    expect(board.civilizations['ai-1']!.civType).toBe('rome');
    expect(board.civilizations['ai-1']!.techState.completed).toEqual(['archery']);
    expect(board.civilizations['ai-1']!.diplomacy.atWarWith).toEqual(['player']);
    expect(board.civilizations.player!.diplomacy.atWarWith).toEqual(['ai-1']);
    expect(board.units.raider).toMatchObject({ owner: 'barbarian', position: { q: 4, r: 4 } });
    expect(board.barbarianCamps['camp-a']!.position).toEqual({ q: 6, r: 2 });
    const minor = board.minorCivs['mc-sparta']!;
    expect(board.cities[minor.cityId]).toMatchObject({ owner: 'mc-sparta', position: { q: 10, r: 6 } });
    expect(minor.units.map(id => board.units[id]!.owner)).toEqual(['mc-sparta']);
  });

  it('is the same board every time and survives a save round trip', () => {
    const build = () => createMicroBoard({ seed: 'twice', civs: { 'ai-1': { cities: [{ q: 7, r: 7 }] } } });

    expect(build()).toEqual(build());
    expect(build().gameId).not.toBe(createMicroBoard({ seed: 'other' }).gameId);
    assertGameStateInvariants(build(), { verifySaveLoadRoundTrip: true });
  });

  it('keys its seeded randomness the way a real game with that seed does', () => {
    expect(createMicroBoard({ seed: 'same-seed' }).gameId)
      .toBe(createNewGame(undefined, 'same-seed', 'small').gameId);
  });

  it('plays a full round', () => {
    const next = processTurn(createMicroBoard({ civs: { 'ai-1': { cities: [{ q: 7, r: 7 }] } } }), new EventBus());

    expect(next.turn).toBe(2);
    assertGameStateInvariants(next);
  });

  it('refuses a board that breaks a game-state invariant unless verification is off', () => {
    const adrift = { terrain: 'ocean' as const, civs: { player: { units: [['warrior', { q: 3, r: 3 }]] as const }, 'ai-1': { units: [] } } };

    expect(() => createMicroBoard(adrift)).toThrow(/units-on-enterable-terrain/);
    expect(() => createMicroBoard({ ...adrift, verifyInvariants: false })).not.toThrow();
  });

  it('refuses a position off the map and a repeated unit id', () => {
    expect(() => createMicroBoard({ tiles: { '40,0': { terrain: 'ocean' } } })).toThrow(/off the 10x10 board/);
    const unit = { type: 'warrior' as const, owner: 'barbarian', id: 'twin' };
    expect(() => createMicroBoard({ units: [{ ...unit, at: { q: 5, r: 5 } }, { ...unit, at: { q: 6, r: 5 } }] }))
      .toThrow(/twin/);
  });

  // Speed is what the builder is for, but a wall-clock limit never gates here (performance-budgets.md): one failed
  // a shared runner at 0.53 ms. What makes it fast is pinned instead.
  it('builds a board without generating a map', () => {
    const generate = vi.spyOn(mapGenerator, 'generateMap');

    createMicroBoard({ width: 30, height: 30 });
    expect(generate).not.toHaveBeenCalled();

    createNewGame('rome', 'micro-board-control', 'small');
    expect(generate).toHaveBeenCalled();
    generate.mockRestore();
  });
});
