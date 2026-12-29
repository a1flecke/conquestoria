import type { WorkingState } from '@/core/working-state';
import { describe, expect, it, vi } from 'vitest';
import { executeAIUnitAttack } from '@/engine/ai/ai-unit-attack-execution';
import * as cityCapture from '@/systems/city-capture-system';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { HexCoord, Unit, UnitType } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { owned, ownedAll, ownedDiplomacy } from '../../helpers/owned-state';

const AI = 'ai-1';
const HUMAN = 'player';

function makeState(): WorkingState {
  const state = createNewGame({
    civType: 'egypt',
    mapSize: 'small',
    opponentCount: 1,
    gameTitle: 'AI attack execution',
    seed: 'ai-attack-execution',
    opponentChallenge: 'standard',
  });
  state.gameId = 'ai-attack-execution-game';
  state.turn = 12;
  state.units = {};
  state.cities = {};
  owned(state, 'map').wrapsHorizontally = false;
  owned(state, 'map').rivers = [];
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    tile.terrain = 'grassland';
    tile.elevation = 'lowland';
    tile.owner = null;
    tile.improvement = 'none';
    tile.improvementTurnsLeft = 0;
    tile.resource = null;
    tile.hasRiver = false;
  }
  for (const civ of ownedAll(state.civilizations)) {
    civ.units = [];
    civ.cities = [];
  }
  ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [HUMAN];
  ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [AI];
  owned(owned(state.civilizations, AI), 'visibility').tiles = Object.fromEntries(
    Object.keys(state.map.tiles).map(key => [key, 'visible' as const]),
  );
  return state;
}

function addUnit(state: WorkingState, id: string, type: UnitType, owner: string, position: HexCoord, overrides: Partial<Unit> = {}): void {
  state.units[id] = { ...createUnit(type, owner, position, state.idCounters), id, ...overrides };
  if (state.civilizations[owner]) owned(state.civilizations, owner).units.push(id);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

// #1934: the AI's attack runs on the state it is given, without a whole-state copy. Each step returns a new state
// and leaves its input as it was, so the result equals the result on a copy and the input is untouched.
describe('executeAIUnitAttack leaves its input as it was (#1934)', () => {
  function battle(defenderHealth: number, withCity: boolean): WorkingState {
    const state = makeState();
    addUnit(state, 'att', 'swordsman', AI, { q: 3, r: 3 });
    addUnit(state, 'def', 'warrior', HUMAN, { q: 4, r: 3 }, { health: defenderHealth });
    if (withCity) {
      addUnit(state, 'home', 'settler', HUMAN, { q: 9, r: 9 });
      const capital = foundCity(HUMAN, { q: 9, r: 9 }, state.map, state.idCounters);
      state.cities[capital.id] = capital;
      owned(state.civilizations, HUMAN).cities.push(capital.id);
      const city = foundCity(HUMAN, { q: 4, r: 3 }, state.map, state.idCounters);
      city.id = 'target-city';
      state.cities[city.id] = city;
      owned(state.civilizations, HUMAN).cities.push(city.id);
    }
    return state;
  }

  it('never attempts to advance into a city from two tiles away after defeating the garrison', () => {
    const state = battle(1, true);
    state.units.att = { ...state.units.att!, type: 'catapult', position: { q: 2, r: 3 } };
    const assault = vi.spyOn(cityCapture, 'beginMajorCityAssault');
    try {
      const after = executeAIUnitAttack(state, 'att', 'def', AI, new EventBus()).state;
      expect(after.units.def).toBeUndefined();
      expect(assault.mock.calls.length).toBe(0);
    } finally {
      assault.mockRestore();
    }
  });

  it.each([
    ['wounds the defender', 100, false],
    ['kills the defender', 5, false],
    ['kills a city garrison and assaults the city', 5, true],
  ] as const)('an attack that %s equals the attack on a copy', (_outcome, health, withCity) => {
    const state = battle(health, withCity);
    const copied = structuredClone(state);
    const expected = executeAIUnitAttack(copied, 'att', 'def', AI, new EventBus());
    const before = structuredClone(state);

    const clone = vi.spyOn(globalThis, 'structuredClone');

    // A write anywhere in the frozen state throws in a module (strict mode).
    const result = executeAIUnitAttack(deepFreeze(state), 'att', 'def', AI, new EventBus());

    const copiedInput = clone.mock.calls.some(([value]) => value === state);
    clone.mockRestore();
    expect(copiedInput).toBe(false);
    expect(state).toEqual(before);
    expect(result).toEqual(expected);
  });
});
