import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GameState, Unit } from '@/core/types';
import { afterBlow, createKillMatrix, deathChance, knownHealth, survivingHealth, type Blow } from '@/engine/ai/ai-kill-matrix';
import * as battleForecast from '@/domain/combat/battle-forecast.queries';
import { buildCombatContextForDefender, buildObservedCombatContext } from '@/domain/combat/combat-context.queries';
import { estimateCombatEraForViewer } from '@/domain/research/era-resolution.queries';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, piece, scene, type Piece } from './puzzles/puzzle-harness';

const ME = 'ai-1';

function board(...pieces: Piece[]): GameState {
  return scene({ player: { cities: [at(0, 0)], atWarWith: [ME] }, ai: { cities: [at(9, 9)] }, pieces });
}
const unitIn = (state: GameState, id: string): Unit => fixtureValue(state.units[id]);

describe('the health a unit has left, as odds (#2308)', () => {
  const blow = (...dealt: Array<[number, number]>): Blow => ({ dealt, taken: 0, death: 0 });

  it('starts from what is known', () => {
    expect(survivingHealth(knownHealth(40))).toBe(40);
    expect(deathChance(knownHealth(40))).toBe(0);
    expect(survivingHealth(knownHealth(66.6))).toBe(67);
    expect(survivingHealth(knownHealth(0.2))).toBe(1);
  });

  it('kills with two blows what neither kills alone', () => {
    const once = afterBlow(knownHealth(50), blow([20, 0.5], [30, 0.5]), 1);
    expect(deathChance(once)).toBe(0);
    expect(survivingHealth(once)).toBe(25);
    // Dead unless both rolled low.
    expect(deathChance(afterBlow(once, blow([20, 0.5], [30, 0.5]), 1))).toBe(0.75);
  });

  it('weighs a blow that may not land', () => {
    const half = afterBlow(knownHealth(30), blow([30, 1]), 0.5);
    expect(deathChance(half)).toBe(0.5);
    expect(survivingHealth(half)).toBe(30);
  });

  it('never adds up to more than one, and the dead stay dead', () => {
    let health = knownHealth(60);
    for (let blows = 0; blows < 4; blows += 1) {
      const before = deathChance(health);
      health = afterBlow(health, blow([10, 0.3], [25, 0.4], [70, 0.3]), 0.8);
      expect(deathChance(health)).toBeGreaterThan(before);
      expect(health.reduce((sum, chance) => sum + chance, 0)).toBeCloseTo(1, 10);
    }
  });
});

describe('the kill matrix (#2308)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('says what the forecast says about one blow', () => {
    const state = board(piece('mine', 'swordsman', ME, at(5, 5)), piece('foe', 'warrior', 'player', at(6, 5), 60));
    const mine = unitIn(state, 'mine');
    const foe = unitIn(state, 'foe');
    const { dealt, taken, death } = createKillMatrix(ME).blow(state, mine, foe, 0);
    const forecast = battleForecast.forecastCombat(mine, foe, state.map, buildObservedCombatContext(state, ME, mine, foe),
      estimateCombatEraForViewer(state, ME, 'player'), state);
    expect(deathChance(afterBlow(knownHealth(60), { dealt, taken, death }, 1))).toBeCloseTo(forecast.defenderKillChance, 10);
    expect(death).toBeCloseTo(forecast.attackerDeathChance, 10);
    expect(taken).toBeCloseTo(forecast.attackerDamage.expected, 0);
    expect(dealt.reduce((sum, [, chance]) => sum + chance, 0)).toBeCloseTo(1, 10);
  });

  it('forecasts a pair once for each place, health and flank it meets', () => {
    const state = board(piece('mine', 'swordsman', ME, at(5, 5)), piece('foe', 'warrior', 'player', at(6, 5)));
    const sampled = vi.spyOn(battleForecast, 'sampleCombat');
    const matrix = createKillMatrix(ME);
    const mine = unitIn(state, 'mine');
    const foe = unitIn(state, 'foe');
    const first = matrix.blow(state, mine, foe, 0);
    expect(matrix.blow(state, { ...mine }, { ...foe }, 0)).toBe(first);
    expect(sampled).toHaveBeenCalledTimes(1);
    matrix.blow(state, mine, foe, 1);
    matrix.blow(state, { ...mine, health: 50 }, foe, 0);
    matrix.blow(state, mine, { ...foe, health: 50 }, 0);
    matrix.blow(state, { ...mine, position: at(6, 4) }, foe, 0);
    expect(sampled).toHaveBeenCalledTimes(5);
  });

  it('knows nothing of the enemy that its civilization does not', () => {
    const facing = (techs: string[]) => scene({
      player: { cities: [at(0, 0)], atWarWith: [ME], techs }, ai: { cities: [at(9, 9)] },
      pieces: [piece('mine', 'swordsman', ME, at(5, 5)), piece('foe', 'warrior', 'player', at(6, 5))],
    });
    const plain = facing([]);
    const learned = facing(['tactics']);
    const really = (state: GameState) => buildCombatContextForDefender(state, unitIn(state, 'mine'), unitIn(state, 'foe'));
    expect(really(learned)).not.toEqual(really(plain));
    const answer = (state: GameState) => createKillMatrix(ME).blow(state, unitIn(state, 'mine'), unitIn(state, 'foe'), 0);
    expect(answer(learned)).toEqual(answer(plain));
  });
});
