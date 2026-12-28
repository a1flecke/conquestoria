import { describe, expect, it } from 'vitest';
import type { UnitType } from '@/core/types';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { isSpyUnitType } from '@/domain/roster/spy-units.catalog';

/** Each line in the order the game hands its units out. */
const LAND_LINES: Record<'foot' | 'mounted' | 'armor', UnitType[]> = {
  foot: ['warrior', 'spearman', 'swordsman', 'pikeman', 'musketeer', 'rifleman', 'machine_gunner', 'infantry', 'mechanized_infantry', 'exosuit_infantry'],
  mounted: ['horseman', 'chariot', 'knight', 'cavalry', 'cuirassier'],
  armor: ['armored_car', 'tank', 'main_battle_tank'],
};

/** Land fighters outside the lines, each with why it may be weaker than a contemporary. */
const OUTSIDE_THE_LINES: Partial<Record<UnitType, string>> = {
  war_elephant: 'one-off beast-handler successor, not a mounted step',
  grenadier: 'assault specialist',
  marine: 'amphibious specialist',
  paratrooper: 'airborne specialist',
  anti_tank_gun: 'dedicated anti-armor support',
  mobile_aa: 'dedicated air-defense support',
};

const eraOf = (type: UnitType): number => {
  const entry = TRAINABLE_UNITS.find(unit => unit.type === type)!;
  const techs = [entry.techRequired, ...(entry.requiredTechs ?? [])].filter(Boolean);
  return Math.max(1, ...techs.map(id => TECH_TREE.find(tech => tech.id === id)!.era));
};

describe('#2344 unit power curve', () => {
  it.each(Object.entries(LAND_LINES))('the %s line never gets weaker', (_line, units) => {
    for (let i = 1; i < units.length; i++) {
      const [earlier, later] = [units[i - 1]!, units[i]!];
      expect(eraOf(later), `${later} era`).toBeGreaterThanOrEqual(eraOf(earlier));
      expect(UNIT_DEFINITIONS[later].strength, `${later} after ${earlier}`)
        .toBeGreaterThanOrEqual(UNIT_DEFINITIONS[earlier].strength);
    }
  });

  it('lists no unit both in a line and outside them', () => {
    const inLines = Object.values(LAND_LINES).flat();
    expect(inLines.filter(type => OUTSIDE_THE_LINES[type])).toEqual([]);
  });

  it('unlocks at most 9 combat units in any era (spies aside)', () => {
    const byEra = new Map<number, UnitType[]>();
    for (const unit of TRAINABLE_UNITS) {
      if (isSpyUnitType(unit.type) || UNIT_DEFINITIONS[unit.type].strength <= 0 || !unit.techRequired) continue;
      const era = eraOf(unit.type);
      byEra.set(era, [...(byEra.get(era) ?? []), unit.type]);
    }
    for (const [era, units] of byEra) expect(units.length, `era ${era}: ${units.join(', ')}`).toBeLessThanOrEqual(9);
  });

  it('no tech lists a unit it does not gate', () => {
    for (const tech of TECH_TREE) {
      for (const type of tech.unlocksUnits ?? []) {
        const unit = TRAINABLE_UNITS.find(candidate => candidate.type === type)!;
        expect([unit.techRequired, ...(unit.requiredTechs ?? [])], `${tech.id} lists ${type}`).toContain(tech.id);
      }
    }
  });

  it.each([
    ['mechanized_infantry', 'highway-network'],
    ['mobile_aa', 'radar-systems'],
  ] as const)('%s is unlocked and named by %s', (type, techId) => {
    expect(TRAINABLE_UNITS.find(unit => unit.type === type)?.techRequired).toBe(techId);
    expect(TECH_TREE.find(tech => tech.id === techId)?.unlocksUnits).toContain(type);
  });

  it('only the techs that unlock Mechanized Infantry and Mobile AA name them', () => {
    const naming = (name: string) => TECH_TREE.filter(tech => tech.unlocks.join(' ').includes(name)).map(tech => tech.id);
    expect(naming('Mechanized Infantry')).toEqual(['highway-network']);
    expect(naming('Mobile AA')).toEqual(['radar-systems']);
  });
});
