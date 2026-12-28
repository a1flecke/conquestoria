import { describe, expect, it } from 'vitest';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { PIRATE_HULL_TYPES } from '@/domain/roster/pirate-hulls.catalog';
import { validateProductionPrerequisiteDefinitions } from '@/domain/production/prerequisites.queries';

describe('tech.unlocks copy matches gameplay gating', () => {
  it('Rifle Tactics describes both of its player-visible mounted unlocks', () => {
    expect(TECH_TREE.find(tech => tech.id === 'rifle-tactics')?.unlocks)
      .toContain('Musketeer-class units replaced by riflemen; Cavalry pursues weakened enemies; Cuirassier charges open ground');
  });

  it('every "Unlock <Name> building" claim corresponds to a building gated by that tech', () => {
    const failures: string[] = [];
    for (const tech of TECH_TREE) {
      for (const u of tech.unlocks) {
        const m = u.match(/^Unlock (.+?) building$/);
        if (!m) continue;
        const name = m[1];
        const building = Object.values(BUILDINGS).find(b => b.name === name);
        if (!building) {
          failures.push(`${tech.id}: claims "${u}" but no building named "${name}" exists`);
          continue;
        }
        if (building.techRequired !== tech.id) {
          failures.push(`${tech.id}: claims "${u}" but ${building.id}.techRequired is ${building.techRequired}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('every "Unlock <Name> unit" claim corresponds to a trainable unit gated by that tech', () => {
    const failures: string[] = [];
    for (const tech of TECH_TREE) {
      for (const u of tech.unlocks) {
        const m = u.match(/^Unlock (.+?) unit$/);
        if (!m) continue;
        const name = m[1];
        const unit = TRAINABLE_UNITS.find(t => t.name === name);
        if (!unit) {
          failures.push(`${tech.id}: claims "${u}" but no trainable unit named "${name}" exists`);
          continue;
        }
        if (unit.techRequired !== tech.id) {
          failures.push(`${tech.id}: claims "${u}" but ${unit.type}.techRequired is ${unit.techRequired}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('tech.unlocks must contain only effect text', () => {
  it('no tech.unlocks string exactly matches a real building or unit name', () => {
    const buildingNames = new Set(Object.values(BUILDINGS).map(b => b.name));
    const unitNames = new Set(TRAINABLE_UNITS.map(u => u.name));
    const failures: string[] = [];
    for (const tech of TECH_TREE) {
      for (const u of tech.unlocks) {
        if (buildingNames.has(u)) {
          failures.push(`${tech.id}.unlocks: '${u}' is a building name — move to unlocksBuildings or use effect text`);
        }
        if (unitNames.has(u)) {
          failures.push(`${tech.id}.unlocks: '${u}' is a unit name — move to unlocksUnits or use effect text`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('tech structured unlock arrays', () => {
  it('lists Beast Handler Company in Horseback Riding structured unit unlocks', () => {
    const horsebackRiding = TECH_TREE.find(tech => tech.id === 'horseback-riding');
    expect(horsebackRiding?.unlocksUnits).toContain('beast_handler');
  });

  it('#919 MR2: magistracy unlocks courthouse and its unlocks text names no bare entity', () => {
    const magistracy = TECH_TREE.find(tech => tech.id === 'magistracy');
    expect(magistracy?.unlocksBuildings).toContain('courthouse');
    expect(magistracy?.era).toBe(2);
    expect(magistracy?.prerequisites).toEqual(['code-of-laws']);
    const buildingNames = new Set(Object.values(BUILDINGS).map(b => b.name));
    const unitNames = new Set(TRAINABLE_UNITS.map(u => u.name));
    for (const u of magistracy?.unlocks ?? []) {
      expect(buildingNames.has(u)).toBe(false);
      expect(unitNames.has(u)).toBe(false);
    }
  });

  it('#926: Civil Service structurally unlocks Military Administration', () => {
    const civilService = TECH_TREE.find(tech => tech.id === 'civil-service');
    expect(civilService?.unlocksBuildings).toContain('military-administration');
    expect(BUILDINGS['military-administration']?.techRequired).toBe('civil-service');
  });

  it('has only known, non-duplicated production prerequisites across the full catalog', () => {
    const knownTechIds = new Set(TECH_TREE.map(tech => tech.id));
    const reachableTechIds = new Set(TECH_TREE
      .filter(tech => tech.prerequisites.length === 0)
      .map(tech => tech.id));
    let changed = true;
    while (changed) {
      changed = false;
      for (const tech of TECH_TREE) {
        if (reachableTechIds.has(tech.id) || !tech.prerequisites.every(id => reachableTechIds.has(id))) continue;
        reachableTechIds.add(tech.id);
        changed = true;
      }
    }
    expect(validateProductionPrerequisiteDefinitions([
      ...TRAINABLE_UNITS.map(unit => ({ ...unit, id: unit.type })),
      ...Object.values(BUILDINGS),
    ], knownTechIds, reachableTechIds)).toEqual([]);
  });

  it('never exposes pirate hulls through technology unlocks', () => {
    const unlockedUnits = new Set(TECH_TREE.flatMap(tech => tech.unlocksUnits ?? []));
    for (const hull of PIRATE_HULL_TYPES) expect(unlockedUnits.has(hull), hull).toBe(false);
  });

  it('every unlocksUnits entry is a trainable unit gated by that tech', () => {
    const failures: string[] = [];
    for (const tech of TECH_TREE) {
      for (const unitType of tech.unlocksUnits ?? []) {
        const unit = TRAINABLE_UNITS.find(u => u.type === unitType);
        if (!unit) {
          failures.push(`${tech.id}.unlocksUnits: '${unitType}' is not a known trainable unit`);
          continue;
        }
        if (unit.techRequired !== tech.id) {
          failures.push(
            `${tech.id}.unlocksUnits: '${unitType}' has techRequired '${unit.techRequired}', not '${tech.id}'`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('every unlocksBuildings entry is a building gated by that tech', () => {
    const failures: string[] = [];
    for (const tech of TECH_TREE) {
      for (const buildingId of tech.unlocksBuildings ?? []) {
        const building = BUILDINGS[buildingId];
        if (!building) {
          failures.push(`${tech.id}.unlocksBuildings: '${buildingId}' is not a known building`);
          continue;
        }
        if (building.techRequired !== tech.id) {
          failures.push(
            `${tech.id}.unlocksBuildings: '${buildingId}' has techRequired '${building.techRequired}', not '${tech.id}'`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('has no structured building unlocks without definitions', () => {
    const missing = TECH_TREE.flatMap(tech =>
      (tech.unlocksBuildings ?? [])
        .filter(buildingId => !BUILDINGS[buildingId])
        .map(buildingId => `${tech.id}:${buildingId}`));

    expect(missing).toEqual([]);
  });

  it('every tech-gated trainable unit appears in its tech unlocksUnits', () => {
    const techMap = new Map(TECH_TREE.map(t => [t.id, t]));
    const failures: string[] = [];
    for (const unit of TRAINABLE_UNITS) {
      if (!unit.techRequired) continue;
      if (unit.civTypeRequired) continue; // civ-specific replacements handled by civ-definition tests
      const tech = techMap.get(unit.techRequired);
      if (!tech) {
        failures.push(`unit '${unit.type}' references unknown tech '${unit.techRequired}'`);
        continue;
      }
      if (!(tech.unlocksUnits ?? []).includes(unit.type)) {
        failures.push(
          `unit '${unit.type}' is gated by '${unit.techRequired}' but missing from that tech's unlocksUnits`,
        );
      }
    }
    expect(failures).toEqual([]);
  });

  it('every tech-gated building appears in its tech unlocksBuildings', () => {
    const techMap = new Map(TECH_TREE.map(t => [t.id, t]));
    const failures: string[] = [];
    for (const [buildingId, building] of Object.entries(BUILDINGS)) {
      if (!building.techRequired) continue;
      const tech = techMap.get(building.techRequired);
      if (!tech) {
        failures.push(`building '${buildingId}' references unknown tech '${building.techRequired}'`);
        continue;
      }
      if (!(tech.unlocksBuildings ?? []).includes(buildingId)) {
        failures.push(
          `building '${buildingId}' is gated by '${building.techRequired}' but missing from that tech's unlocksBuildings`,
        );
      }
    }
    expect(failures).toEqual([]);
  });
});
