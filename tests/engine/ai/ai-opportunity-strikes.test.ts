import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { strikeOpportunities } from '@/engine/ai/ai-opportunity-strikes';
import { EventBus } from '@/kernel/event-bus';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, piece, scene, type Piece } from './puzzles/puzzle-harness';

const ME = 'ai-1';

function board(pieces: Piece[], atWar = true): WorkingState {
  return scene({
    player: { cities: [at(0, 0)], ...(atWar ? { atWarWith: [ME] } : {}) }, ai: { cities: [at(9, 9)] }, pieces,
  });
}
const strike = (state: GameState, planned: string[] = []): GameState =>
  strikeOpportunities(state, ME, new Set(planned), new EventBus());
const health = (state: GameState, id: string): number => state.units[id]?.health ?? 0;

const MINE = piece('mine', 'swordsman', ME, at(5, 5));
const PREY = piece('prey', 'warrior', 'player', at(4, 5));

describe('fights outside a plan (#2307)', () => {
  it('takes a fight worth having, from where it stands', () => {
    const after = strike(board([MINE, PREY]));
    expect(health(after, 'prey')).toBeLessThan(100);
    expect(fixtureValue(after.units['mine']).position).toEqual(at(5, 5));
  });

  it('leaves a unit to the plan that owns it', () => {
    expect(health(strike(board([MINE, PREY]), ['mine']), 'prey')).toBe(100);
  });

  it('does not fight at peace, out of reach, or at bad odds', () => {
    expect(health(strike(board([MINE, PREY], false)), 'prey')).toBe(100);
    expect(health(strike(board([MINE, piece('prey', 'warrior', 'player', at(3, 5))])), 'prey')).toBe(100);
    expect(health(strike(board([MINE, piece('prey', 'tank', 'player', at(4, 5))])), 'prey')).toBe(100);
  });

  it('does not strike what it cannot see', () => {
    const state = board([MINE, PREY]);
    const civ = fixtureValue(state.civilizations[ME]);
    state.civilizations[ME] = {
      ...civ, visibility: { ...civ.visibility, tiles: { ...civ.visibility.tiles, '4,5': 'fog' } },
    };
    expect(health(strike(state), 'prey')).toBe(100);
  });

  it('picks the better of two fights', () => {
    const after = strike(board([MINE, PREY, piece('hard', 'pikeman', 'player', at(6, 5))]));
    expect(health(after, 'prey')).toBeLessThan(100);
    expect(health(after, 'hard')).toBe(100);
  });
});
