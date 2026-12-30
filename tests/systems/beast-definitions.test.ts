import { describe, it, expect } from 'vitest';
import {
  BEAST_DEFINITIONS,
  computeBeastCombatStrength,
  getBeastDefinitionByUnitType,
} from '@/domain/roster/beast-definitions.catalog';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';

describe('beast definitions', () => {
  it('every beast has a real unit definition with positive strength', () => {
    for (const def of Object.values(BEAST_DEFINITIONS)) {
      const unitDef = UNIT_DEFINITIONS[def.unitType];
      expect(unitDef.strength).toBeGreaterThan(0);
    }
  });

  it('every beast has habitat terrains, a leash radius, and player-facing flavor', () => {
    for (const def of Object.values(BEAST_DEFINITIONS)) {
      expect(def.habitatTerrains.length).toBeGreaterThan(0);
      expect(def.leashRadius).toBeGreaterThanOrEqual(2);
      expect(def.packSize).toBeGreaterThanOrEqual(1);
      expect(def.dangerHint.length).toBeGreaterThan(10);
      expect(def.awakeningFlavor.length).toBeGreaterThan(10);
      expect(def.sightingFlavor.length).toBeGreaterThan(10);
    }
  });

  it('resolves a beast definition from its unit type', () => {
    expect(getBeastDefinitionByUnitType('beast_boar')?.id).toBe('giant_boar');
    expect(getBeastDefinitionByUnitType('warrior')).toBeUndefined();
  });

  it('scales Tier 2–4 beasts by local era without rubber-banding Tier 1, and makes every lair-growth step count (#2333 F7)', () => {
    // Tier 1 stays an early-era wilderness beast across all 13 eras.
    expect(computeBeastCombatStrength('giant_boar', 1, 0)).toBe(18);
    expect(computeBeastCombatStrength('giant_boar', 13, 0)).toBe(18);
    expect(computeBeastCombatStrength('dire_wolf', 1, 0)).toBe(12);
    expect(computeBeastCombatStrength('dire_wolf', 13, 0)).toBe(12);

    // Tier 2–4 grow monotonically with local era and every lair growth step 0..5 strictly increases strength.
    for (const beastId of ['emerald_basilisk', 'dune_wurm', 'storm_roc', 'swamp_hydra', 'sea_serpent', 'ancient_dragon'] as const) {
      let prevEraStrength = 0;
      for (let era = BEAST_DEFINITIONS[beastId].awakenEra; era <= 13; era++) {
        const current = computeBeastCombatStrength(beastId, era, 0);
        expect(current, `${beastId} era ${era} >= previous`).toBeGreaterThanOrEqual(prevEraStrength);
        prevEraStrength = current;
      }
      expect(computeBeastCombatStrength(beastId, 13, 0)).toBeGreaterThan(
        computeBeastCombatStrength(beastId, BEAST_DEFINITIONS[beastId].awakenEra, 0),
      );
      for (let growth = 1; growth <= 5; growth++) {
        const prev = computeBeastCombatStrength(beastId, 6, growth - 1);
        const next = computeBeastCombatStrength(beastId, 6, growth);
        expect(next, `${beastId} growth ${growth} > ${growth - 1}`).toBeGreaterThan(prev);
      }
    }
  });
});

