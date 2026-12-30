import { describe, expect, it } from 'vitest';
import type { GameMap, GameState, Unit, UnitType } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { hexKey } from '@/kernel/hex-utils';
import {
  computeExchangeDamage,
  deterministicCombatSeed,
  resolveCombat,
  type ExchangeDamageInput,
} from '@/domain/combat/combat.queries';
import { buildCombatContextForDefender } from '@/domain/combat/combat-context.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { COMBAT_MAX_HIT } from '@/domain/combat/combat-damage.queries';

const SEEDS = 500;
const ATTACKER_AT = { q: 0, r: 0 };
const DEFENDER_AT = { q: 1, r: 0 };

const base = createNewGame(undefined, 'damage-curve', 'small');

/** Two units on bare, riverless tiles, each side holding every tech up to its era. */
function duel(attackerType: UnitType, defenderType: UnitType, techEra: number, defenderTerrain: 'plains' | 'hills' = 'plains', defenderTechEra = techEra) {
  const counters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
  const attacker: Unit = { ...createUnit(attackerType, 'player', ATTACKER_AT, counters), id: 'attacker' };
  const defender: Unit = { ...createUnit(defenderType, 'ai-1', DEFENDER_AT, counters), id: 'defender' };
  const tiles = { ...base.map.tiles };
  for (const [position, terrain] of [[ATTACKER_AT, 'plains'], [DEFENDER_AT, defenderTerrain]] as const) {
    const key = hexKey(position);
    tiles[key] = { ...tiles[key]!, terrain, owner: null, wonder: null };
  }
  const civilizations = Object.fromEntries(Object.entries(base.civilizations).map(([id, civ]) => [
    id, { ...civ, techState: { ...civ.techState, completed: TECH_TREE
      .filter(tech => tech.era <= (id === 'ai-1' ? defenderTechEra : techEra)).map(tech => tech.id) } },
  ]));
  const map: GameMap = { ...base.map, tiles, rivers: [] };
  const state: GameState = { ...base, map, civilizations, cities: {}, units: { attacker, defender } };
  return { state, attacker, defender, map };
}

interface Fight {
  exchanges: number;
  attackerWon: boolean;
  defenderHealth: number;
}

function fightToDeath(setup: ReturnType<typeof duel>, era: number, seed: number, defenderHealth = 100): Fight {
  let attacker = setup.attacker;
  let defender: Unit = { ...setup.defender, health: defenderHealth };
  const context = buildCombatContextForDefender(setup.state, attacker, defender);
  let exchanges = 0;
  while (attacker.health > 0 && defender.health > 0) {
    exchanges++;
    const result = resolveCombat(
      attacker, defender, setup.map,
      deterministicCombatSeed(`curve-${seed}`, exchanges, attacker.id, defender.id), context, era,
    );
    attacker = { ...attacker, health: attacker.health - result.attackerDamage };
    defender = { ...defender, health: defender.health - result.defenderDamage };
  }
  return { exchanges, attackerWon: attacker.health > 0, defenderHealth: defender.health };
}

function measure(setup: ReturnType<typeof duel>, era: number): { exchanges: number; winRate: number } {
  const fights = Array.from({ length: SEEDS }, (_, seed) => fightToDeath(setup, era, seed));
  return {
    exchanges: fights.reduce((total, fight) => total + fight.exchanges, 0) / SEEDS,
    winRate: fights.filter(fight => fight.attackerWon).length / SEEDS,
  };
}

describe('#2342 fights are as long as their era wants', () => {
  it.each([
    ['warrior', 1, 2, 3],
    ['swordsman', 2, 2.8, 4],
    ['rifleman', 7, 3, 4.5],
    ['tank', 9, 3, 4.5],
  ] as const)('a %s mirror at era %i takes %f to %f exchanges', (type, era, min, max) => {
    const { exchanges } = measure(duel(type, type, era), era);
    expect(exchanges).toBeGreaterThanOrEqual(min);
    expect(exchanges).toBeLessThanOrEqual(max);
  });

  it('a Tank crushes a Warrior in about one attack', () => {
    const { exchanges, winRate } = measure(duel('tank', 'warrior', 9), 3);
    expect(winRate).toBe(1);
    expect(exchanges).toBeLessThanOrEqual(1.2);
  });

  it('one Rifleman rarely beats a fortified Rifleman on hills, three in turn usually do', () => {
    const setup = duel('rifleman', 'rifleman', 7, 'hills');
    const fortified = { ...setup, defender: { ...setup.defender, isFortified: true } };
    expect(measure(fortified, 7).winRate).toBeLessThanOrEqual(0.1);

    let fallen = 0;
    for (let seed = 0; seed < SEEDS; seed++) {
      let health = 100;
      for (let wave = 0; wave < 3 && health > 0; wave++) {
        health = fightToDeath(fortified, 7, seed * 3 + wave, health).defenderHealth;
      }
      if (health <= 0) fallen++;
    }
    expect(fallen / SEEDS).toBeGreaterThanOrEqual(0.85);
  });
});

describe('#2342 damage curve shape', () => {
  const pair = duel('warrior', 'warrior', 1);
  const STRENGTHS = [0, 1, 5, 10, 14, 25, 46, 70, 120, 400];
  const ROLLS = [0, 0.25, 0.5, 0.75, 0.999];

  function exchange(atkStrength: number, defStrength: number, ratioRoll: number, baseRoll: number, era = 3) {
    const input: ExchangeDamageInput = {
      atkStrength, defStrength, attacker: pair.attacker, defender: pair.defender, map: pair.map,
      era, exchange: { kind: 'none', defenderCounterDamageMultiplier: 1, defenderIncomingDamageMultiplier: 1, label: undefined },
      ratioRoll, baseRoll,
    };
    return computeExchangeDamage(input);
  }

  it('mirrors expected damage when the sides swap', () => {
    for (const [a, b] of [[10, 10], [20, 10], [70, 14], [46, 25]] as const) {
      let dealt = 0; let takenSwapped = 0;
      for (let i = 0; i < 101; i++) {
        const roll = (i + 0.5) / 101;
        dealt += exchange(a, b, roll, 0.5).defenderDamage;
        takenSwapped += exchange(b, a, 1 - roll, 0.5).attackerDamage;
      }
      expect(Math.abs(dealt - takenSwapped) / 101).toBeLessThanOrEqual(1);
    }
  });

  it('never deals less when the attacker is stronger', () => {
    for (const def of STRENGTHS) {
      for (const ratioRoll of ROLLS) {
        let previous = 0;
        for (const atk of STRENGTHS) {
          const { defenderDamage } = exchange(atk, def, ratioRoll, 0.5);
          expect(defenderDamage).toBeGreaterThanOrEqual(previous);
          previous = defenderDamage;
        }
      }
    }
  });

  it('stays finite and within 0 to the maximum hit', () => {
    for (const atk of STRENGTHS) {
      for (const def of STRENGTHS) {
        for (const ratioRoll of ROLLS) {
          for (const era of [1, 2, 3]) {
            const result = exchange(atk, def, ratioRoll, 0.999, era);
            for (const value of [result.attackerDamage, result.defenderDamage]) {
              expect(value).toBeGreaterThanOrEqual(0);
              expect(value).toBeLessThanOrEqual(COMBAT_MAX_HIT);
            }
          }
        }
      }
    }
  });

  it('sanitizes non-finite strengths, rolls, eraScale, and cap in computeRatioDamage and limitHit', async () => {
    const { computeRatioDamage, limitHit } = await import('@/domain/combat/combat-damage.queries');
    const res = computeRatioDamage({
      atkStrength: Number.NaN,
      defStrength: Number.POSITIVE_INFINITY,
      ratioRoll: Number.NaN,
      baseRoll: Number.NaN,
      eraScale: Number.NaN,
    });
    expect(Number.isFinite(res.dealt)).toBe(true);
    expect(Number.isFinite(res.taken)).toBe(true);
    expect(limitHit(Number.NaN)).toBe(0);
    expect(limitHit(25, Number.NaN)).toBe(25);
  });
});

describe('#2344 newer units beat the ones they pass', () => {
  it.each([
    ['rifleman', 'knight', 7, 3, 0.85, 1],
    ['knight', 'swordsman', 3, 3, 0.85, 1],
    ['musketeer', 'pikeman', 5, 5, 0.8, 1],
    ['musketeer', 'knight', 5, 5, 0.4, 0.65],
    ['rifleman', 'musketeer', 7, 5, 0.8, 1],
  ] as const)('%s attacking %s wins as often as it should', (attacker, defender, era, defenderEra, min, max) => {
    const { winRate } = measure(duel(attacker, defender, era, 'plains', defenderEra), era);
    expect(winRate).toBeGreaterThanOrEqual(min);
    expect(winRate).toBeLessThanOrEqual(max);
  });
});
