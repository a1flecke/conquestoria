import { describe, expect, it } from 'vitest';
import { carryKnownPathMaps, createOperationalRouting, getKnownPathMap } from '@/ai/ai-operational-routing';
import { buildKnownPathMap } from '@/ai/ai-path-knowledge';
import { createNewGame } from '@/core/game-state';
import type { GameState } from '@/core/types';

const AI = 'ai-1';

function makeState(): GameState {
  return createNewGame({
    civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Routing', seed: 'operational-routing',
  });
}

// #1934: a lookahead step that only replaced unit records keeps `map` and `civilizations`, the only inputs of a
// known map, so it is handed the step before's maps instead of rebuilding them.
describe('carryKnownPathMaps (#1934)', () => {
  it('hands a unit-only step the known map of the step before, equal to a fresh build', () => {
    const state = makeState();
    const routing = createOperationalRouting();
    const before = getKnownPathMap(state, AI, routing);
    const next: GameState = { ...state, units: { ...state.units } };

    carryKnownPathMaps(routing, state, next);

    expect(getKnownPathMap(next, AI, routing)).toBe(before);
    expect(getKnownPathMap(next, AI, routing)).toEqual(buildKnownPathMap(next, AI));
  });

  it.each([
    ['map', (state: GameState): GameState => ({ ...state, map: { ...state.map } })],
    ['civilizations', (state: GameState): GameState => ({ ...state, civilizations: { ...state.civilizations } })],
  ])('rebuilds when the step replaced %s', (_, step) => {
    const state = makeState();
    const routing = createOperationalRouting();
    const before = getKnownPathMap(state, AI, routing);
    const next = step(state);

    carryKnownPathMaps(routing, state, next);

    expect(getKnownPathMap(next, AI, routing)).not.toBe(before);
  });

  it('never replaces maps a state already has', () => {
    const state = makeState();
    const routing = createOperationalRouting();
    getKnownPathMap(state, AI, routing);
    const next: GameState = { ...state, units: { ...state.units } };
    const own = getKnownPathMap(next, AI, routing);

    carryKnownPathMaps(routing, state, next);

    expect(getKnownPathMap(next, AI, routing)).toBe(own);
  });
});
