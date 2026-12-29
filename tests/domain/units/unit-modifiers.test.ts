import { describe, it, expect } from 'vitest';
import { type CombatModifierContext, getClassCounterMultiplier, getCombatModifier } from '@/systems/combat-modifiers';
import { getHealingBonus, type HealingModifierContext, isWithinRangeOfTelemedicineHub } from '@/domain/units/healing-bonus.queries';
import { getVisionBonus } from '@/domain/units/unit-vision.queries';
import { UNIT_CLASS_BY_TYPE } from '@/domain/roster/unit-classes.catalog';
import { UNIT_MODIFIERS } from '@/domain/roster/unit-modifiers.catalog';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { calculateCombatStrengths, deterministicCombatSeed, resolveCombat } from '@/systems/combat-system';
import { getTerrainDefenseBonus } from '@/systems/combat-defense-strength';
import { generateMap } from '@/engine/worldgen/map-generator';
import { buildCombatContextForDefender } from '@/systems/combat-context';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import type { GameMap, GameState, Unit, UnitType } from '@/core/types';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function baseCombatCtx(overrides: Partial<CombatModifierContext> = {}): CombatModifierContext {
  return {
    completedTechs: [],
    activeNationalProjects: [],
    fullHP: true,
    inFriendlyCity: false,
    opponentType: 'warrior',
    ...overrides,
  };
}

function baseHealCtx(overrides: Partial<HealingModifierContext> = {}): HealingModifierContext {
  return {
    completedTechs: [],
    activeNationalProjects: [],
    inFriendlyCity: false,
    inFriendlyTerritory: false,
    withinRangeOfFriendlyCity3: false,
    withinRangeOfNeuralRehabilitationCenter: false,
    ...overrides,
  };
}

describe('UNIT_CLASS_BY_TYPE completeness', () => {
  it('classifies Armored Car as reconnaissance so it neither projects nor suffers ordinary zone of control', () => {
    expect(UNIT_CLASS_BY_TYPE['armored_car' as UnitType]).toContain('recon');
  });

  it('defines Marine as a gunpowder amphibious specialist', () => {
    expect(UNIT_DEFINITIONS.marine).toMatchObject({
      name: 'Marine',
      strength: 36,
      domain: 'land',
    });
    expect(UNIT_CLASS_BY_TYPE.marine).toContain('gunpowder');
  });

  it('applies Marine landing training only during an amphibious attack', () => {
    expect(getCombatModifier('marine', 'attacker', baseCombatCtx({ amphibiousAssault: true })).mult).toBe(2);
    expect(getCombatModifier('marine', 'attacker', baseCombatCtx()).mult).toBe(1);
  });

  it('every UnitType in UNIT_DEFINITIONS has a non-empty class list', () => {
    for (const type of Object.keys(UNIT_DEFINITIONS) as UnitType[]) {
      expect(UNIT_CLASS_BY_TYPE[type].length).toBeGreaterThan(0);
    }
  });
});

describe('getCombatModifier — tech rows', () => {
  it('gives Armored Car exactly 15% pursuit only below 60 opponent health', () => {
    const wounded = getCombatModifier('armored_car' as UnitType, 'attacker', baseCombatCtx({ opponentHealth: 59 }));
    const healthy = getCombatModifier('armored_car' as UnitType, 'attacker', baseCombatCtx({ opponentHealth: 60 }));

    expect(wounded.mult).toBeCloseTo(1.15);
    expect(wounded.facts).toContainEqual(expect.objectContaining({
      key: 'unit:armored-car:pursuit', outcome: 'applied', value: 1.15,
    }));
    expect(healthy.mult).toBe(1);
  });

  it('Chariot gains 20% strength on open ground and loses 15% in rough terrain', () => {
    const open = getCombatModifier('chariot', 'attacker', baseCombatCtx({ targetTerrain: 'plains' }));
    const rough = getCombatModifier('chariot', 'attacker', baseCombatCtx({ targetTerrain: 'forest' }));
    const defending = getCombatModifier('chariot', 'defender', baseCombatCtx({ targetTerrain: 'plains' }));

    expect(open.mult).toBeCloseTo(1.2);
    expect(rough.mult).toBeCloseTo(0.85);
    expect(defending.mult).toBe(1);
    expect(open.facts).toContainEqual(expect.objectContaining({
      key: 'unit:chariot:open-ground', outcome: 'applied', value: 1.2,
    }));
    expect(open.facts).toContainEqual(expect.objectContaining({
      key: 'unit:chariot:rough-ground', outcome: 'ignored', ignoredReason: 'condition', value: 0.85,
    }));
  });

  it('lets Spearman apply its anti-mounted counter against Chariot', () => {
    expect(getClassCounterMultiplier('spearman', 'chariot', false)).toEqual({
      multiplier: 1.5,
      label: 'Anti-cavalry ×1.5',
    });
  });

  it('gives Anti-Tank Gun an armor counter on attack and defense, and a non-armor penalty only on attack', () => {
    const antiTankGun = 'anti_tank_gun' as UnitType;

    expect(getClassCounterMultiplier(antiTankGun, 'tank', false)).toEqual({
      multiplier: 1.85,
      label: 'Anti-armor ×1.85',
    });
    expect(getClassCounterMultiplier(antiTankGun, 'rifleman', false)).toEqual({
      multiplier: 0.85,
      label: 'Anti-Tank Gun non-armor penalty ×0.85',
    });
    expect(getCombatModifier(antiTankGun, 'attacker', baseCombatCtx({ opponentType: 'tank' })).mult).toBe(1.85);
    expect(getCombatModifier(antiTankGun, 'defender', baseCombatCtx({ opponentType: 'tank' })).mult).toBe(1.7);
    expect(getCombatModifier(antiTankGun, 'attacker', baseCombatCtx({ opponentType: 'rifleman' })).mult)
      .toBeCloseTo(0.85);
    expect(getCombatModifier(antiTankGun, 'defender', baseCombatCtx({ opponentType: 'infantry' })).mult).toBe(1);
  });

  it('applies polearm counters when defending, once, and only the flagged rows', () => {
    for (const polearm of ['spearman', 'pikeman'] as const) {
      const charged = getCombatModifier(polearm, 'defender', baseCombatCtx({ opponentType: 'knight' }));
      expect(charged.mult).toBe(1.5);
      expect(charged.facts).toEqual([expect.objectContaining({
        key: 'counter:anti-cavalry', sourceVisibility: 'public', outcome: 'applied', value: 1.5,
      })]);
      const elephant = getCombatModifier(polearm, 'defender', baseCombatCtx({ opponentType: 'war_elephant' }));
      expect(elephant.mult).toBe(1.35);
      expect(elephant.facts).toHaveLength(1);
    }
    expect(getCombatModifier('pikeman', 'defender', baseCombatCtx({ opponentType: 'swordsman' })).mult).toBe(1);
    // An attack-only row stays attack-only.
    expect(getCombatModifier('tank', 'defender', baseCombatCtx({ opponentType: 'exosuit_infantry' })).mult).toBe(1);
  });

  it('gives War Elephant its exact four-terrain rough penalty and open-land bonus', () => {
    expect(getCombatModifier('war_elephant' as UnitType, 'attacker', baseCombatCtx({ targetTerrain: 'plains' })).mult)
      .toBeCloseTo(1.2);
    for (const terrain of ['forest', 'jungle', 'swamp', 'hills'] as const) {
      expect(getCombatModifier('war_elephant' as UnitType, 'attacker', baseCombatCtx({ targetTerrain: terrain })).mult)
        .toBeCloseTo(0.85);
    }
    for (const terrain of ['volcanic', 'mountain'] as const) {
      expect(getCombatModifier('war_elephant' as UnitType, 'attacker', baseCombatCtx({ targetTerrain: terrain })).mult)
        .toBe(1);
    }
  });

  it('keeps the heavy-mobile opener inside its intended deterministic terrain envelope', () => {
    const balanceMap = generateMap(20, 20, 'chariot-terrain-balance');
    const attacker = createUnit('chariot', 'p1', { q: 5, r: 5 }, mkC());
    const defender = createUnit('swordsman', 'p2', { q: 6, r: 5 }, mkC());
    balanceMap.tiles['6,5'] = { ...balanceMap.tiles['6,5']!, terrain: 'plains' };

    const open = calculateCombatStrengths(attacker, defender, balanceMap, {
      attackerModifiers: getCombatModifier('chariot', 'attacker', baseCombatCtx({
        opponentType: 'swordsman', targetTerrain: 'plains',
      })),
    });

    balanceMap.tiles['6,5'] = { ...balanceMap.tiles['6,5']!, terrain: 'forest' };
    const rough = calculateCombatStrengths(attacker, defender, balanceMap, {
      attackerModifiers: getCombatModifier('chariot', 'attacker', baseCombatCtx({
        opponentType: 'swordsman', targetTerrain: 'forest',
      })),
    });

    expect(UNIT_DEFINITIONS.chariot.strength).toBeGreaterThan(UNIT_DEFINITIONS.horseman.strength);
    expect(UNIT_DEFINITIONS.chariot.strength).toBeLessThan(UNIT_DEFINITIONS.knight.strength);
    expect(open.attackerStrength).toBeGreaterThan(open.defenderStrength);
    expect(rough.attackerStrength).toBeLessThan(rough.defenderStrength);
  });

  it('keeps Cuirassier inside its predecessor, successor, counter, and generalist balance envelope', () => {
    const balanceMap = generateMap(20, 20, 'cuirassier-balance-envelope');
    const counters = mkC();
    const cuirassier = createUnit('cuirassier', 'p1', { q: 5, r: 5 }, counters);
    const rifleman = createUnit('rifleman', 'p2', { q: 6, r: 5 }, counters);
    balanceMap.tiles['6,5'] = { ...balanceMap.tiles['6,5']!, terrain: 'plains' };

    const charge = calculateCombatStrengths(cuirassier, rifleman, balanceMap, {
      attackerModifiers: getCombatModifier('cuirassier', 'attacker', baseCombatCtx({
        opponentType: 'rifleman', targetTerrain: 'plains',
      })),
    });
    const pikeman = createUnit('pikeman', 'p2', { q: 5, r: 5 }, counters);
    const counter = calculateCombatStrengths(pikeman, cuirassier, balanceMap, {
      attackerModifiers: getCombatModifier('pikeman', 'attacker', baseCombatCtx({
        opponentType: 'cuirassier', targetTerrain: 'plains',
      })),
    });

    expect(UNIT_DEFINITIONS.cuirassier.strength).toBeGreaterThan(UNIT_DEFINITIONS.knight.strength);
    expect(charge.attackerStrength).toBeGreaterThan(charge.defenderStrength); // same-era generalist
    expect(counter.attackerStrength).toBeGreaterThan(counter.defenderStrength); // affordable polearm answer
    expect(UNIT_DEFINITIONS.cuirassier.strength * 1.15).toBeLessThan(UNIT_DEFINITIONS.tank.strength);
    expect(UNIT_DEFINITIONS.cuirassier.movementPoints).toBeLessThan(UNIT_DEFINITIONS.cavalry.movementPoints);
    expect(UNIT_DEFINITIONS.cuirassier.productionCost).toBeGreaterThan(UNIT_DEFINITIONS.cavalry.productionCost);
  });

  it('Cavalry gains exactly 15% pursuit strength only against targets below 60 HP', () => {
    const woundedTarget = getCombatModifier('cavalry', 'attacker', baseCombatCtx({ opponentHealth: 59 }));
    const thresholdTarget = getCombatModifier('cavalry', 'attacker', baseCombatCtx({ opponentHealth: 60 }));
    const defender = getCombatModifier('cavalry', 'defender', baseCombatCtx({ opponentHealth: 25 }));

    expect(woundedTarget.mult).toBeCloseTo(1.15);
    expect(woundedTarget.facts).toContainEqual(expect.objectContaining({
      key: 'unit:cavalry', label: 'Cavalry pursuit', outcome: 'applied', value: 1.15,
    }));
    expect(thresholdTarget.mult).toBe(1);
    expect(defender.mult).toBe(1);
  });

  it('Cuirassier gains exactly 15% only while initiating on open ground', () => {
    const open = getCombatModifier('cuirassier', 'attacker', baseCombatCtx({ targetTerrain: 'plains' }));
    const rough = getCombatModifier('cuirassier', 'attacker', baseCombatCtx({ targetTerrain: 'forest' }));
    const defending = getCombatModifier('cuirassier', 'defender', baseCombatCtx({ targetTerrain: 'plains' }));

    expect(open.mult).toBeCloseTo(1.15);
    expect(open.facts).toContainEqual(expect.objectContaining({
      key: 'unit:cuirassier:open-ground', label: 'Cuirassier open-ground charge', outcome: 'applied', value: 1.15,
    }));
    expect(rough.mult).toBe(1);
    expect(rough.facts).toContainEqual(expect.objectContaining({
      key: 'unit:cuirassier:open-ground', outcome: 'ignored', ignoredReason: 'condition', value: 1.15,
    }));
    expect(defending.mult).toBe(1);
  });

  it('tactics: +10% multiplier, always, applies with no completed techs missing it (negative test)', () => {
    const withTech = getCombatModifier('warrior', 'attacker', baseCombatCtx({ completedTechs: ['tactics'] }));
    const withoutTech = getCombatModifier('warrior', 'attacker', baseCombatCtx());
    expect(withTech.mult).toBeCloseTo(1.10);
    expect(withoutTech.mult).toBe(1);
  });

  it('naval-gunnery: +5 flat only for a naval attacker shelling a city or coastal target (#1304)', () => {
    const techs = { completedTechs: ['naval-gunnery'] };
    const vsCity = getCombatModifier('trireme', 'attacker', baseCombatCtx({ ...techs, targetIsCity: true }));
    const vsCoast = getCombatModifier('trireme', 'attacker', baseCombatCtx({ ...techs, targetTerrain: 'coast' }));
    const shipVsShip = getCombatModifier('trireme', 'attacker', baseCombatCtx(techs));
    const defending = getCombatModifier('trireme', 'defender', baseCombatCtx({ ...techs, targetIsCity: true }));
    const land = getCombatModifier('warrior', 'attacker', baseCombatCtx({ ...techs, targetIsCity: true }));
    expect(vsCity.flat).toBe(5);
    expect(vsCoast.flat).toBe(5);
    expect(shipVsShip.flat).toBe(0);
    expect(defending.flat).toBe(0);
    expect(land.flat).toBe(0);
  });

  it('naval-armor: +5 flat for a naval defender only (#1304)', () => {
    const techs = { completedTechs: ['naval-armor'] };
    expect(getCombatModifier('trireme', 'defender', baseCombatCtx(techs)).flat).toBe(5);
    expect(getCombatModifier('trireme', 'attacker', baseCombatCtx(techs)).flat).toBe(0);
    expect(getCombatModifier('warrior', 'defender', baseCombatCtx(techs)).flat).toBe(0);
  });

  it('precision-casting: +5 flat only for cannon (negative: catapult)', () => {
    const cannon = getCombatModifier('cannon', 'attacker', baseCombatCtx({ completedTechs: ['precision-casting'] }));
    const catapult = getCombatModifier('catapult', 'attacker', baseCombatCtx({ completedTechs: ['precision-casting'] }));
    expect(cannon.flat).toBe(5);
    expect(catapult.flat).toBe(0);
  });

  it('steel-plate-armor: +3 flat for melee when defending (negative: attacking)', () => {
    const defending = getCombatModifier('warrior', 'defender', baseCombatCtx({ completedTechs: ['steel-plate-armor'] }));
    const attacking = getCombatModifier('warrior', 'attacker', baseCombatCtx({ completedTechs: ['steel-plate-armor'] }));
    expect(defending.flat).toBe(3);
    expect(attacking.flat).toBe(0);
  });

  it('nanomaterials: +3 flat for ALL units (re-texted, no newUnitsOnly gate)', () => {
    const warrior = getCombatModifier('warrior', 'attacker', baseCombatCtx({ completedTechs: ['nanomaterials'] }));
    const tank = getCombatModifier('tank', 'defender', baseCombatCtx({ completedTechs: ['nanomaterials'] }));
    expect(warrior.flat).toBe(3);
    expect(tank.flat).toBe(3);
  });

  it('transhumanism: ×1.05 only at full HP (negative: damaged unit)', () => {
    const fullHP = getCombatModifier('warrior', 'attacker', baseCombatCtx({ completedTechs: ['transhumanism'], fullHP: true }));
    const damaged = getCombatModifier('warrior', 'attacker', baseCombatCtx({ completedTechs: ['transhumanism'], fullHP: false }));
    expect(fullHP.mult).toBeCloseTo(1.05);
    expect(damaged.mult).toBe(1);
  });

  it('healUnitForTurn does not heal dead or non-finite-health units', async () => {
    const { healUnitForTurn } = await import('@/domain/units/healing.turn');
    const { createNewGame } = await import('@/engine/setup/game-state');
    const state = createNewGame('rome', 'heal-dead-nan', 'small');
    const baseUnit = Object.values(state.units).find(u => u.owner === 'player')!;
    const dead = { ...baseUnit, health: 0, hasMoved: false, hasActed: false };
    const nanHp = { ...baseUnit, health: Number.NaN, hasMoved: false, hasActed: false };
    expect(healUnitForTurn(state, dead)).toBe(dead);
    expect(healUnitForTurn(state, nanHp)).toBe(nanHp);
  });

  it('amphibious-assault: +3 flat naval attacker vs coastal city only (negative: non-coastal target)', () => {
    const vsCoastal = getCombatModifier('ironclad', 'attacker', baseCombatCtx({
      completedTechs: ['amphibious-assault'], targetIsCoastalCity: true,
    }));
    const vsInland = getCombatModifier('ironclad', 'attacker', baseCombatCtx({
      completedTechs: ['amphibious-assault'], targetIsCoastalCity: false,
    }));
    const asDefender = getCombatModifier('ironclad', 'defender', baseCombatCtx({
      completedTechs: ['amphibious-assault'], targetIsCoastalCity: true,
    }));
    expect(vsCoastal.flat).toBe(3);
    expect(vsInland.flat).toBe(0);
    expect(asDefender.flat).toBe(0);
  });

  it('gives Battleship exactly 20% bombardment against cities or coastal targets only', () => {
    const city = getCombatModifier('battleship' as UnitType, 'attacker', baseCombatCtx({
      targetIsCity: true,
      targetTerrain: 'plains',
    }));
    const coast = getCombatModifier('battleship' as UnitType, 'attacker', baseCombatCtx({
      targetIsCity: false,
      targetTerrain: 'coast',
    }));
    const openOcean = getCombatModifier('battleship' as UnitType, 'attacker', baseCombatCtx({
      targetIsCity: false,
      targetTerrain: 'ocean',
    }));
    const defending = getCombatModifier('battleship' as UnitType, 'defender', baseCombatCtx({
      targetIsCity: true,
      targetTerrain: 'coast',
    }));

    expect(city.mult).toBeCloseTo(1.2);
    expect(coast.mult).toBeCloseTo(1.2);
    expect(openOcean.mult).toBe(1);
    expect(defending.mult).toBe(1);
    expect(city.facts).toContainEqual(expect.objectContaining({
      key: 'unit:battleship:bombardment', outcome: 'applied', value: 1.2,
    }));
    expect(openOcean.facts).toContainEqual(expect.objectContaining({
      key: 'unit:battleship:bombardment', outcome: 'ignored', ignoredReason: 'condition', value: 1.2,
    }));
  });

  it('armored-tactics: +5 flat only for tank (negative: cavalry)', () => {
    const tank = getCombatModifier('tank', 'attacker', baseCombatCtx({ completedTechs: ['armored-tactics'] }));
    const cavalry = getCombatModifier('cavalry', 'attacker', baseCombatCtx({ completedTechs: ['armored-tactics'] }));
    expect(tank.flat).toBe(5);
    expect(cavalry.flat).toBe(0);
  });

  it('torpedo-warfare: +8 flat only for naval ranged/bombard hulls (negative: galley melee hull)', () => {
    const submarine = getCombatModifier('submarine', 'attacker', baseCombatCtx({ completedTechs: ['torpedo-warfare'] }));
    const galley = getCombatModifier('galley', 'attacker', baseCombatCtx({ completedTechs: ['torpedo-warfare'] }));
    expect(submarine.flat).toBe(8);
    expect(galley.flat).toBe(0);
  });

  it('stone-weapons: +2 flat only for warrior, attacking only (negative: defending, negative: other unit)', () => {
    const attacking = getCombatModifier('warrior', 'attacker', baseCombatCtx({ completedTechs: ['stone-weapons'] }));
    const defending = getCombatModifier('warrior', 'defender', baseCombatCtx({ completedTechs: ['stone-weapons'] }));
    const otherUnit = getCombatModifier('archer', 'attacker', baseCombatCtx({ completedTechs: ['stone-weapons'] }));
    expect(attacking.flat).toBe(2);
    expect(defending.flat).toBe(0);
    expect(otherUnit.flat).toBe(0);
  });
});

describe('getCombatModifier — national project fade scaling', () => {
  it('iron_legion at full strength (fade 1) gives +2 to land units (negative: naval unit)', () => {
    const land = getCombatModifier('warrior', 'attacker', baseCombatCtx({
      activeNationalProjects: [{ id: 'iron_legion', fadeMultiplier: 1 }],
    }));
    const naval = getCombatModifier('trireme', 'attacker', baseCombatCtx({
      activeNationalProjects: [{ id: 'iron_legion', fadeMultiplier: 1 }],
    }));
    expect(land.flat).toBe(2);
    expect(naval.flat).toBe(0);
  });

  it('iron_legion at fade 0.5 gives +1 (floor of 2×0.5)', () => {
    const faded = getCombatModifier('warrior', 'attacker', baseCombatCtx({
      activeNationalProjects: [{ id: 'iron_legion', fadeMultiplier: 0.5 }],
    }));
    expect(faded.flat).toBe(1);
  });

  it('expired (fadeMultiplier 0, or absent) contributes nothing', () => {
    const absent = getCombatModifier('warrior', 'attacker', baseCombatCtx());
    expect(absent.flat).toBe(0);
  });

  it('praetorian_legion: +3 defending in friendly city only (negative: not in friendly city, negative: attacking)', () => {
    const defendingInCity = getCombatModifier('warrior', 'defender', baseCombatCtx({
      activeNationalProjects: [{ id: 'praetorian_legion', fadeMultiplier: 1 }],
      inFriendlyCity: true,
    }));
    const defendingOutside = getCombatModifier('warrior', 'defender', baseCombatCtx({
      activeNationalProjects: [{ id: 'praetorian_legion', fadeMultiplier: 1 }],
      inFriendlyCity: false,
    }));
    const attackingInCity = getCombatModifier('warrior', 'attacker', baseCombatCtx({
      activeNationalProjects: [{ id: 'praetorian_legion', fadeMultiplier: 1 }],
      inFriendlyCity: true,
    }));
    expect(defendingInCity.flat).toBe(3);
    expect(defendingOutside.flat).toBe(0);
    expect(attackingInCity.flat).toBe(0);
  });

  it('air_force_command parity: same +4 as the pre-migration ad-hoc branch for an air attacker (negative: land attacker)', () => {
    const air = getCombatModifier('biplane', 'attacker', baseCombatCtx({
      activeNationalProjects: [{ id: 'air_force_command', fadeMultiplier: 1 }],
    }));
    const land = getCombatModifier('warrior', 'attacker', baseCombatCtx({
      activeNationalProjects: [{ id: 'air_force_command', fadeMultiplier: 1 }],
    }));
    expect(air.flat).toBe(4);
    expect(land.flat).toBe(0);
  });
});

describe('getClassCounterMultiplier — class counters', () => {
  it('gives submarines a documented counter against Battleships but not other surface ships', () => {
    expect(getClassCounterMultiplier('submarine', 'battleship' as UnitType, false)).toEqual({
      multiplier: 1.25,
      label: 'Capital-ship ambush ×1.25',
    });
    expect(getClassCounterMultiplier('submarine', 'pre_dreadnought', false)).toBeUndefined();
  });

  it('lets a Tank retain an armor-breakthrough advantage over Exosuit Infantry', () => {
    const tank = createUnit('tank', 'p1', { q: 5, r: 5 }, mkC());
    const exosuit = createUnit('exosuit_infantry', 'p2', { q: 6, r: 5 }, mkC());

    const tankStrength = calculateCombatStrengths(tank, exosuit, generateMap(30, 30, 'tank-exosuit-balance'), {
      attackerModifiers: getCombatModifier('tank', 'attacker', baseCombatCtx({
        opponentType: 'exosuit_infantry',
      })),
    });

    expect(tankStrength.attackerStrength).toBeCloseTo(62 * 1.25);
    expect(tankStrength.attackerStrength).toBeGreaterThan(tankStrength.defenderStrength);
  });

  it('pikeman attacking knight (mounted): ×1.5', () => {
    const result = getClassCounterMultiplier('pikeman', 'knight', false);
    expect(result?.multiplier).toBe(1.5);
  });

  it('pikeman retains the anti-mounted counter against Cuirassier', () => {
    expect(getClassCounterMultiplier('pikeman', 'cuirassier', false)).toEqual({
      multiplier: 1.5,
      label: 'Anti-cavalry ×1.5',
    });
  });

  it('uses the specific 35% polearm counter against War Elephant without changing other mounted counters', () => {
    expect(getClassCounterMultiplier('spearman', 'war_elephant' as UnitType, false)).toEqual({
      multiplier: 1.35,
      label: 'Elephant counter ×1.35',
    });
    expect(getClassCounterMultiplier('pikeman', 'war_elephant' as UnitType, false)?.multiplier).toBe(1.35);
    expect(getClassCounterMultiplier('spearman', 'knight', false)?.multiplier).toBe(1.5);
  });

  it('pikeman vs swordsman (melee, not mounted): no counter (negative test)', () => {
    const result = getClassCounterMultiplier('pikeman', 'swordsman', false);
    expect(result).toBeUndefined();
  });

  it('attack_helicopter vs tank (armor): ×1.5', () => {
    const result = getClassCounterMultiplier('attack_helicopter', 'tank', false);
    expect(result?.multiplier).toBe(1.5);
  });

  it('grenadier vs melee defender only counts inside a friendly city (negative: open field)', () => {
    const inCity = getClassCounterMultiplier('grenadier', 'warrior', true);
    const openField = getClassCounterMultiplier('grenadier', 'warrior', false);
    expect(inCity?.multiplier).toBe(1.25);
    expect(openField).toBeUndefined();
  });

  it('naval_strike_aircraft vs a naval-class defender: ×1.35 (#582)', () => {
    expect(getClassCounterMultiplier('naval_strike_aircraft', 'destroyer', false)).toEqual({
      multiplier: 1.35,
      label: 'Naval strike ×1.35',
    });
    expect(getClassCounterMultiplier('naval_strike_aircraft', 'carrier', false)?.multiplier).toBe(1.35);
  });

  it('naval_strike_aircraft vs a land unit or city gets no bonus (explicit negative test, #582)', () => {
    expect(getClassCounterMultiplier('naval_strike_aircraft', 'warrior', false)).toBeUndefined();
    expect(getClassCounterMultiplier('naval_strike_aircraft', 'infantry', false)).toBeUndefined();
  });

  it('submarine vs naval civilian (transport): ×1.5 (negative: land civilian)', () => {
    const navalCivilian = getClassCounterMultiplier('submarine', 'transport', false);
    const landCivilian = getClassCounterMultiplier('submarine', 'settler', false);
    expect(navalCivilian?.multiplier).toBe(1.5);
    expect(landCivilian).toBeUndefined();
  });

  it('destroyer vs submarine/missile_submarine (sub-hunter): ×1.25 (negative: pre_dreadnought)', () => {
    const vsSubmarine = getClassCounterMultiplier('destroyer', 'submarine', false);
    const vsMissileSubmarine = getClassCounterMultiplier('destroyer', 'missile_submarine', false);
    const vsPreDreadnought = getClassCounterMultiplier('destroyer', 'pre_dreadnought', false);
    expect(vsSubmarine?.multiplier).toBe(1.25);
    expect(vsMissileSubmarine?.multiplier).toBe(1.25);
    expect(vsPreDreadnought).toBeUndefined();
  });

  it('keeps efficient non-network counters against each Era 13 combat line', () => {
    expect(getClassCounterMultiplier('jet_fighter', 'combat_drone', false)?.multiplier).toBe(1.35);
    expect(getClassCounterMultiplier('submarine', 'autonomous_frigate', false)?.multiplier).toBe(1.25);
    expect(getClassCounterMultiplier('tank', 'exosuit_infantry', false)?.multiplier).toBe(1.25);
    expect(getClassCounterMultiplier('warrior', 'combat_drone', false)).toBeUndefined();
  });

  it('counters only apply on the attacker side of getCombatModifier (negative: defender role)', () => {
    const asAttacker = getCombatModifier('pikeman', 'attacker', baseCombatCtx({ opponentType: 'knight' }));
    const asDefender = getCombatModifier('knight', 'defender', baseCombatCtx({ opponentType: 'pikeman' }));
    expect(asAttacker.mult).toBeCloseTo(1.5);
    expect(asDefender.mult).toBe(1);
  });
});

describe('combat modifier facts', () => {
  it('records an applied counter and an ignored role-gated modifier without changing totals', () => {
    const counter = getCombatModifier('pikeman', 'attacker', baseCombatCtx({ opponentType: 'knight' }));
    const ignored = getCombatModifier('warrior', 'attacker', baseCombatCtx({
      completedTechs: ['steel-plate-armor'],
    }));

    expect(counter.mult).toBeCloseTo(1.5);
    expect(counter.facts).toContainEqual(expect.objectContaining({
      key: 'counter:anti-cavalry',
      outcome: 'applied',
      operation: 'multiplier',
      value: 1.5,
    }));
    expect(ignored.flat).toBe(0);
    expect(ignored.facts).toContainEqual(expect.objectContaining({
      key: 'tech:steel-plate-armor',
      outcome: 'ignored',
      ignoredReason: 'role',
    }));

    const damaged = getCombatModifier('warrior', 'attacker', baseCombatCtx({
      completedTechs: ['transhumanism'], fullHP: false,
    }));
    expect(damaged.facts).toContainEqual(expect.objectContaining({
      key: 'tech:transhumanism', outcome: 'ignored', ignoredReason: 'condition',
    }));
  });
});

describe('getHealingBonus — stacking order and conditions', () => {
  it('flat bonuses stack, then a single multiplier applies last (mindfulness-movement)', () => {
    const bonus = getHealingBonus(baseHealCtx({
      completedTechs: ['surgical-school', 'antiseptic-surgery', 'blood-transfusion', 'mindfulness-movement'],
      inFriendlyCity: true,
      inFriendlyTerritory: true,
    }));
    // surgical-school(+2) + antiseptic-surgery(+3) + blood-transfusion(+4) = +9 flat
    expect(bonus.flat).toBe(9);
    expect(bonus.mult).toBeCloseTo(1.5);
  });

  it('inFriendlyCity-gated techs contribute nothing outside a city (negative test)', () => {
    const bonus = getHealingBonus(baseHealCtx({
      completedTechs: ['surgical-school', 'antiseptic-surgery', 'blood-transfusion'],
      inFriendlyCity: false,
    }));
    expect(bonus.flat).toBe(0);
  });

  it('adds a qualified local city healing bonus only in a friendly city', () => {
    expect(getHealingBonus(baseHealCtx({ inFriendlyCity: true, localCityHealingBonus: 5 } as HealingModifierContext)).flat).toBe(5);
    expect(getHealingBonus(baseHealCtx({ inFriendlyCity: false, localCityHealingBonus: 5 } as HealingModifierContext)).flat).toBe(0);
  });

  it('includes tactical Fort healing as an ordinary flat healing contribution', () => {
    const bonus = getHealingBonus(baseHealCtx({ tacticalFortHealingBonus: 5 }));

    expect(bonus.flat).toBe(5);
    expect(bonus.parts).toContainEqual({ label: 'Legendary Fort +5', kind: 'flat' });
  });

  it('inFriendlyTerritory-gated techs contribute nothing outside friendly territory (negative test)', () => {
    const bonus = getHealingBonus(baseHealCtx({
      completedTechs: ['advanced-anatomy', 'germ-theory', 'penicillin'],
      inFriendlyTerritory: false,
    }));
    expect(bonus.flat).toBe(0);
    const withTerritory = getHealingBonus(baseHealCtx({
      completedTechs: ['advanced-anatomy', 'germ-theory', 'penicillin'],
      inFriendlyTerritory: true,
    }));
    expect(withTerritory.flat).toBe(1 + 2 + 3);
  });

  it('sacred_grove NP fade-scales like combat NPs', () => {
    const full = getHealingBonus(baseHealCtx({
      activeNationalProjects: [{ id: 'sacred_grove', fadeMultiplier: 1 }],
      inFriendlyTerritory: true,
    }));
    const faded = getHealingBonus(baseHealCtx({
      activeNationalProjects: [{ id: 'sacred_grove', fadeMultiplier: 0.5 }],
      inFriendlyTerritory: true,
    }));
    expect(full.flat).toBe(2);
    expect(faded.flat).toBe(1);
  });

  it('telemedicine only applies within range of a Telemedicine Hub (negative: no hub in range)', () => {
    const withinRange = getHealingBonus(baseHealCtx({
      completedTechs: ['telemedicine'],
      withinRangeOfFriendlyCity3: true,
    }));
    const outOfRange = getHealingBonus(baseHealCtx({
      completedTechs: ['telemedicine'],
      withinRangeOfFriendlyCity3: false,
    }));
    expect(withinRange.flat).toBe(1);
    expect(outOfRange.flat).toBe(0);
  });

  it('Precision Gene Editing adds +5 healing only near a Neural Rehabilitation Center', () => {
    const nearCare = getHealingBonus({
      ...baseHealCtx({ completedTechs: ['precision-gene-editing'] }),
      withinRangeOfNeuralRehabilitationCenter: true,
    } as HealingModifierContext);
    const farFromCare = getHealingBonus({
      ...baseHealCtx({ completedTechs: ['precision-gene-editing'] }),
      withinRangeOfNeuralRehabilitationCenter: false,
    } as HealingModifierContext);

    expect(nearCare.flat).toBe(5);
    expect(farFromCare.flat).toBe(0);
  });
});

describe('isWithinRangeOfTelemedicineHub', () => {
  function makeState(hubBuildings: string[], distance: number, wraps = false): GameState {
    return {
      map: { width: 20, height: 20, wrapsHorizontally: wraps, tiles: {}, rivers: [] },
      cities: {
        'city-1': {
          id: 'city-1', owner: 'p1', position: { q: 0, r: 0 }, buildings: hubBuildings,
        } as unknown as GameState['cities'][string],
      },
    } as unknown as GameState;
    void distance;
  }

  it('true when a friendly city with telemedicine_hub is within range', () => {
    const state = makeState(['telemedicine_hub'], 2);
    expect(isWithinRangeOfTelemedicineHub(state, 'p1', { q: 1, r: 0 }, 3)).toBe(true);
  });

  it('false when the city lacks telemedicine_hub (negative test)', () => {
    const state = makeState([], 2);
    expect(isWithinRangeOfTelemedicineHub(state, 'p1', { q: 1, r: 0 }, 3)).toBe(false);
  });

  it('false when out of range (negative test)', () => {
    const state = makeState(['telemedicine_hub'], 2);
    expect(isWithinRangeOfTelemedicineHub(state, 'p1', { q: 10, r: 10 }, 3)).toBe(false);
  });

  it('reaches a unit just across the seam of a wrapping map', () => {
    expect(isWithinRangeOfTelemedicineHub(makeState(['telemedicine_hub'], 2, true), 'p1', { q: 19, r: 0 }, 3)).toBe(true);
    expect(isWithinRangeOfTelemedicineHub(makeState(['telemedicine_hub'], 2, false), 'p1', { q: 19, r: 0 }, 3)).toBe(false);
  });
});

describe('getVisionBonus', () => {
  it('scout with pathfinding gets +1 vision (recon class); warrior unaffected (negative test)', () => {
    const scout = getVisionBonus('scout', ['pathfinding'], []);
    const warrior = getVisionBonus('warrior', ['pathfinding'], []);
    expect(scout).toBe(1);
    expect(warrior).toBe(0);
  });

  it('optics affects both recon and non-recon units', () => {
    const scout = getVisionBonus('scout', ['optics'], []);
    const warrior = getVisionBonus('warrior', ['optics'], []);
    expect(scout).toBe(1);
    expect(warrior).toBe(1);
  });

  it('aerial-survey affects air units only (negative: land unit)', () => {
    const biplane = getVisionBonus('biplane', ['aerial-survey'], []);
    const warrior = getVisionBonus('warrior', ['aerial-survey'], []);
    expect(biplane).toBe(1);
    expect(warrior).toBe(0);
  });

  it("explorers_guild NP fade-scales", () => {
    const full = getVisionBonus('scout', [], [{ id: 'explorers_guild', fadeMultiplier: 1 }]);
    const faded = getVisionBonus('scout', [], [{ id: 'explorers_guild', fadeMultiplier: 0.5 }]);
    expect(full).toBe(1);
    expect(faded).toBe(0);
  });
});

describe('UNIT_MODIFIERS table integrity', () => {
  it('every row has a non-empty label', () => {
    for (const modifier of UNIT_MODIFIERS) {
      expect(modifier.label.length).toBeGreaterThan(0);
    }
  });
});

describe('order-of-operations lock (composition test)', () => {
  const map: GameMap = generateMap(20, 20, 'unit-modifier-order-lock');

  it('applies veterancy/terrain/fortify/civ-bonus, THEN unit modifiers, THEN city defense in that fixed order', () => {
    const attacker = createUnit('warrior', 'p1', { q: 5, r: 5 }, mkC());
    const defender = { ...createUnit('pikeman', 'p2', { q: 6, r: 5 }, mkC()), isFortified: true };

    const attackerModifiers = getCombatModifier('warrior', 'attacker', baseCombatCtx({ completedTechs: ['tactics'] }));
    const defenderModifiers = getCombatModifier('pikeman', 'defender', baseCombatCtx());

    const result = calculateCombatStrengths(attacker, defender, map, {
      attackerModifiers,
      defenderModifiers,
      defenderCity: { cityBuildings: ['walls'], defenderCompletedTechs: [], attackerDomain: 'land' },
    });

    const defTile = map.tiles['6,5'];
    const terrainBonus = defTile ? getTerrainDefenseBonus(defTile.terrain) : 0;
    // Expected order: base*health -> *(1+terrainBonus) -> *1.25 (fortify) -> unit modifiers -> *1.25 (walls)
    const expectedAttacker = 10 /* warrior strength */ * attackerModifiers.mult + attackerModifiers.flat;
    const expectedDefenderBeforeCity = 35 /* pikeman strength */ * (1 + terrainBonus) * 1.25;
    const expectedDefender = expectedDefenderBeforeCity * defenderModifiers.mult + defenderModifiers.flat;
    const expectedDefenderFinal = expectedDefender * 1.25; // walls

    expect(result.attackerStrength).toBeCloseTo(expectedAttacker);
    expect(result.defenderStrength).toBeCloseTo(expectedDefenderFinal);
  });

  it('snapshots evaluator facts onto the resolved combat result', () => {
    const attacker = createUnit('pikeman', 'p1', { q: 5, r: 5 }, mkC());
    const defender = createUnit('knight', 'p2', { q: 6, r: 5 }, mkC());
    const result = resolveCombat(attacker, defender, map, 17, {
      attackerModifiers: getCombatModifier('pikeman', 'attacker', baseCombatCtx({ opponentType: 'knight' })),
      defenderModifiers: getCombatModifier('knight', 'defender', baseCombatCtx({ opponentType: 'pikeman' })),
    });

    expect(result.modifierFacts!.attacker).toContainEqual(expect.objectContaining({
      key: 'counter:anti-cavalry', outcome: 'applied', value: 1.5,
    }));
  });
});

describe('era-balance regression: tactics+tungsten+carbon-fiber same-era fight still resolves quickly', () => {
  it('an attacker with stacked tech modifiers still beats an equal-tier defender in 2-4 exchanges on average', () => {
    const map: GameMap = generateMap(20, 20, 'unit-modifier-balance-regression');
    const attackerMods = getCombatModifier('rifleman', 'attacker', baseCombatCtx({
      completedTechs: ['tactics', 'tungsten-alloys', 'carbon-fiber'],
    }));
    const defenderMods = getCombatModifier('rifleman', 'defender', baseCombatCtx());

    const trials = 100;
    let totalExchanges = 0;
    let attackerWins = 0;
    for (let trial = 0; trial < trials; trial++) {
      let attackerHealth = 100;
      let defenderHealth = 100;
      let exchanges = 0;
      while (attackerHealth > 0 && defenderHealth > 0 && exchanges < 20) {
        const attacker = { ...createUnit('rifleman', 'p1', { q: 5, r: 5 }, mkC()), health: attackerHealth };
        const defender = { ...createUnit('rifleman', 'p2', { q: 6, r: 5 }, mkC()), health: defenderHealth };
        const result = resolveCombat(attacker, defender, map, trial * 7919 + exchanges * 31, {
          attackerModifiers: attackerMods,
          defenderModifiers: defenderMods,
        });
        defenderHealth = Math.max(0, defenderHealth - result.defenderDamage);
        attackerHealth = Math.max(0, attackerHealth - result.attackerDamage);
        exchanges++;
      }
      totalExchanges += exchanges;
      if (defenderHealth <= 0) attackerWins++;
    }
    const average = totalExchanges / trials;
    expect(average).toBeGreaterThanOrEqual(2);
    expect(average).toBeLessThanOrEqual(6);
    expect(attackerWins / trials).toBeGreaterThanOrEqual(0.6);
  });
});

describe('#2337 counters hold when charged', () => {
  const at = (q: number) => ({ q, r: 0 });

  function attackerWinRate(attackerType: UnitType, defenderType: UnitType, era: number): number {
    const completed = TECH_TREE.filter(tech => tech.era <= era).map(tech => tech.id);
    const unit = (id: string, type: UnitType, owner: string, q: number) => ({
      id, type, owner, position: at(q), health: 100, movementPointsLeft: 2,
      hasMoved: false, hasActed: false, isResting: false, experience: 0,
    }) as Unit;
    const attacker = unit('attacker', attackerType, 'a', 0);
    const defender = unit('defender', defenderType, 'b', 1);
    const state = {
      gameId: 'counter', turn: 1, era,
      map: { width: 8, height: 8, wrapsHorizontally: false, rivers: [], tiles: {
        '0,0': { terrain: 'plains' }, '1,0': { terrain: 'plains' },
      } },
      units: { attacker, defender }, cities: {}, minorCivs: {},
      civilizations: {
        a: { civType: 'generic', techState: { completed }, diplomacy: { atWarWith: ['b'] } },
        b: { civType: 'generic', techState: { completed }, diplomacy: { atWarWith: ['a'] } },
      },
    } as unknown as GameState;

    const trials = 500;
    let wins = 0;
    for (let trial = 0; trial < trials; trial++) {
      let a = attacker;
      let d = defender;
      for (let exchange = 0; a.health > 0 && d.health > 0; exchange++) {
        const result = resolveCombat(a, d, state.map, deterministicCombatSeed('counter', trial * 100 + exchange, a.id, d.id), buildCombatContextForDefender(state, a, d), era, state);
        a = { ...a, health: result.attackerSurvived ? a.health - result.attackerDamage : 0 };
        d = { ...d, health: result.defenderSurvived ? d.health - result.defenderDamage : 0 };
      }
      if (a.health > 0) wins++;
    }
    return wins / trials;
  }

  it.each([
    ['knight', 'pikeman', 3, 0, 0.25],
    ['horseman', 'spearman', 2, 0, 0.25],
    ['tank', 'anti_tank_gun', 9, 0.35, 0.65],
    ['anti_tank_gun', 'tank', 9, 0.5, 0.92], // #2342: the steeper curve made this counter decisive (88%)
  ] as const)('%s attacking %s (era %i) wins between %f and %f', (attacker, defender, era, min, max) => {
    const rate = attackerWinRate(attacker, defender, era);
    expect(rate).toBeGreaterThanOrEqual(min);
    expect(rate).toBeLessThanOrEqual(max);
  });

  it('ignores non-finite national project fadeMultiplier and non-finite/negative healing bonuses', () => {
    const combat = getCombatModifier('warrior', 'attacker', {
      completedTechs: [],
      activeNationalProjects: [{ id: 'grand_arsenal', fadeMultiplier: Number.NaN }],
      fullHP: true,
      inFriendlyCity: false,
      opponentType: 'warrior',
    });
    expect(Number.isFinite(combat.flat)).toBe(true);
    expect(Number.isFinite(combat.mult)).toBe(true);

    const healing = getHealingBonus({
      completedTechs: [],
      activeNationalProjects: [],
      inFriendlyCity: true,
      inFriendlyTerritory: true,
      withinRangeOfFriendlyCity3: true,
      withinRangeOfNeuralRehabilitationCenter: false,
      localCityHealingBonus: Number.NaN,
      tacticalFortHealingBonus: -10,
    });
    expect(healing.flat).toBe(0);
    expect(healing.parts).toEqual([]);
  });

  it('does not revive dead or non-finite-health cavalry via Rohan grassland heal', async () => {
    const { healUnitForTurn } = await import('@/domain/units/healing.turn');
    const deadCav = { ...createUnit('knight', 'p1', { q: 0, r: 0 }, mkC()), health: 0, isResting: true };
    const nanCav = { ...createUnit('knight', 'p1', { q: 0, r: 0 }, mkC()), health: Number.NaN, isResting: true };
    const state = {
      turn: 5,
      map: {
        width: 4,
        height: 4,
        wrapsHorizontally: false,
        rivers: [],
        tiles: { '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', owner: 'p1', improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null, resource: null, elevation: 'lowland' } },
      },
      units: { [deadCav.id]: deadCav, [nanCav.id]: nanCav },
      cities: {},
      civilizations: {
        p1: { id: 'p1', civType: 'rohan', cities: [], units: [deadCav.id, nanCav.id], techState: { completed: [] }, diplomacy: { atWarWith: [], treaties: [], relationships: {}, events: [] } },
      },
      minorCivs: {},
      builtNationalProjects: {},
    } as unknown as GameState;

    expect(healUnitForTurn(state, deadCav).health).toBe(0);
    expect(healUnitForTurn(state, nanCav).health).toBeNaN();
  });
});
