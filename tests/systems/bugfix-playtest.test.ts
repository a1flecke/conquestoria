import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { moveUnit } from '@/domain/units/low-level-move.commands';
import { getMovementCost } from '@/domain/units/movement-cost.queries';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('playtest bugfixes', () => {
  it('archer unit exists and is gated by archery tech (#34)', () => {
    expect(UNIT_DEFINITIONS.archer.strength).toBeGreaterThan(0);
    const trainable = TRAINABLE_UNITS.find(u => u.type === 'archer');
    expect(trainable!.techRequired).toBe('archery');
  });

  it('movement deducts correct terrain cost (#27)', () => {
    const unit = createUnit('warrior', 'civ-a', { q: 0, r: 0 }, mkC());
    const moved = moveUnit(unit, { q: 1, r: 0 }, 2); // forest cost
    expect(moved.movementPointsLeft).toBe(0); // 2 - 2 = 0
  });

  it('getMovementCost returns correct values for terrain types (#27)', () => {
    expect(getMovementCost('grassland')).toBe(1);
    expect(getMovementCost('plains')).toBe(1);
    expect(getMovementCost('forest')).toBe(2);
    expect(getMovementCost('hills')).toBe(2);
    expect(getMovementCost('mountain')).toBe(4);
  });

  it('granary requires granary-design tech (#19)', () => {
    expect(fixtureValue(BUILDINGS.granary).techRequired).toBe('granary-design');
  });
});
