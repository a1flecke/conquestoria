import { describe, expect, it } from 'vitest';
import type { GameState, HexCoord, UnitType } from '@/core/types';
import { exposureAt } from '@/engine/ai/ai-tactics-ranking';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, embarked, piece, scene, type Piece } from './puzzles/puzzle-harness';

const ME = 'ai-1';
const FOE = piece('foe', 'swordsman', 'player', at(3, 5));

/** A board in full view. */
function board(...pieces: Piece[]): GameState {
  const state = scene({ player: { cities: [at(0, 0)], atWarWith: [ME] }, ai: { cities: [at(9, 9)] }, pieces: [FOE, ...pieces] });
  const civ = fixtureValue(state.civilizations[ME]);
  const tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
  state.civilizations[ME] = { ...civ, visibility: { ...civ.visibility, tiles } };
  return state;
}
const exposure = (state: GameState, id: string, hex: HexCoord): number =>
  exposureAt({ state, actorId: ME }, fixtureValue(state.units[id]), hex);

describe('what a tile costs a loaded ship (#2308)', () => {
  // A transport in reach of a destroyer, with or without soldiers aboard.
  const PORT = at(5, 5);
  const waters = Object.fromEntries(Array.from({ length: 10 }, (_, q) => q).flatMap(q => [4, 5, 6].map(r => [`${q},${r}`, { terrain: 'coast' as const }])));
  function harbour(cargo: number, escort: Piece[] = []): GameState {
    const crew = Array.from({ length: cargo }, (_, index) => piece(`soldier-${index}`, 'swordsman', ME, at(5, 8)));
    const state = scene({
      tiles: waters, player: { cities: [at(0, 0)], atWarWith: [ME] }, ai: { cities: [at(9, 9)] },
      pieces: [piece('ship', 'transport', ME, PORT), piece('raider', 'destroyer', 'player', at(1, 5)), ...crew, ...escort],
    });
    const civ = fixtureValue(state.civilizations[ME]);
    state.civilizations[ME] = { ...civ, visibility: { ...civ.visibility, tiles: Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'visible' as const])) } };
    return embarked(state, 'ship', crew.map(({ id }) => id));
  }

  it('counts everyone aboard, who go down with it', () => {
    const [empty, one, two] = [0, 1, 2].map(cargo => exposure(harbour(cargo), 'ship', PORT));
    const soldier = fixtureValue(one) - fixtureValue(empty);
    expect(soldier).toBeGreaterThan(1);
    expect(fixtureValue(two) - fixtureValue(one)).toBeCloseTo(soldier);
  });

  it('is less beside a warship, also one that is only about to come', () => {
    const state = harbour(2, [piece('escort', 'destroyer', ME, at(7, 5))]);
    const ship = fixtureValue(state.units['ship']);
    const alone = exposureAt({ state, actorId: ME }, ship, PORT);
    expect(exposureAt({ state, actorId: ME }, ship, PORT, state.units['escort'])).toBeLessThan(alone / 2);
    // Where no enemy can strike, neither ship nor escort makes a difference.
    expect(exposureAt({ state, actorId: ME }, ship, at(9, 6), state.units['escort'])).toBe(exposureAt({ state, actorId: ME }, ship, at(9, 6)));
  });
});

describe('what a tile costs a unit that shares it (#2308)', () => {
  const HERE = at(5, 5);
  const AWAY = at(6, 6);
  const mine = (type: UnitType, hex: HexCoord, health = 100) => piece('mine', type, ME, hex, health);

  it('costs little behind a stronger unit, and more the likelier that one is to fall', () => {
    const alone = exposure(board(mine('warrior', AWAY)), 'mine', HERE);
    const behind = (health: number) => exposure(board(mine('warrior', AWAY), piece('front', 'pikeman', ME, HERE, health)), 'mine', HERE);
    expect(alone).toBeGreaterThan(0);
    expect(behind(100)).toBeLessThan(alone / 2);
    expect(behind(40)).toBeGreaterThanOrEqual(behind(100));
  });

  it('gives a stronger newcomer credit for the unit it covers', () => {
    const covering = exposure(board(mine('pikeman', AWAY), piece('weak', 'archer', ME, HERE, 40)), 'mine', HERE);
    const alone = exposure(board(mine('pikeman', AWAY)), 'mine', HERE);
    expect(covering).toBeLessThan(alone);
  });

  it('is nothing where no enemy can strike, whoever else is there', () => {
    expect(exposure(board(mine('warrior', AWAY), piece('front', 'pikeman', ME, at(9, 8))), 'mine', at(9, 8))).toBe(0);
  });

  it('sorts finite tactical scores ahead of non-finite scores with deterministic id tiebreaking', async () => {
    const { sortRanked } = await import('@/engine/ai/ai-tactics-ranking');
    const action = { kind: 'hold' as const, unitId: 'u-1' };
    const ranked = sortRanked([
      { id: 'b-nan', action, score: Number.NaN, terms: {}, mandatory: false },
      { id: 'a-inf', action, score: Number.POSITIVE_INFINITY, terms: {}, mandatory: false },
      { id: 'c-valid', action, score: 5, terms: {}, mandatory: false },
    ]);
    expect(ranked.map(entry => entry.id)).toEqual(['c-valid', 'a-inf', 'b-nan']);
  });
});
