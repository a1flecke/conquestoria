import { describe, expect, it } from 'vitest';
import { carryKnownPathMaps, createOperationalRouting, getKnownPathMap, withKnownMapSession } from '@/ai/ai-operational-routing';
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

// #1934: one ranking call builds one known map per state, whether the shipping question or the routing cache asks
// first, and a map the routing cache held before the call never reaches the call's own source.
describe('withKnownMapSession (#1934)', () => {
  it('shares one fresh map between the source and the routing cache, whichever asks first', () => {
    const sourceFirst = makeState();
    const routingFirst = makeState();
    const routing = createOperationalRouting();

    withKnownMapSession(routing, AI, source => {
      const fromSource = source(sourceFirst);
      expect(getKnownPathMap(sourceFirst, AI, routing)).toBe(fromSource);
      const fromRouting = getKnownPathMap(routingFirst, AI, routing);
      expect(source(routingFirst)).toBe(fromRouting);
      expect(fromSource).toEqual(buildKnownPathMap(sourceFirst, AI));
    });
  });

  it('never hands the source a map the routing cache held before the call', () => {
    const state = makeState();
    const routing = createOperationalRouting();
    const earlier = getKnownPathMap(state, AI, routing);

    withKnownMapSession(routing, AI, source => {
      expect(source(state)).not.toBe(earlier);
      expect(source(state)).toEqual(earlier);
    });
  });

  it('serves only its own owner and closes when the call returns or throws', () => {
    const state = makeState();
    const routing = createOperationalRouting();
    withKnownMapSession(routing, 'someone-else', source => {
      const own = getKnownPathMap(state, AI, routing);
      expect(source(state)).not.toBe(own);
    });
    expect(routing.session).toBeUndefined();

    expect(() => withKnownMapSession(routing, AI, () => {
      throw new Error('ranking failed');
    })).toThrow('ranking failed');
    expect(routing.session).toBeUndefined();
  });
});
