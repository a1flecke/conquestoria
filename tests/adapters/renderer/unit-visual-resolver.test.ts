import { describe, expect, it } from 'vitest';
import { resolveUnitVisual } from '@/adapters/renderer/unit-visual-resolver';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import type { UnitType } from '@/core/types';
import { PIRATE_HULL_TYPES } from '@/domain/roster/pirate-hulls.catalog';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('unit-visual-resolver', () => {
  it('omits role marker for major civ units', () => {
    const unit = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'warrior' };

    expect(resolveUnitVisual(unit, { player: '#4a90d9' })).toMatchObject({
      role: 'major',
      roleMarker: null,
      color: '#4a90d9',
    });
  });

  it('uses hostile chevron marker for barbarian units', () => {
    const unit = { ...createUnit('warrior', 'barbarian', { q: 0, r: 0 }, mkC()), id: 'barb' };

    expect(resolveUnitVisual(unit, { barbarian: '#8b4513' })).toMatchObject({
      role: 'barbarian',
      roleMarker: 'chevron',
      color: '#8b4513',
    });
  });

  it('uses city-state diamond marker for minor-civ units', () => {
    const unit = { ...createUnit('warrior', 'mc-sparta', { q: 0, r: 0 }, mkC()), id: 'mc-unit' };

    expect(resolveUnitVisual(unit, { 'mc-sparta': '#8a6f2a' })).toMatchObject({
      role: 'minor',
      roleMarker: 'diamond',
      color: '#8a6f2a',
    });
  });

  it('uses a hostile chevron and distinct fallback color for pirate units', () => {
    const unit = { ...createUnit('warrior', 'pirate-7', { q: 0, r: 0 }, mkC()), id: 'pirate' };

    expect(resolveUnitVisual(unit)).toMatchObject({
      role: 'pirate',
      roleMarker: 'chevron',
      color: '#7f1d1d',
    });
  });

  it('classifies rebels independently from major civilizations', () => {
    const unit = { ...createUnit('warrior', 'rebels', { q: 0, r: 0 }, mkC()), id: 'rebel' };

    expect(resolveUnitVisual(unit)).toMatchObject({
      role: 'rebel',
      roleMarker: 'chevron',
    });
  });

  it('provides a concrete fallback icon for every defined unit type', () => {
    for (const unitType of Object.keys(UNIT_DEFINITIONS) as UnitType[]) {
      const unit = { ...createUnit(unitType, 'player', { q: 0, r: 0 }, mkC()), id: unitType };

      expect(resolveUnitVisual(unit).fallbackIcon, unitType).not.toBe('?');
    }
  });

  it('provides era-readable fallback icons for every pirate hull', () => {
    const icons = PIRATE_HULL_TYPES.map(unitType => {
      const unit = { ...createUnit(unitType, 'pirate-1', { q: 0, r: 0 }, mkC()), id: unitType };
      return resolveUnitVisual(unit).fallbackIcon;
    });
    expect(icons.every(icon => icon !== '?')).toBe(true);
    expect(new Set(icons).size).toBeGreaterThanOrEqual(3);
  });
});
