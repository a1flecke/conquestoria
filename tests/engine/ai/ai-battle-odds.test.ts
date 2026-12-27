import { describe, expect, it } from 'vitest';
import type { GameState, Unit } from '@/core/types';
import { battleOdds } from '@/engine/ai/ai-battle-odds';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, piece, scene, type Piece } from './puzzles/puzzle-harness';

const ME = 'ai-1';

function board(...pieces: Piece[]): GameState {
  return scene({ player: { cities: [at(0, 0)], atWarWith: [ME] }, ai: { cities: [at(9, 9)] }, pieces });
}
const units = (state: GameState, owner: string): Unit[] => Object.values(state.units).filter(unit => unit.owner === owner);
const odds = (state: GameState) => battleOdds(state, ME, units(state, ME), units(state, 'player'));

const warrior = (id: string, q: number, r: number, health?: number) => piece(id, 'warrior', ME, at(q, r), health);

describe('how long each side of a fight lasts (#2308)', () => {
  it('has nothing to kill where nobody stands', () => {
    expect(odds(board(warrior('a', 5, 5)))).toEqual([{ killTurns: 0, deathTurns: Infinity }]);
  });

  it('gets better with each unit that joins', () => {
    const [alone, pair, three] = odds(board(warrior('a', 5, 5), warrior('b', 5, 6), warrior('c', 6, 5), piece('foe', 'warrior', 'player', at(3, 5))));
    expect(fixtureValue(pair).killTurns).toBeCloseTo(fixtureValue(alone).killTurns / 2, 1);
    expect(fixtureValue(three).killTurns).toBeLessThan(fixtureValue(pair).killTurns);
    expect(fixtureValue(three).deathTurns).toBeGreaterThan(fixtureValue(alone).deathTurns);
  });

  it('is worse against more, stronger or healthier enemies, and with hurt units', () => {
    const ratio = (...pieces: Piece[]) => {
      const [answer] = odds(board(...pieces));
      return fixtureValue(answer).deathTurns / fixtureValue(answer).killTurns;
    };
    const mine = warrior('a', 5, 5);
    const even = ratio(mine, piece('foe', 'warrior', 'player', at(3, 5)));
    expect(ratio(mine, piece('foe', 'warrior', 'player', at(3, 5)), piece('foe-2', 'warrior', 'player', at(3, 6)))).toBeLessThan(even);
    expect(ratio(mine, piece('foe', 'swordsman', 'player', at(3, 5)))).toBeLessThan(even);
    expect(ratio(mine, piece('foe', 'warrior', 'player', at(3, 5), 50))).toBeGreaterThan(even);
    expect(ratio(warrior('a', 5, 5, 50), piece('foe', 'warrior', 'player', at(3, 5)))).toBeLessThan(even);
  });

  it('counts a garrison too large to weigh one by one as more of the same', () => {
    const crowd = (size: number) => odds(board(warrior('a', 7, 7),
      ...Array.from({ length: size }, (_, index) => piece(`foe-${index}`, 'warrior', 'player', at(index % 5, 1 + Math.floor(index / 5))))));
    const [eight] = crowd(8);
    const [ten] = crowd(10);
    expect(fixtureValue(ten).killTurns / fixtureValue(eight).killTurns).toBeCloseTo(10 / 8, 1);
    expect(fixtureValue(ten).deathTurns).toBeLessThan(fixtureValue(eight).deathTurns);
  });
});
