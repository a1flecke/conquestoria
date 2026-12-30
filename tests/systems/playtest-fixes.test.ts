import type { Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { healUnit, restUnit } from '@/domain/units/healing.commands';
import { canHeal, HEAL_IN_CITY, HEAL_IN_TERRITORY, HEAL_PASSIVE, HEAL_RESTING } from '@/domain/units/healing.queries';
import { getRestActionAvailability } from '@/domain/units/rest.queries';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { resetUnitTurn } from '@/domain/units/unit-reset.turn';
import { getUnmovedUnits } from '@/domain/units/order-state.queries';
import { resolveCombat } from '@/domain/combat/combat.queries';
import { buildCouncilAgenda } from '@/systems/council-system';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import type { GameMap, HexTile } from '@/core/types';
import type { NotificationEntry } from '@/core/notification-log';
import { owned } from '../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

// --- Combat balance helpers ---
const makePlainsTile = (q: number, r: number): Draft<HexTile> => ({
  coord: { q, r }, terrain: 'plains', elevation: 'flat' as any,
  resource: null, improvement: 'none', improvementTurnsLeft: 0,
  owner: null, hasRiver: false, wonder: null,
});

const makeMap = (): Draft<GameMap> => ({
  width: 10, height: 10, wrapsHorizontally: false, rivers: [],
  tiles: { '1,0': makePlainsTile(1, 0) },
});

// --- Healing tests (#15) ---

describe('unit healing (#15)', () => {

  it('canHeal returns false at full health', () => {
    const u = createUnit('warrior', 'player', { q: 0, r: 0 }, mkC());
    expect(u.health).toBe(100);
    expect(canHeal(u)).toBe(false);
  });

  it('canHeal returns true when damaged', () => {
    const u = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 70 };
    expect(canHeal(u)).toBe(true);
  });

  it('passive heal when idle (no move, no act)', () => {
    const u = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 60 };
    const healed = healUnit(u, false, false);
    expect(healed.health).toBe(60 + HEAL_PASSIVE);
  });

  it('resting heal is higher than passive', () => {
    const u = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 50, isResting: true };
    const healed = healUnit(u, false, false);
    expect(healed.health).toBe(50 + HEAL_RESTING);
    expect(HEAL_RESTING).toBeGreaterThan(HEAL_PASSIVE);
  });

  it('city heal is highest', () => {
    const u = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 50 };
    const healed = healUnit(u, true, false);
    expect(healed.health).toBe(50 + HEAL_IN_CITY);
    expect(HEAL_IN_CITY).toBeGreaterThan(HEAL_RESTING);
  });

  it('territory heal when in friendly territory but not city', () => {
    const u = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 60 };
    const healed = healUnit(u, false, true);
    expect(healed.health).toBe(60 + HEAL_IN_TERRITORY);
  });

  it('no heal when moved and not resting', () => {
    const u = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 60, hasMoved: true };
    const healed = healUnit(u, false, false);
    expect(healed.health).toBe(60); // no change
  });

  it('heal caps at 100', () => {
    const u = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 98 };
    const healed = healUnit(u, true, false);
    expect(healed.health).toBe(100);
  });

  it('restUnit sets isResting and blocks movement', () => {
    const u = createUnit('warrior', 'player', { q: 0, r: 0 }, mkC());
    const resting = restUnit(u);
    expect(resting.isResting).toBe(true);
    expect(resting.hasActed).toBe(true);
    expect(resting.movementPointsLeft).toBe(0);
  });

  it('resetUnitTurn clears isResting', () => {
    const u = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), isResting: true };
    const reset = resetUnitTurn(u);
    expect(reset.isResting).toBe(false);
  });

  it('worker can also rest (gets hurt by illness)', () => {
    const u = { ...createUnit('worker', 'player', { q: 0, r: 0 }, mkC()), health: 60 };
    const resting = restUnit(u);
    expect(resting.isResting).toBe(true);
  });
});

// --- Rest action availability (#544 "Rest UX": unsupported units cannot rest) ---

describe('rest action availability (#544 Rest UX)', () => {
  const woundedFresh = () => ({ ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 60 });

  it('a wounded fresh unit with full supply can rest', () => {
    expect(getRestActionAvailability({
      ...woundedFresh(),
      landSupply: { state: 'full', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 },
    })).toEqual({ available: true });
  });

  it('a wounded fresh unit with no land-supply record can rest (civilians, naval and air never carry one)', () => {
    expect(getRestActionAvailability(woundedFresh())).toEqual({ available: true });
  });

  it.each(['stable-unsupported', 'grace', 'degraded', 'severe'] as const)(
    'a wounded fresh unit at %s cannot rest and is told why',
    state => {
      const availability = getRestActionAvailability({
        ...woundedFresh(),
        landSupply: { state, hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 },
      });
      expect(availability.available).toBe(false);
      expect(availability.reason).toBe('Cannot recover while unsupported — restore supply first.');
    },
  );

  it('full health, moved, acted and zero-movement units are unavailable with no reason (plain hide cases)', () => {
    for (const overrides of [{ health: 100 }, { hasMoved: true }, { hasActed: true }, { movementPointsLeft: 0 }]) {
      expect(getRestActionAvailability({ ...woundedFresh(), ...overrides })).toEqual({ available: false });
    }
  });
});

// --- Stone Age combat balance tests (#14) ---

describe('stone age combat balance (#14)', () => {

  it('stone age warrior vs warrior resolves in 2-4 hits on average', () => {
    let totalHitsToKill = 0;
    const trials = 30;

    for (let i = 0; i < trials; i++) {
      const attacker = createUnit('warrior', 'player', { q: 0, r: 0 }, mkC());
      const defender = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC());
      let hp = 100;
      let hits = 0;
      while (hp > 0 && hits < 10) {
        const result = resolveCombat(
          { ...attacker, health: 100 },
          { ...defender, health: hp },
          makeMap(),
          i * 1000 + hits,
          undefined,
          0, // Stone Age era
        );
        hp -= result.defenderDamage;
        hits++;
      }
      totalHitsToKill += hits;
    }

    const avgHits = totalHitsToKill / trials;
    expect(avgHits).toBeGreaterThanOrEqual(2);
    expect(avgHits).toBeLessThanOrEqual(4);
  });

  it('stone age combat deals more damage than later eras (same seed)', () => {
    const attacker = createUnit('warrior', 'player', { q: 0, r: 0 }, mkC());
    const defender = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC());
    const stoneResult = resolveCombat(attacker, defender, makeMap(), 42, undefined, 0);
    const ironResult = resolveCombat(attacker, defender, makeMap(), 42, undefined, 3);
    expect(stoneResult.defenderDamage).toBeGreaterThan(ironResult.defenderDamage);
  });

  it('default era (undefined) uses normal scale', () => {
    const attacker = createUnit('warrior', 'player', { q: 0, r: 0 }, mkC());
    const defender = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC());
    const defaultResult = resolveCombat(attacker, defender, makeMap(), 42);
    const era3Result = resolveCombat(attacker, defender, makeMap(), 42, undefined, 3);
    expect(defaultResult.defenderDamage).toBe(era3Result.defenderDamage);
  });
});

// --- Unit cycling tests (#25) ---

describe('unit cycling (#25)', () => {

  it('getUnmovedUnits returns units that have not moved or acted', () => {
    const c = mkC();
    const u1 = createUnit('warrior', 'player', { q: 0, r: 0 }, c);
    const u2 = { ...createUnit('archer', 'player', { q: 1, r: 0 }, c), hasMoved: true };
    const u3 = { ...createUnit('scout', 'player', { q: 2, r: 0 }, c), hasActed: true };
    const units = { [u1.id]: u1, [u2.id]: u2, [u3.id]: u3 };
    const unmoved = getUnmovedUnits(units, 'player');
    expect(unmoved).toHaveLength(1);
    expect(fixtureValue(unmoved[0]).id).toBe(u1.id);
  });

  it('getUnmovedUnits excludes other players', () => {
    const c = mkC();
    const u1 = createUnit('warrior', 'player', { q: 0, r: 0 }, c);
    const u2 = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, c);
    const units = { [u1.id]: u1, [u2.id]: u2 };
    const unmoved = getUnmovedUnits(units, 'player');
    expect(unmoved).toHaveLength(1);
    expect(fixtureValue(unmoved[0]).owner).toBe('player');
  });

  it('getUnmovedUnits returns empty when all have moved', () => {
    const c = mkC();
    const u1 = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, c), hasMoved: true };
    const u2 = { ...createUnit('archer', 'player', { q: 1, r: 0 }, c), hasActed: true };
    const units = { [u1.id]: u1, [u2.id]: u2 };
    expect(getUnmovedUnits(units, 'player')).toHaveLength(0);
  });
});

// --- Notification type tests (#20) ---

describe('notification queue (#20)', () => {
  it('NotificationEntry type has required fields', () => {
    const entry: NotificationEntry = { id: 'notification-1', message: 'test', type: 'info', turn: 1, read: false };
    expect(entry.message).toBe('test');
    expect(entry.type).toBe('info');
    expect(entry.turn).toBe(1);
  });

  it('NotificationEntry accepts all type values', () => {
    const info: NotificationEntry = { id: 'notification-1', message: 'a', type: 'info', turn: 1, read: false };
    const success: NotificationEntry = { id: 'notification-2', message: 'b', type: 'success', turn: 2, read: false };
    const warning: NotificationEntry = { id: 'notification-3', message: 'c', type: 'warning', turn: 3, read: false };
    expect(info.type).toBe('info');
    expect(success.type).toBe('success');
    expect(warning.type).toBe('warning');
  });
});

describe('slice 2 council guidance', () => {
  it('does not strand a starving city without an obvious food recommendation', () => {
    const state = createNewGame({
      civType: 'generic',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Hungry City',
      seed: 'hungry-city',
    });
    const settlerId = fixtureValue(state.civilizations.player).units.find(id => state.units[id]?.type === 'settler');
    const settler = settlerId ? state.units[settlerId] : undefined;
    if (!settler) throw new Error('fixture game has no settler');

    const city = foundCity('player', settler.position, state.map, mkC());
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);

    owned(state.cities, city.id).food = 0;
    owned(state.cities, city.id).population = 4;
    owned(state.cities, city.id).buildings = [];
    for (const coord of fixtureValue(state.cities[city.id]).ownedTiles) {
      const key = `${coord.q},${coord.r}`;
      if (state.map.tiles[key]) {
        owned(state, 'map').tiles[key]!.terrain = 'desert';
        owned(state, 'map').tiles[key]!.improvement = 'none';
        owned(state, 'map').tiles[key]!.improvementTurnsLeft = 0;
      }
    }

    const council = buildCouncilAgenda(state, 'player');
    const serialized = JSON.stringify(council).toLowerCase();

    expect(serialized).toContain('food');
  });
});

describe('slice 4 council wonder guidance', () => {
  it('keeps to-win guidance actionable instead of recommending impossible wonder shells', () => {
    const state = createNewGame('egypt', 'slice-4-council-guidance');
    let cityId = fixtureValue(state.civilizations.player).cities[0];
    if (!cityId) {
      const settler = fixtureValue(state.civilizations.player).units
        .map(id => state.units[id])
        .find(unit => unit?.type === 'settler');
      if (settler) {
        const city = foundCity('player', settler.position, state.map, mkC());
        state.cities[city.id] = city;
        owned(state.civilizations, 'player').cities.push(city.id);
        cityId = city.id;
      }
    }
    const city = cityId ? state.cities[cityId] : undefined;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['gathering', 'philosophy', 'sacred-sites'];
    if (city) {
      for (const coord of city.ownedTiles) {
        const key = `${coord.q},${coord.r}`;
        if (state.map.tiles[key]) {
          owned(state, 'map').tiles[key]!.resource = 'stone';
          owned(state, 'map').tiles[key]!.improvement = 'quarry';
        }
      }
    }

    const council = buildCouncilAgenda(state, 'player');
    const wonderCards = council.toWin.filter(card => card.cardType === 'wonder');

    expect(wonderCards.some(card => card.title.includes('World Archive'))).toBe(false);
    expect(wonderCards.some(card => card.title.includes('Oracle of Delphi'))).toBe(true);
  });
});
