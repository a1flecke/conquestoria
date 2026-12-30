import { describe, expect, it } from 'vitest';
import type { PromotionId } from '@/core/types/combat';
import type { GameState, Unit, UnitType } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { migrateSaveToCurrent } from '@/engine/persistence/save-migrations';
import { hexKey } from '@/kernel/hex-utils';
import { buildCombatContextForDefender, buildObservedCombatContext } from '@/domain/combat/combat-context.queries';
import { getCityBombardmentRawDamage } from '@/domain/combat/city-bombardment.commands';
import { chooseAiPromotion, getPendingPromotionCount, getPromotionStrength } from '@/domain/units/promotions.queries';
import { applyUnitPromotion } from '@/domain/units/promotions.commands';
import { loadUnitOntoTransport } from '@/domain/units/transport.commands';
import { healUnitForTurn } from '@/domain/units/healing.turn';
import { createUnit } from '@/domain/units/unit-creation.commands';

const counters = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });
function unit(type: UnitType, owner: string, id: string, extra: Partial<Unit> = {}): Unit {
  return { ...createUnit(type, owner, { q: 0, r: 0 }, counters()), id, ...extra };
}
function world(units: Unit[]): GameState {
  const base = createNewGame(undefined, 'promotions', 'small');
  return { ...base, currentPlayer: 'player', cities: {}, units: Object.fromEntries(units.map(u => [u.id, u])) };
}
const calm = { foeHealth: 100, battleTerrain: 'plains', foeInEnemyCity: false };
const strength = (promotions: PromotionId[], role: 'attacker' | 'defender', over = {}) =>
  getPromotionStrength(role, { ...calm, ...over, promotions })?.multiplier ?? 1;

describe('#2346 promotion effects', () => {
  it.each([
    ['vanguard', 'attacker', {}, 'defender', {}],
    ['guardian', 'defender', {}, 'attacker', {}],
    ['pathfinder', 'attacker', { battleTerrain: 'forest' }, 'attacker', {}],
    ['siegebreaker', 'attacker', { foeInEnemyCity: true }, 'attacker', {}],
    ['hunter', 'attacker', { foeHealth: 59 }, 'attacker', { foeHealth: 60 }],
  ] as const)('%s applies only in its situation', (id, onRole, on, offRole, off) => {
    expect(strength([id], onRole, on)).toBeCloseTo(1.1);
    expect(strength([id], offRole, off)).toBe(1);
  });

  it('stops three matching promotions at +20%', () => {
    expect(strength(['vanguard', 'hunter', 'pathfinder'], 'attacker', { foeHealth: 10, battleTerrain: 'hills' })).toBeCloseTo(1.2);
  });

  it('adds 10% to city damage for Siegebreaker', () => {
    const plain = unit('catapult', 'player', 'a');
    expect(getCityBombardmentRawDamage({ ...plain, promotions: ['siegebreaker'] }))
      .toBe(Math.round(getCityBombardmentRawDamage(plain) * 1.1));
  });

  it('lets a Field Medic heal 5 more, before the recent-combat slowdown', () => {
    const state = world([]);
    const wounded = unit('warrior', 'player', 'w', { health: 40, isResting: true });
    const heal = (u: Unit) => healUnitForTurn(state, u).health - u.health;
    expect(heal({ ...wounded, promotions: ['medic'] }) - heal(wounded)).toBe(5);
    const tired = { ...wounded, lastCombatTurn: state.turn };
    expect(heal({ ...tired, promotions: ['medic'] })).toBe(Math.round((heal(wounded) + 5) * 0.5));
  });
});

describe('#2346 choosing', () => {
  const ranked = (extra: Partial<Unit> = {}) => unit('swordsman', 'player', 'u', { experience: 50, ...extra });

  it('owes an older Elite unit three choices, one per rank, and none to others', () => {
    const state = world([ranked()]);
    expect(getPendingPromotionCount(state, ranked())).toBe(3);
    expect(getPendingPromotionCount(state, ranked({ experience: 9 }))).toBe(0);
    expect(getPendingPromotionCount(state, ranked({ owner: 'barbarian' }))).toBe(0);
    expect(getPendingPromotionCount(state, unit('settler', 'player', 's', { experience: 50 }))).toBe(0);
  });

  it('records a choice once and refuses the rest with a reason', () => {
    const state = world([ranked({ experience: 10 })]);
    const first = applyUnitPromotion(state, 'u', 'vanguard');
    if (!first.ok) throw new Error(first.reason);
    expect(first.state.units.u!.promotions).toEqual(['vanguard']);
    expect(first.state.units.u!.hasActed).toBe(false);
    expect(applyUnitPromotion(first.state, 'u', 'vanguard')).toEqual({ ok: false, reason: 'already-taken' });
    expect(applyUnitPromotion(first.state, 'u', 'hunter')).toEqual({ ok: false, reason: 'none-waiting' });
    expect(applyUnitPromotion(state, 'u', 'vanguard', 'ai-1')).toEqual({ ok: false, reason: 'not-owner' });
    expect(applyUnitPromotion(state, 'u', 'flying' as PromotionId)).toEqual({ ok: false, reason: 'unknown-promotion' });
    expect(applyUnitPromotion(state, 'nobody', 'vanguard')).toEqual({ ok: false, reason: 'unknown-unit' });
  });

  it.each([
    ['catapult', false, 'siegebreaker'], ['pikeman', false, 'guardian'], ['swordsman', true, 'guardian'],
    ['knight', false, 'vanguard'], ['swordsman', false, 'vanguard'],
  ] as const)('the AI gives a %s (in own city: %s) %s', (type, inCity, expected) => {
    expect(chooseAiPromotion(unit(type, 'ai-1', 'a', { experience: 10 }), inCity)).toBe(expected);
  });

  it('keeps promotions aboard a ship', () => {
    const coast = { q: 1, r: 0 };
    const base = world([ranked({ promotions: ['guardian'] }), unit('transport', 'player', 'ship', { position: coast })]);
    const tiles = { ...base.map.tiles };
    tiles[hexKey({ q: 0, r: 0 })] = { ...tiles[hexKey({ q: 0, r: 0 })]!, terrain: 'plains' };
    tiles[hexKey(coast)] = { ...tiles[hexKey(coast)]!, terrain: 'coast' };
    const loaded = loadUnitOntoTransport({ ...base, map: { ...base.map, tiles } }, 'u', 'ship');
    expect(loaded.ok).toBe(true);
    expect(loaded.state.units.u).toMatchObject({ transportId: 'ship', promotions: ['guardian'] });
  });

  it('keeps promotions through a save and load', () => {
    const state = world([ranked({ promotions: ['guardian'] })]);
    expect(migrateSaveToCurrent(JSON.parse(JSON.stringify(state))).units.u!.promotions).toEqual(['guardian']);
  });
});

describe('#2346 forecasts keep promotions private', () => {
  function fight() {
    const attacker = unit('swordsman', 'player', 'mine', { promotions: ['vanguard'] });
    const defender = unit('swordsman', 'ai-1', 'theirs', { position: { q: 1, r: 0 }, promotions: ['guardian'] });
    const base = world([attacker, defender]);
    const key = hexKey(defender.position);
    const state = { ...base, map: { ...base.map, tiles: { ...base.map.tiles, [key]: { ...base.map.tiles[key]!, terrain: 'plains' as const } } } };
    return { state, attacker, defender };
  }
  const keys = (facts: readonly { label: string }[] | undefined) => (facts ?? []).map(f => f.label).join();

  it('applies both sides in a real fight', () => {
    const { state, attacker, defender } = fight();
    const context = buildCombatContextForDefender(state, attacker, defender);
    expect(keys(context.attackerModifiers?.facts)).toContain('Vanguard');
    expect(keys(context.defenderModifiers?.facts)).toContain('Guardian');
  });

  it("never shows or counts the enemy's promotions", () => {
    const { state, attacker, defender } = fight();
    for (const viewer of ['player', 'ai-1']) {
      const context = buildObservedCombatContext(state, viewer, attacker, defender);
      const hidden = viewer === 'player' ? context.defenderModifiers : context.attackerModifiers;
      expect(keys(hidden?.facts)).not.toMatch(/Vanguard|Guardian/);
      expect(hidden?.mult).toBe(1);
    }
  });

  it('returns 0 pending promotions for dead units or eliminated owners and deduplicates duplicate promotion IDs', () => {
    const veteran = unit('swordsman', 'player', 'vet', { experience: 50 });
    expect(getPendingPromotionCount({ civilizations: { player: { isEliminated: false } } }, { ...veteran, health: 0 })).toBe(0);
    expect(getPendingPromotionCount({ civilizations: { player: { isEliminated: true } } }, veteran)).toBe(0);

    const dupStrength = getPromotionStrength('attacker', {
      promotions: ['vanguard', 'vanguard'],
      foeHealth: 100,
      foeInEnemyCity: false,
    });
    expect(dupStrength?.multiplier).toBeCloseTo(1.1);

    expect(getPendingPromotionCount({ civilizations: { player: { isEliminated: false } } }, { ...veteran, health: Number.NaN })).toBe(0);
    expect(getPromotionStrength('attacker', {
      promotions: ['hunter'],
      foeHealth: Number.NaN,
      foeInEnemyCity: false,
    })).toBeUndefined();
  });

  it('skips dead or non-finite-health units in applyAiPromotions', async () => {
    const { applyAiPromotions } = await import('@/domain/units/promotions.commands');
    const deadVet = unit('swordsman', 'ai-1', 'dead-vet', { experience: 50, health: 0 });
    const nanVet = unit('swordsman', 'ai-1', 'nan-vet', { experience: 50, health: Number.NaN });
    const state = world([deadVet, nanVet]);
    const next = applyAiPromotions(state, 'ai-1');
    expect(next.units['dead-vet']!.promotions ?? []).toEqual([]);
    expect(next.units['nan-vet']!.promotions ?? []).toEqual([]);
  });
});
