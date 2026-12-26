import { describe, expect, it } from 'vitest';
import type { UnitType } from '@/core/types';
import {
  cityWorth, exchangeValue, exposureCost, PTE, unitTypeWorth, unitWorth, VALUE_MODULATION,
} from '@/engine/ai/ai-value-model';

const exchange = (kill: number, death: number, dealt = 40, taken = 20) => ({
  defenderKillChance: kill, attackerDeathChance: death,
  defenderDamage: { min: dealt, max: dealt, expected: dealt }, attackerDamage: { min: taken, max: taken, expected: taken },
});
const unit = (type: UnitType, health = 100) => ({ type, health });

describe('production-turn equivalents (#2307)', () => {
  it.each([
    [1, 'axeman'], [2, 'swordsman'], [3, 'pikeman'], [5, 'musketeer'], [7, 'rifleman'], [9, 'infantry'], [11, 'main_battle_tank'],
  ] as const)('a line unit of era %i is worth about six turns of a city: %s', (era, type) => {
    expect(unitTypeWorth(type, era)).toBeGreaterThan(4);
    expect(unitTypeWorth(type, era)).toBeLessThan(9);
  });

  it('an old unit is worth less as the world moves on, and a hurt one less than a sound one', () => {
    expect(unitTypeWorth('warrior', 9)).toBeLessThan(unitTypeWorth('warrior', 2));
    expect(unitWorth(unit('swordsman', 20), 2)).toBeLessThan(unitWorth(unit('swordsman'), 2));
    expect(unitWorth(unit('swordsman', 1), 2)).toBeGreaterThan(unitWorth(unit('swordsman'), 2) * 0.49);
  });

  it('values what cannot be trained by its strength', () => {
    expect(unitTypeWorth('beast_boar', 1)).toBeGreaterThan(0);
  });

  it('orders the great prizes: a city, then a founding, then a line unit, then a march', () => {
    const march = PTE.advance + 3 * PTE.tile;
    expect(cityWorth({ population: 1 })).toBeGreaterThan(PTE.foundCity);
    expect(PTE.foundCity).toBeGreaterThan(unitTypeWorth('swordsman', 2));
    expect(unitTypeWorth('swordsman', 2)).toBeGreaterThan(march);
    expect(cityWorth({ population: 9 })).toBeGreaterThan(cityWorth({ population: 3 }));
  });

  it('a certain kill is worth more than wounding, and a likely death more than eats it', () => {
    const value = (kill: number, death: number) =>
      exchangeValue(unit('swordsman'), unit('swordsman'), exchange(kill, death), 2, VALUE_MODULATION.standard);
    expect(value(1, 0)).toBeGreaterThan(value(0, 0));
    expect(value(0, 0)).toBeGreaterThan(0);
    expect(value(0, 0.9)).toBeLessThan(0);
  });

  it('an obsolete unit does not trade most of its health for a scratch', () => {
    // aiRound@e2: a warrior in the fifth era, expected to lose 55 of its 63 health to do 26 to an archer.
    expect(exchangeValue(unit('warrior', 63), unit('archer', 80), exchange(0, 0.21, 26, 55), 5, VALUE_MODULATION.standard))
      .toBeLessThan(exchangeValue(unit('archer', 80), unit('warrior', 63), exchange(0, 0, 55, 26), 5, VALUE_MODULATION.standard) / 4);
  });

  it('an exposed tile costs more the likelier death is, and less in company', () => {
    const cost = (killRisk: number, supporters: number) =>
      exposureCost(unit('swordsman'), { damage: 50, killRisk, supporters }, 2, VALUE_MODULATION.standard);
    expect(cost(0.8, 0)).toBeGreaterThan(cost(0.1, 0));
    expect(cost(0.8, 2)).toBeLessThan(cost(0.8, 0));
  });

  it('Explorer finds the same fight less attractive than Standard, and Standard than Veteran', () => {
    const value = (level: keyof typeof VALUE_MODULATION) =>
      exchangeValue(unit('swordsman'), unit('swordsman'), exchange(0.5, 0.1), 2, VALUE_MODULATION[level]);
    expect(value('explorer')).toBeLessThan(value('standard'));
    expect(value('standard')).toBeLessThan(value('veteran'));
  });
});
