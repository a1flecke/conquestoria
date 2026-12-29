import { describe, expect, it } from 'vitest';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { GRAND_CONTEST_DEFINITIONS, GRAND_CONTEST_RULES } from '@/domain/cities/grand-contests.catalog';
import { GRAND_CONTEST_TROPHY_FAMILIES } from '@/application/view-models/grand-contest-trophy-art';
import { isGrandContestsEnabled } from '@/domain/cities/grand-contests-setting.queries';
import { LEGENDARY_LANDMARK_FAMILIES } from '@/application/view-models/wonders/legendary-wonder-landmark-types';
import type { GameSettings } from '@/core/types';

const definitions = Object.values(GRAND_CONTEST_DEFINITIONS);

describe('Grand Contest roster (#1693)', () => {
  it('every entry tech exists in TECH_TREE with era >= GRAND_CONTEST_RULES.minEra', () => {
    for (const def of definitions) {
      const tech = TECH_TREE.find(t => t.id === def.entryTechId);
      expect(tech!.era, def.id).toBeGreaterThanOrEqual(GRAND_CONTEST_RULES.minEra);
    }
  });

  it('entry techs are unique and rosterOrder is 1..9 without gaps', () => {
    expect(new Set(definitions.map(d => d.entryTechId)).size).toBe(definitions.length);
    expect(definitions.map(d => d.rosterOrder).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('no effect kind is gold or science and every amount is within its stack cap', () => {
    for (const def of definitions) {
      const kinds = [def.medalEffectKind, def.championEffect.kind] as string[];
      expect(kinds.filter(k => k === 'gold' || k === 'science'), def.id).toEqual([]);
      for (const amount of def.medalAmounts) {
        expect(amount).toBeLessThanOrEqual(GRAND_CONTEST_RULES.stackCaps[def.medalEffectKind]);
      }
      expect(def.championEffect.amount).toBeLessThanOrEqual(GRAND_CONTEST_RULES.stackCaps[def.championEffect.kind]);
    }
  });

  it('medal amounts strictly increase bronze < silver < gold', () => {
    for (const def of definitions) {
      const [b, s, g] = def.medalAmounts;
      expect(b, def.id).toBeGreaterThan(0);
      expect(s, def.id).toBeGreaterThan(b);
      expect(g, def.id).toBeGreaterThan(s);
    }
  });

  it("no contest name matches /world'?s? fair/i", () => {
    for (const def of definitions) expect(def.name).not.toMatch(/world'?s? fair/i);
  });

  it('every landmark family is a legendary landmark family', () => {
    for (const def of definitions) expect(LEGENDARY_LANDMARK_FAMILIES).toContain(GRAND_CONTEST_TROPHY_FAMILIES[def.id]);
  });

  it("isGrandContestsEnabled is on when absent (every save joins in), off only for 'off'", () => {
    expect(isGrandContestsEnabled(undefined)).toBe(true);
    expect(isGrandContestsEnabled({} as GameSettings)).toBe(true);
    expect(isGrandContestsEnabled({ grandContests: 'off' } as GameSettings)).toBe(false);
    expect(isGrandContestsEnabled({ grandContests: 'on' } as GameSettings)).toBe(true);
  });
});
