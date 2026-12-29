import { describe, expect, it } from 'vitest';
import type { PerceivedUnit } from '@/domain/visibility/actor-perception.types';
import type { WorkingState } from '@/core/working-state';
import { rememberedFoes, seenFoes } from '@/engine/ai/ai-known-foes';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, piece, scene, type Piece } from './puzzles/puzzle-harness';

const ME = 'ai-1';

function board(pieces: Piece[], atWar = true): WorkingState {
  return scene({
    player: { cities: [at(0, 0)], ...(atWar ? { atWarWith: [ME] } : {}) }, ai: { cities: [at(9, 9)] }, pieces,
  });
}

function hide(state: WorkingState, key: string): void {
  const civ = fixtureValue(state.civilizations[ME]);
  state.civilizations[ME] = { ...civ, visibility: { ...civ.visibility, tiles: { ...civ.visibility.tiles, [key]: 'fog' } } };
}

const MINE = piece('mine', 'warrior', ME, at(5, 5));
const FOE = piece('foe', 'archer', 'player', at(4, 5), 40);

const memory: PerceivedUnit = {
  id: 'foe', owner: 'player', type: 'archer', position: at(4, 5), lastSeenTurn: 1, confidence: 'remembered', healthBand: 'damaged',
};

describe('the enemies a civilization knows of (#2308)', () => {
  it('sees a hostile unit in view as it stands', () => {
    expect(seenFoes(board([MINE, FOE]), ME)).toMatchObject([{ id: 'foe', type: 'archer', health: 40 }]);
  });

  it('leaves out a unit in fog and one it is at peace with', () => {
    const fogged = board([MINE, FOE]);
    hide(fogged, '4,5');
    expect(seenFoes(fogged, ME)).toEqual([]);
    expect(seenFoes(board([MINE, FOE], false), ME)).toEqual([]);
  });

  it('remembers a unit where it was last seen, with the health it seemed to have and not its real one', () => {
    const state = board([MINE, FOE]);
    hide(state, '4,5');
    expect(rememberedFoes(state, ME, [memory], [])).toMatchObject([
      { id: 'foe', owner: 'player', type: 'archer', position: at(4, 5), health: 52 },
    ]);
  });

  it('drops a memory once the unit is in view, or its old tile is and it is not there', () => {
    const state = board([MINE, FOE]);
    expect(rememberedFoes(state, ME, [memory], seenFoes(state, ME))).toEqual([]);
    expect(rememberedFoes(state, ME, [{ ...memory, id: 'gone', position: at(5, 4) }], seenFoes(state, ME))).toEqual([]);
  });

  it('forgets nobody dangerous it was told of, and nobody it is at peace with counts', () => {
    const war = board([MINE, FOE]);
    hide(war, '4,5');
    expect(rememberedFoes(war, ME, [{ ...memory, type: 'settler' }, { ...memory, confidence: 'rumored' }], [])).toEqual([]);
    const peace = board([MINE, FOE], false);
    hide(peace, '4,5');
    expect(rememberedFoes(peace, ME, [memory], [])).toEqual([]);
  });

  it('ignores dead units in seenFoes and bystanderOn', async () => {
    const { bystanderOn } = await import('@/engine/ai/ai-known-foes');
    const state = board([MINE, { ...FOE, health: 0 }]);
    expect(seenFoes(state, ME)).toEqual([]);
    expect(bystanderOn(state, ME, at(4, 5))).toBe(false);
  });
});
