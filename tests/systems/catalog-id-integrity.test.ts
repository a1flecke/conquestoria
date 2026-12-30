import { describe, it, expect } from 'vitest';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { TRADE_TECHS, ALLIANCE_TECHS, NAP_TECHS } from '@/domain/diplomacy/diplomacy-actions.rules';
import { EMBARGO_TECHS } from '@/domain/diplomacy/diplomacy-embargoes.commands';
import { WRITING_TECHS } from '@/domain/diplomacy/diplomacy-leagues.commands';
import { ESPIONAGE_TECH_MAX_SPIES } from '@/systems/espionage-system';
import { MELEE_RANGED_UNIT_TYPES } from '@/domain/production/trainable-units.catalog';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { UNIT_MODIFIERS } from '@/domain/roster/unit-modifiers.catalog';

const techIds = new Set(TECH_TREE.map(t => t.id));
const unitTypes = new Set(Object.keys(UNIT_DEFINITIONS));

describe('catalog-id-integrity', () => {
  describe('diplomacy tech gate lists reference real techs', () => {
    it.each([
      ['TRADE_TECHS', TRADE_TECHS],
      ['ALLIANCE_TECHS', ALLIANCE_TECHS],
      ['NAP_TECHS', NAP_TECHS],
      ['EMBARGO_TECHS', EMBARGO_TECHS],
      ['WRITING_TECHS', WRITING_TECHS],
    ])('every id in %s exists in TECH_TREE', (_name, ids) => {
      for (const id of ids) {
        expect(techIds.has(id)).toBe(true);
      }
    });
  });

  it('every id in ESPIONAGE_TECH_MAX_SPIES exists in TECH_TREE', () => {
    for (const id of Object.keys(ESPIONAGE_TECH_MAX_SPIES)) {
      expect(techIds.has(id)).toBe(true);
    }
  });

  describe('production discount unit lists reference real unit types', () => {
    it.each([
      ['MELEE_RANGED_UNIT_TYPES', MELEE_RANGED_UNIT_TYPES],
    ])('every id in %s exists in UNIT_DEFINITIONS', (_name, ids) => {
      for (const id of ids) {
        expect(unitTypes.has(id)).toBe(true);
      }
    });
  });

  describe('UNIT_MODIFIERS source ids reference real techs/national projects', () => {
    it('every tech source id exists in TECH_TREE', () => {
      for (const modifier of UNIT_MODIFIERS) {
        if (modifier.source.kind !== 'tech') continue;
        expect(techIds.has(modifier.source.id)).toBe(true);
      }
    });

    it('every nationalProject source id exists as a national-project building', () => {
      const sourceIds = UNIT_MODIFIERS.flatMap(({ source }) => source.kind === 'nationalProject' ? [source.id] : []);
      expect(sourceIds.length).toBeGreaterThan(0);
      expect(sourceIds.filter(id => !BUILDINGS[id]?.nationalProject)).toEqual([]);
    });

    it('every unitTypes entry exists in UNIT_DEFINITIONS', () => {
      for (const modifier of UNIT_MODIFIERS) {
        for (const type of modifier.unitTypes ?? []) {
          expect(unitTypes.has(type)).toBe(true);
        }
      }
    });
  });
});
