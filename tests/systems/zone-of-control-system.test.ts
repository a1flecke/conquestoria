import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/systems/unit-lifecycle';
import { getMovementRangeDetails } from '@/systems/unit-movement-queries';
import { buildCombatContextForDefender } from '@/systems/combat-context';
import { calculateCombatStrengths } from '@/systems/combat-system';
import {
  createZoneOfControlProbe,
  createCombatAdjacentTileCount,
  getZoneOfControlAt,
  getZoneOfControlKeys,
  isZocEligibleCombatUnit,
} from '@/systems/zone-of-control-system';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('zone of control', () => {
  it('excludes recon, civilians, air, dead units, and based units while accepting ordinary combat units', () => {
    expect(isZocEligibleCombatUnit(createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()))).toBe(true);
    expect(isZocEligibleCombatUnit(createUnit('scout', 'player', { q: 0, r: 0 }, mkC()))).toBe(false);
    expect(isZocEligibleCombatUnit(createUnit('worker', 'player', { q: 0, r: 0 }, mkC()))).toBe(false);
    expect(isZocEligibleCombatUnit(createUnit('biplane', 'player', { q: 0, r: 0 }, mkC()))).toBe(false);
    expect(isZocEligibleCombatUnit({ ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 0 })).toBe(false);
    expect(isZocEligibleCombatUnit({ ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), airBase: { kind: 'city', cityId: 'c1' } })).toBe(false);
  });

  it('finds a hostile same-domain source across the horizontal wrap', () => {
    const state = createNewGame(undefined, 'zoc-wrap', 'small');
    owned(state, 'map').width = 5;
    owned(state, 'map').wrapsHorizontally = true;
    const mover = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'mover' };
    const enemy = { ...createUnit('warrior', 'ai-1', { q: 4, r: 0 }, mkC()), id: 'enemy' };
    state.units = { mover, enemy };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];

    expect(getZoneOfControlAt(state, mover, { q: 0, r: 0 })).toMatchObject({
      limited: true,
      sourceUnitIds: ['enemy'],
    });
  });

  it('does not stop air, recon, or units beside another domain', () => {
    const state = createNewGame(undefined, 'zoc-domain-exemptions', 'small');
    const scout = { ...createUnit('scout', 'player', { q: 4, r: 5 }, mkC()), id: 'scout', movementPointsLeft: 2 };
    const air = { ...createUnit('biplane', 'player', { q: 4, r: 6 }, mkC()), id: 'air', movementPointsLeft: 2 };
    const enemy = { ...createUnit('warrior', 'ai-1', { q: 6, r: 4 }, mkC()), id: 'enemy' };
    state.units = { scout, air, enemy };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];

    expect(getZoneOfControlAt(state, scout, { q: 5, r: 5 }).limited).toBe(false);
    expect(getZoneOfControlAt(state, air, { q: 5, r: 5 }).limited).toBe(false);
    expect(getMovementRangeDetails(state, scout.id).zocLimited).toEqual([]);
  });

  it('#1934: the per-mover probe and key set answer exactly what getZoneOfControlAt answers, on every tile', () => {
    const state = createNewGame(undefined, 'zoc-probe', 'small');
    const at = (id: string, type: Parameters<typeof createUnit>[0], owner: string, q: number, r: number) =>
      ({ ...createUnit(type, owner, { q, r }, mkC()), id });
    state.units = {
      warrior: at('warrior', 'warrior', 'player', 5, 5),
      scout: at('scout', 'scout', 'player', 5, 6),
      galley: at('galley', 'galley', 'player', 3, 5),
      biplane: at('biplane', 'biplane', 'player', 6, 6),
      enemy: at('enemy', 'warrior', 'ai-1', 7, 5),
      enemyArcher: at('enemyArcher', 'archer', 'ai-1', 4, 7),
      enemyScout: at('enemyScout', 'scout', 'ai-1', 6, 3),
      enemyWorker: at('enemyWorker', 'worker', 'ai-1', 8, 6),
      enemyShip: at('enemyShip', 'galley', 'ai-1', 2, 6),
      enemyRider: { ...at('enemyRider', 'warrior', 'ai-1', 2, 6), transportId: 'enemyShip' },
      raider: at('raider', 'warrior', 'barbarian', 8, 3),
      neighbour: at('neighbour', 'warrior', 'ai-2', 3, 3),
    };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];

    let limited = 0;
    for (const moverId of ['warrior', 'scout', 'galley', 'biplane', 'enemy', 'raider']) {
      const mover = state.units[moverId]!;
      const probe = createZoneOfControlProbe(state, mover);
      const keys = getZoneOfControlKeys(state, mover, () => true);
      const keysOfOne = getZoneOfControlKeys(state, mover, source => source.id === 'enemyArcher');
      for (let q = 0; q < 12; q++) {
        for (let r = 0; r < 12; r++) {
          const { limited: expected, sourceUnitIds } = getZoneOfControlAt(state, mover, { q, r });
          expect(probe({ q, r }), `${moverId} at ${q},${r}`).toBe(expected);
          expect(keys.has(`${q},${r}`), `${moverId} at ${q},${r}`).toBe(expected);
          expect(keysOfOne.has(`${q},${r}`), `${moverId} at ${q},${r}`).toBe(sourceUnitIds.includes('enemyArcher'));
          if (expected) limited++;
        }
      }
    }
    expect(limited).toBeGreaterThan(10);
  });

  it('counts occupied adjacent combat tiles rather than units in a stack', () => {
    const state = createNewGame(undefined, 'zoc-adjacency', 'small');
    const defender = { ...createUnit('warrior', 'ai-1', { q: 0, r: 0 }, mkC()), id: 'defender' };
    const attacker = { ...createUnit('warrior', 'player', { q: 1, r: 0 }, mkC()), id: 'attacker' };
    const stacked = { ...createUnit('warrior', 'player', { q: 1, r: 0 }, mkC()), id: 'stacked' };
    const flank = { ...createUnit('archer', 'player', { q: 0, r: 1 }, mkC()), id: 'flank' };
    state.units = { defender, attacker, stacked, flank };

    expect(createCombatAdjacentTileCount(state, defender)('player', attacker.id)).toBe(2);
  });

  it('applies flanking and defensive support once per eligible occupied tile', () => {
    const state = createNewGame(undefined, 'zoc-positioning', 'small');
    const defender = { ...createUnit('warrior', 'ai-1', { q: 5, r: 5 }, mkC()), id: 'defender' };
    const attacker = { ...createUnit('warrior', 'player', { q: 4, r: 5 }, mkC()), id: 'attacker' };
    const attackerStack = { ...createUnit('warrior', 'player', { q: 4, r: 5 }, mkC()), id: 'attacker-stack' };
    const flank = { ...createUnit('archer', 'player', { q: 5, r: 4 }, mkC()), id: 'flank' };
    const support = { ...createUnit('warrior', 'ai-1', { q: 6, r: 5 }, mkC()), id: 'support' };
    const civilian = { ...createUnit('worker', 'ai-1', { q: 6, r: 4 }, mkC()), id: 'civilian' };
    state.units = { defender, attacker, attackerStack, flank, support, civilian };

    const context = buildCombatContextForDefender(state, attacker, defender);
    const baseline = calculateCombatStrengths(attacker, defender, state.map, {});
    const positioned = calculateCombatStrengths(attacker, defender, state.map, context);

    expect(context.attackerPositioningMultiplier).toBeCloseTo(1.2);
    expect(context.defenderPositioningMultiplier).toBeCloseTo(1.1);
    expect(context.attackerPositioningPart?.label).toBe('Flanked +20%');
    expect(context.defenderPositioningPart?.label).toBe('Supported +10%');
    expect(positioned.attackerStrength).toBeCloseTo(baseline.attackerStrength * 1.2);
    expect(positioned.defenderStrength).toBeCloseTo(baseline.defenderStrength * 1.1);
  });

  it('adds one landing penalty and one shore-bombardment bonus for an amphibious assault', () => {
    const state = createNewGame(undefined, 'amphibious-support', 'small');
    const defender = { ...createUnit('warrior', 'ai-1', { q: 5, r: 5 }, mkC()), id: 'defender' };
    const attacker = { ...createUnit('warrior', 'player', { q: 4, r: 5 }, mkC()), id: 'attacker' };
    const shipA = { ...createUnit('frigate', 'player', { q: 5, r: 4 }, mkC()), id: 'frigate-a' };
    const shipB = { ...createUnit('frigate', 'player', { q: 6, r: 5 }, mkC()), id: 'frigate-b' };
    state.units = { defender, attacker, 'frigate-a': shipA, 'frigate-b': shipB };

    const context = buildCombatContextForDefender(state, attacker, defender, { amphibiousAssault: true });

    expect(context.attackerAmphibiousMultiplier).toBeCloseTo(0.55);
    expect(context.attackerAmphibiousParts).toEqual([
      { label: 'Landing -50%', kind: 'mult' },
      { label: 'Shore bombardment +10%', kind: 'mult' },
    ]);
  });

  it('counts no tile beside a defender when owner is eliminated or defender is dead', () => {
    const state = createNewGame(undefined, 'zoc-elim-dead', 'small');
    const defender = { ...createUnit('warrior', 'ai-1', { q: 0, r: 0 }, mkC()), id: 'defender' };
    const attacker = { ...createUnit('warrior', 'player', { q: 1, r: 0 }, mkC()), id: 'attacker' };
    const flank = { ...createUnit('archer', 'player', { q: 0, r: 1 }, mkC()), id: 'flank' };
    state.units = { defender, attacker, flank };

    expect(createCombatAdjacentTileCount(state, { ...defender, health: 0 })('player', attacker.id)).toBe(0);

    const eliminated = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: { ...state.civilizations.player!, isEliminated: true },
      },
    };
    expect(createCombatAdjacentTileCount(eliminated, defender)('player', attacker.id)).toBe(0);
    expect(createCombatAdjacentTileCount(state, { ...defender, transportId: 'ship-1' })('player', attacker.id)).toBe(0);
    expect(createCombatAdjacentTileCount(state, { ...defender, airBase: { kind: 'city', cityId: 'c1' } })('player', attacker.id)).toBe(0);
    expect(createCombatAdjacentTileCount(state, { ...defender, health: Number.NaN })('player', attacker.id)).toBe(0);
    expect(isZocEligibleCombatUnit({ ...attacker, health: Number.POSITIVE_INFINITY })).toBe(false);

    const elimEnemy = {
      ...state,
      civilizations: {
        ...state.civilizations,
        'ai-1': { ...state.civilizations['ai-1']!, isEliminated: true },
      },
    };
    expect(getZoneOfControlAt(elimEnemy, attacker, { q: 1, r: 0 }).limited).toBe(false);
    expect(createZoneOfControlProbe(elimEnemy, attacker)({ q: 1, r: 0 })).toBe(false);
  });
});
