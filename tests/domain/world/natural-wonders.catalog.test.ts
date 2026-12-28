import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { WONDER_DEFINITIONS, getWonderDefinition } from '@/domain/world/natural-wonders.catalog';
import { LEGENDARY_WONDER_DEFINITIONS } from '@/domain/production/legendary-wonders.catalog';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';

const ALL_WONDER_DEFINITIONS = LEGENDARY_WONDER_DEFINITIONS;

describe('Wonder Definitions', () => {
  it('has exactly 15 wonders', () => {
    expect(WONDER_DEFINITIONS).toHaveLength(15);
  });

  it('all wonders have unique IDs', () => {
    const ids = WONDER_DEFINITIONS.map(w => w.id);
    expect(new Set(ids).size).toBe(15);
  });

  it('all wonders have valid terrain types', () => {
    const validTerrains = ['grassland', 'plains', 'desert', 'tundra', 'snow', 'forest', 'hills', 'mountain', 'ocean', 'coast', 'jungle', 'swamp', 'volcanic'];
    for (const w of WONDER_DEFINITIONS) {
      expect(w.validTerrain.length).toBeGreaterThan(0);
      for (const t of w.validTerrain) {
        expect(validTerrains).toContain(t);
      }
    }
  });

  it('all wonders have non-zero yields or discovery bonus', () => {
    for (const w of WONDER_DEFINITIONS) {
      const totalYields = w.yields.food + w.yields.production + w.yields.gold + w.yields.science;
      const hasBonus = w.discoveryBonus.amount > 0;
      expect(totalYields > 0 || hasBonus).toBe(true);
    }
  });

  it('getWonderDefinition returns correct wonder by ID', () => {
    const wonder = getWonderDefinition('great_volcano');
    expect(wonder!.name).toBe('Great Volcano');
  });

  it('getWonderDefinition returns undefined for unknown ID', () => {
    expect(getWonderDefinition('nonexistent')).toBeUndefined();
  });
});

const RELOCATED_STUB_IDS = new Set([
  'global-logistics', 'nuclear-theory', 'mass-media',
  'digital-surveillance', 'cyber-warfare', 'amphibious-warfare',
]);

describe('era <= 9 wonders do not reference relocated tech stubs', () => {
  // storm-signal-spire (era 9) intentionally references future-era tech stubs — excluded from this guard.
  const activeWonders = ALL_WONDER_DEFINITIONS.filter(w => w.era <= 9 && w.id !== 'storm-signal-spire');
  for (const w of activeWonders) {
    it(`${w.id} uses no relocated tech IDs`, () => {
      for (const techId of w.requiredTechs) {
        expect(RELOCATED_STUB_IDS.has(techId), `${w.id} references relocated ${techId}`).toBe(false);
      }
    });
  }
});

describe('era 1-2 legendary wonder coverage (MR11)', () => {
  const era1and2 = ALL_WONDER_DEFINITIONS.filter(w => w.era === 1 || w.era === 2);

  it('has exactly 3 era 1-2 legendary wonders', () => {
    expect(era1and2).toHaveLength(3);
  });

  it('standing-stones civYieldBonus is absent — reward is host-city only, total stacked bonus <= 2', () => {
    const w = era1and2.find(w => w.id === 'standing-stones');
    expect(w?.reward.civYieldBonus).toBeUndefined();
    expect(w?.reward.cityYieldBonus).toEqual({ science: 1, food: 1 });
  });

  it('great-pyramid civYieldBonus matches definition and stays within ceiling', () => {
    const w = era1and2.find(w => w.id === 'great-pyramid');
    expect(w?.reward.civYieldBonus).toEqual({ production: 1 });
    expect(w?.reward.cityYieldBonus).toEqual({ production: 2 });
  });

  it('tidemother-colossus civYieldBonus matches definition and stays within ceiling', () => {
    const w = era1and2.find(w => w.id === 'tidemother-colossus');
    expect(w?.reward.civYieldBonus).toEqual({ gold: 1 });
    expect(w?.reward.cityYieldBonus).toEqual({ gold: 2 });
  });
});

describe('era 7 legendary wonder coverage', () => {
  const era7 = ALL_WONDER_DEFINITIONS.filter(w => w.era === 7);

  it('has exactly 3 era 7 legendary wonders', () => {
    expect(era7).toHaveLength(3);
  });

  it('crystal-palace civYieldBonus matches definition', () => {
    const w = era7.find(w => w.id === 'crystal-palace');
    expect(w?.reward.civYieldBonus).toEqual({ production: 5, science: 1 });
  });

  it('suez-canal civYieldBonus matches definition', () => {
    const w = era7.find(w => w.id === 'suez-canal');
    expect(w?.reward.civYieldBonus).toEqual({ gold: 6 });
  });

  it('continental-congress civYieldBonus matches definition', () => {
    const w = era7.find(w => w.id === 'continental-congress');
    expect(w?.reward.civYieldBonus).toEqual({ science: 4, gold: 2 });
  });
});

describe('era 8 legendary wonder coverage', () => {
  const era8 = ALL_WONDER_DEFINITIONS.filter(w => w.era === 8);

  it('has exactly 3 era 8 legendary wonders', () => {
    expect(era8).toHaveLength(3);
  });

  it('eiffel-tower civYieldBonus matches definition', () => {
    const w = era8.find(w => w.id === 'eiffel-tower');
    expect(w?.reward.civYieldBonus).toEqual({ gold: 5, production: 1 });
  });

  it('brooklyn-bridge civYieldBonus matches definition', () => {
    const w = era8.find(w => w.id === 'brooklyn-bridge');
    expect(w?.reward.civYieldBonus).toEqual({ production: 4, food: 2 });
  });

  it('trans-siberian-railway civYieldBonus matches definition', () => {
    const w = era8.find(w => w.id === 'trans-siberian-railway');
    expect(w?.reward.civYieldBonus).toEqual({ production: 6 });
  });
});

describe('era 9 legendary wonder coverage', () => {
  const era9 = ALL_WONDER_DEFINITIONS.filter(w => w.era === 9);

  it('has exactly 5 era 9 legendary wonders (4 new + storm-signal-spire)', () => {
    expect(era9).toHaveLength(5);
  });

  it('panama-canal civYieldBonus matches definition', () => {
    const w = era9.find(w => w.id === 'panama-canal');
    expect(w?.reward.civYieldBonus).toEqual({ gold: 6 });
  });

  it('empire-state-building civYieldBonus matches definition', () => {
    const w = era9.find(w => w.id === 'empire-state-building');
    expect(w?.reward.civYieldBonus).toEqual({ production: 4, gold: 3 });
  });

  it('hoover-dam civYieldBonus matches definition', () => {
    const w = era9.find(w => w.id === 'hoover-dam');
    expect(w?.reward.civYieldBonus).toEqual({ food: 4, production: 3 });
  });

  it('wright-flyer civYieldBonus matches definition', () => {
    const w = era9.find(w => w.id === 'wright-flyer');
    expect(w?.reward.civYieldBonus).toEqual({ science: 4, production: 2 });
  });
});

describe('wonder yield ceilings', () => {
  for (const w of ALL_WONDER_DEFINITIONS) {
    it(`${w.id} civYieldBonus single key <= 6`, () => {
      for (const [k, v] of Object.entries(w.reward.civYieldBonus ?? {}) as [string, number][]) {
        expect(v, `${w.id}.${k} = ${v} > 6`).toBeLessThanOrEqual(6);
      }
    });
    it(`${w.id} civYieldBonus has <= 2 keys`, () => {
      expect(Object.keys(w.reward.civYieldBonus ?? {}).length).toBeLessThanOrEqual(2);
    });
    it(`${w.id} cityYieldBonus single key <= 4`, () => {
      for (const [k, v] of Object.entries(w.reward.cityYieldBonus ?? {}) as [string, number][]) {
        expect(v, `${w.id}.${k} = ${v} > 4`).toBeLessThanOrEqual(4);
      }
    });
  }
});

// MR10: manhattan_project (national project) and internet (tech) were renamed to
// disambiguate from the legendary wonders of the same original name.
describe('MR10 — name collision regression lock', () => {
  it('BUILDINGS.manhattan_project display name differs from the legendary wonder name', () => {
    const legendary = LEGENDARY_WONDER_DEFINITIONS.find(w => w.id === 'manhattan-project')!;
    expect(fixtureValue(BUILDINGS.manhattan_project).name).not.toBe(legendary.name);
    expect(legendary.name).toBe('Manhattan Project');
    expect(fixtureValue(BUILDINGS.manhattan_project).name).toBe('Atomic Weapons Program');
  });

  it('the internet tech display name differs from the legendary wonder name', () => {
    const legendary = LEGENDARY_WONDER_DEFINITIONS.find(w => w.id === 'internet')!;
    const tech = TECH_TREE.find(t => t.id === 'internet')!;
    expect(tech.name).not.toBe(legendary.name);
    expect(legendary.name).toBe('Internet');
    expect(tech.name).toBe('Internet Protocols');
  });

  // MR10 guardrail: a legendary wonder and a national project shared the exact display
  // name "Manhattan Project" (players could not tell them apart in notifications, the
  // codex, or the build queue). Scoped to wonder names specifically — a tech sharing a
  // name with the building it unlocks (e.g. "Blast Furnace" tech -> blast_furnace
  // building) is a deliberate, harmless convention elsewhere in this codebase and must
  // stay allowed; only a wonder's name colliding with anything else is the real bug class.
  it('no legendary or natural wonder shares its display name with a building, tech, or trainable unit', () => {
    const wonderNames = new Map<string, string>([
      ...LEGENDARY_WONDER_DEFINITIONS.map(w => [w.name, w.id] as const),
      ...WONDER_DEFINITIONS.map(w => [w.name, w.id] as const),
    ]);
    const otherNamed: Array<{ source: string; id: string; name: string }> = [
      ...Object.values(BUILDINGS).map(b => ({ source: 'building', id: b.id, name: b.name })),
      ...TECH_TREE.map(t => ({ source: 'tech', id: t.id, name: t.name })),
      ...TRAINABLE_UNITS.map(u => ({ source: 'unit', id: u.type, name: u.name })),
    ];

    const collisions = otherNamed
      .filter(entry => wonderNames.has(entry.name))
      .map(entry => ({ ...entry, wonderId: wonderNames.get(entry.name) }));

    expect(collisions, `wonder name collisions found: ${JSON.stringify(collisions)}`).toEqual([]);
  });
});
