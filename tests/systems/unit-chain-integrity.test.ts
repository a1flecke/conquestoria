import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { TRAINABLE_UNITS } from '@/systems/city-system';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { createUnit } from '@/systems/unit-lifecycle';
import { resolveCombat } from '@/systems/combat-system';
import { TECH_TREE } from '@/systems/tech-definitions';
import { isSpyUnitType } from '@/systems/espionage-system';
import { UNIT_CLASS_BY_TYPE } from '@/systems/unit-modifier-definitions';
import type { GameMap, HexTile, UnitType } from '@/core/types';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

const makeOceanTile = (q: number, r: number): HexTile => ({
  coord: { q, r }, terrain: 'ocean', elevation: 'flat' as any,
  resource: null, improvement: 'none', improvementTurnsLeft: 0,
  owner: null, hasRiver: false, wonder: null,
});

const makeNavalMap = (): GameMap => ({
  width: 10, height: 10, wrapsHorizontally: false, rivers: [],
  tiles: { '1,0': makeOceanTile(1, 0) },
});

// Small linear seed steps (e.g. i * 1000) don't wrap this LCG's modulus for the first
// draw at low i, correlating consecutive trials. Spread seeds across the full range instead.
function spreadSeed(i: number): number {
  return ((i + 1) * 2654435761) % 2147483647;
}

// Runs N one-shot combat trials and returns the attacker win rate (attacker deals more
// damage than it receives back — same "who would win" heuristic as other balance tests).
function attackerWinRate(attackerType: UnitType, defenderType: UnitType, trials = 200): number {
  let wins = 0;
  for (let i = 0; i < trials; i++) {
    const attacker = createUnit(attackerType, 'player', { q: 0, r: 0 }, mkC());
    const defender = createUnit(defenderType, 'ai-1', { q: 1, r: 0 }, mkC());
    const result = resolveCombat(attacker, defender, makeNavalMap(), spreadSeed(i));
    if (result.defenderDamage > result.attackerDamage) wins++;
  }
  return wins / trials;
}

const TECH_ERA_BY_ID = new Map(TECH_TREE.map(tech => [tech.id, tech.era]));

// Recon/detection units carry a self-defense strength stat rather than a real combat
// role (see TERMINAL_COMBAT_UNITS reasoning for scout/scout_hound/etc.), so the "target
// strength >= source strength" rule would false-fail their replacement chains.
// MR9's strength re-curve (musketeer 34 < rifleman 46) emptied the exemption this list
// held for MR8. Keep the list — and this regression — so a future strength change that
// reintroduces an inversion must add an explicit, reviewed exemption rather than silently
// failing this suite.
const TEMPORARY_STRENGTH_EXEMPTIONS = new Set<string>([]);

function isRealCombatUnit(type: UnitType): boolean {
  const def = UNIT_DEFINITIONS[type];
  return def.strength >= 10 && !isSpyUnitType(type) && !UNIT_CLASS_BY_TYPE[type].includes('recon');
}

function isCivilian(type: UnitType): boolean {
  return UNIT_DEFINITIONS[type].strength <= 0;
}

describe('unit upgrade-chain integrity', () => {
  for (const entry of TRAINABLE_UNITS) {
    if (!entry.obsoletedByTech || !entry.upgradesTo) continue;

    describe(`${entry.type} -> ${entry.upgradesTo}`, () => {
      it('upgrade target exists', () => {
        expect(UNIT_DEFINITIONS[entry.upgradesTo!]).toBeDefined();
      });

      it('upgrade target is available no later than the obsoleting tech (no upgrade gap)', () => {
        const targetEntry = TRAINABLE_UNITS.find(u => u.type === entry.upgradesTo);
        if (!targetEntry?.techRequired) return; // ungated target — always available, no gap possible
        const obsoletingEra = TECH_ERA_BY_ID.get(entry.obsoletedByTech!);
        const targetEra = TECH_ERA_BY_ID.get(targetEntry.techRequired);
        expect(targetEra).toBeDefined();
        expect(obsoletingEra).toBeDefined();
        expect(targetEra!).toBeLessThanOrEqual(obsoletingEra!);
      });

      it('upgrade target strength >= source strength (scoped to real combat units)', () => {
        const key = `${entry.type}->${entry.upgradesTo}`;
        if (TEMPORARY_STRENGTH_EXEMPTIONS.has(key)) return;
        if (!isRealCombatUnit(entry.type) || !isRealCombatUnit(entry.upgradesTo!)) return;
        const sourceStrength = UNIT_DEFINITIONS[entry.type].strength;
        const targetStrength = UNIT_DEFINITIONS[entry.upgradesTo!].strength;
        expect(targetStrength).toBeGreaterThanOrEqual(sourceStrength);
      });

      it('combat units upgrade to combat units, civilians to civilians', () => {
        expect(isCivilian(entry.upgradesTo!)).toBe(isCivilian(entry.type));
      });
    });
  }

  it('documented exemption list matches an actual pair in the roster', () => {
    for (const key of TEMPORARY_STRENGTH_EXEMPTIONS) {
      const [from, to] = key.split('->') as [UnitType, UnitType];
      const entry = TRAINABLE_UNITS.find(u => u.type === from && u.upgradesTo === to);
      expect(entry, key).toBeDefined();
    }
  });
});

describe('early-modern mounted upgrade chain', () => {
  it('redirects Knight through Cuirassier before Tank', () => {
    const knight = TRAINABLE_UNITS.find(unit => unit.type === 'knight');
    const cuirassier = TRAINABLE_UNITS.find(unit => unit.type === ('cuirassier' as UnitType));

    expect(knight).toMatchObject({ obsoletedByTech: 'rifle-tactics', upgradesTo: 'cuirassier' });
    expect(cuirassier).toMatchObject({ obsoletedByTech: 'tank-warfare', upgradesTo: 'tank' });
  });

  it('routes Cavalry through the Motorized Transport Armored Car step', () => {
    const cavalry = TRAINABLE_UNITS.find(unit => unit.type === 'cavalry');
    const armoredCar = TRAINABLE_UNITS.find(unit => unit.type === ('armored_car' as UnitType));

    expect(cavalry).toMatchObject({
      obsoletedByTech: 'motorized-transport',
      upgradesTo: 'armored_car',
    });
    expect(armoredCar).toMatchObject({
      cost: 168,
      techRequired: 'motorized-transport',
      obsoletedByTech: 'helicopter-warfare',
      upgradesTo: 'attack_helicopter',
    });
    expect(UNIT_DEFINITIONS['armored_car' as UnitType]).toMatchObject({
      strength: 48,
      movementPoints: 4,
      visionRange: 3,
    });
  });
});

describe('spy plateau fix — era 7 Intelligence Officer', () => {
  it('redirects Operative through Intelligence Officer before Hacker', () => {
    const operative = TRAINABLE_UNITS.find(unit => unit.type === 'spy_operative');
    const intelOfficer = TRAINABLE_UNITS.find(unit => unit.type === ('spy_intelligence_officer' as UnitType));

    expect(operative).toMatchObject({ obsoletedByTech: 'covert-operations', upgradesTo: 'spy_intelligence_officer' });
    expect(intelOfficer).toMatchObject({
      cost: 140,
      techRequired: 'covert-operations',
    });
    expect(UNIT_DEFINITIONS['spy_intelligence_officer' as UnitType]).toMatchObject({
      strength: 7,
      movementPoints: 3,
      visionRange: 3,
    });
  });
});

describe('spy plateau fix — era 9 Station Chief', () => {
  it('redirects Intelligence Officer through Station Chief before Hacker', () => {
    const intelOfficer = TRAINABLE_UNITS.find(unit => unit.type === ('spy_intelligence_officer' as UnitType));
    const stationChief = TRAINABLE_UNITS.find(unit => unit.type === ('spy_station_chief' as UnitType));
    const hacker = TRAINABLE_UNITS.find(unit => unit.type === 'spy_hacker');

    expect(intelOfficer).toMatchObject({ obsoletedByTech: 'counterintelligence', upgradesTo: 'spy_station_chief' });
    expect(stationChief).toMatchObject({
      cost: 185,
      techRequired: 'counterintelligence',
      obsoletedByTech: 'cyber-warfare',
      upgradesTo: 'spy_hacker',
    });
    expect(hacker?.techRequired).toBe('cyber-warfare');
    expect(UNIT_DEFINITIONS['spy_station_chief' as UnitType]).toMatchObject({
      strength: 8,
      movementPoints: 3,
      visionRange: 4,
    });
  });
});

describe('Beast Handler Company balance envelope', () => {
  it('improves on its hound predecessors without overtaking the Horseman combat role', () => {
    expect(attackerWinRate('beast_handler', 'scout_hound')).toBeGreaterThan(0.9);
    expect(attackerWinRate('beast_handler', 'war_hound')).toBeGreaterThan(0.8);
    expect(attackerWinRate('horseman', 'beast_handler')).toBeGreaterThan(0.5);
  });

  it('can defend itself against an Archer but remains a detection specialist in the role catalog', () => {
    expect(attackerWinRate('beast_handler', 'archer')).toBeGreaterThan(0.5);
  });
});

describe('War Elephant Corps balance envelope', () => {
  it('keeps the Beast Handler successor above its detection predecessor', () => {
    expect(UNIT_DEFINITIONS['war_elephant' as UnitType].strength).toBe(43);
    expect(UNIT_DEFINITIONS['war_elephant' as UnitType].strength)
      .toBeGreaterThan(UNIT_DEFINITIONS.beast_handler.strength);
  });
});

describe('naval roster — regression locks', () => {
  it('keeps submarine warfare independent while advancing Pre-Dreadnought into Battleship', () => {
    const preDreadnought = TRAINABLE_UNITS.find(unit => unit.type === 'pre_dreadnought');
    const submarine = TRAINABLE_UNITS.find(unit => unit.type === 'submarine');
    const battleship = TRAINABLE_UNITS.find(unit => unit.type === ('battleship' as UnitType));

    expect(preDreadnought).toMatchObject({
      obsoletedByTech: 'dreadnought-construction',
      upgradesTo: 'battleship',
    });
    expect(submarine?.techRequired).toBe('submarine-warfare');
    expect(battleship).toMatchObject({
      cost: 240,
      techRequired: 'dreadnought-construction',
      coastalRequired: true,
    });
    expect(UNIT_DEFINITIONS['battleship' as UnitType]).toMatchObject({
      strength: 66,
      movementPoints: 4,
      visionRange: 3,
      domain: 'naval',
      attackProfile: { kind: 'ranged', range: 3, targets: ['unit', 'city'] },
    });
  });

  it('missile_submarine strength exceeds submarine strength', () => {
    expect(UNIT_DEFINITIONS.missile_submarine.strength).toBeGreaterThan(UNIT_DEFINITIONS.submarine.strength);
  });

  it('walks the full naval fighting-line upgrade chain through Battleship', () => {
    const chain: UnitType[] = ['trireme', 'frigate', 'ironclad', 'pre_dreadnought'];
    const expectedNext: UnitType[] = ['frigate', 'ironclad', 'pre_dreadnought', 'battleship'];
    chain.forEach((type, i) => {
      const entry = TRAINABLE_UNITS.find(u => u.type === type);
      expect(entry?.upgradesTo, type).toBe(expectedNext[i]);
    });
  });

  it('galley upgrades into the fighting line (trireme), not the civilian carrack line', () => {
    const galley = TRAINABLE_UNITS.find(u => u.type === 'galley');
    expect(galley?.upgradesTo).toBe('trireme');
    expect(galley?.obsoletedByTech).toBe('triremes');
  });

  it('steamship has an upgrade target (troop_transport) — no dead-end civilian line', () => {
    const steamship = TRAINABLE_UNITS.find(u => u.type === 'steamship');
    expect(steamship?.upgradesTo).toBe('troop_transport');
  });
});

describe('MR9 — land/air strength re-curve regression locks', () => {
  it('advances Tank into a gated Main Battle Tank without breaking its combined-arms identity', () => {
    const tank = TRAINABLE_UNITS.find(unit => unit.type === 'tank');
    const mainBattleTank = TRAINABLE_UNITS.find(unit => unit.type === ('main_battle_tank' as UnitType));

    expect(tank).toMatchObject({
      obsoletedByTech: 'precision-engineering',
      upgradesTo: 'main_battle_tank',
    });
    expect(mainBattleTank).toMatchObject({
      techRequired: 'precision-engineering',
      requiredTechs: ['armored-tactics'],
      cost: 270,
    });
    expect(mainBattleTank?.trainedFromBuilding).toBeUndefined();
    expect(UNIT_DEFINITIONS['main_battle_tank' as UnitType]).toMatchObject({
      strength: 72,
      movementPoints: 4,
      visionRange: 2,
      domain: 'land',
      attackProfile: { kind: 'ranged', range: 1, targets: ['unit', 'city'] },
    });
  });

  it('musketeer < rifleman < machine_gunner < infantry < tank (strictly ascending)', () => {
    const line: UnitType[] = ['musketeer', 'rifleman', 'machine_gunner', 'infantry', 'tank'];
    for (let i = 1; i < line.length; i++) {
      expect(UNIT_DEFINITIONS[fixtureValue(line[i])].strength, `${line[i]} vs ${line[i - 1]}`)
        .toBeGreaterThan(UNIT_DEFINITIONS[fixtureValue(line[i - 1])].strength);
    }
  });

  it('walks the full land line warrior -> spearman -> pikeman -> rifleman -> machine_gunner -> infantry', () => {
    const chain: UnitType[] = ['warrior', 'spearman', 'pikeman', 'rifleman', 'machine_gunner'];
    const expectedNext: UnitType[] = ['spearman', 'pikeman', 'rifleman', 'machine_gunner', 'infantry'];
    chain.forEach((type, i) => {
      const entry = TRAINABLE_UNITS.find(u => u.type === type);
      expect(entry?.upgradesTo, type).toBe(expectedNext[i]);
    });
  });

  it('cannon upgrades into artillery (not machine_gunner)', () => {
    const cannon = TRAINABLE_UNITS.find(u => u.type === 'cannon');
    expect(cannon?.upgradesTo).toBe('artillery');
  });

  it('archer upgrades into crossbowman', () => {
    const archer = TRAINABLE_UNITS.find(u => u.type === 'archer');
    expect(archer?.upgradesTo).toBe('crossbowman');
  });

  it('bomber upgrades into stealth_bomber', () => {
    const bomber = TRAINABLE_UNITS.find(u => u.type === 'bomber');
    expect(bomber?.upgradesTo).toBe('stealth_bomber');
    expect(bomber?.obsoletedByTech).toBe('stealth-technology');
  });

  it('jet_fighter is terminal (no obsoletedByTech/upgradesTo) — stealth-technology alone does not zero out trainable air units', () => {
    const jetFighter = TRAINABLE_UNITS.find(u => u.type === 'jet_fighter');
    expect(jetFighter?.obsoletedByTech).toBeUndefined();
    expect(jetFighter?.upgradesTo).toBeUndefined();
  });

  it('artillery upgrades into Rocket Artillery and the line infantry chain reaches Exosuit Infantry through Mechanized Infantry', () => {
    const artillery = TRAINABLE_UNITS.find(u => u.type === 'artillery');
    const infantry = TRAINABLE_UNITS.find(u => u.type === 'infantry');
    const mechanized = TRAINABLE_UNITS.find(u => u.type === ('mechanized_infantry' as UnitType));
    expect(artillery?.obsoletedByTech).toBe('rocketry');
    expect(artillery?.upgradesTo).toBe('rocket_artillery');
    expect(infantry?.upgradesTo).toBe('mechanized_infantry');
    expect(mechanized?.upgradesTo).toBe('exosuit_infantry');
    expect(UNIT_DEFINITIONS.exosuit_infantry.strength).toBe(70);
  });

  it('walks Era 13 successor tails without crossing unit domains', () => {
    const expected: Array<[UnitType, UnitType, string]> = [
      ['infantry', 'mechanized_infantry', 'neural-prosthetics'],
      ['mechanized_infantry', 'exosuit_infantry', 'neural-prosthetics'],
      ['destroyer', 'autonomous_frigate', 'ocean-robotics'],
      ['attack_helicopter', 'combat_drone', 'autonomous-weapons-systems'],
    ];
    for (const [source, target, tech] of expected) {
      const entry = TRAINABLE_UNITS.find(unit => unit.type === source);
      expect(entry?.upgradesTo, source).toBe(target);
      expect(entry?.obsoletedByTech, source).toBe(tech);
    }
  });
});

describe('naval era-balance — frigate sits between trireme and ironclad', () => {
  it('frigate beats trireme most of the time (38 vs 25 strength, ±20% combat variance)', () => {
    expect(attackerWinRate('frigate', 'trireme')).toBeGreaterThanOrEqual(0.8);
  });

  // Frigate (38) vs ironclad (42) is a modest, not overwhelming, strength gap — the ±20%
  // combat-variance model means the next-era unit favors winning more often than not,
  // not a guaranteed stomp. Assert the directional edge rather than an unrealistic ~100%.
  it('ironclad beats frigate more often than not', () => {
    expect(attackerWinRate('ironclad', 'frigate')).toBeGreaterThan(0.5);
  });
});
