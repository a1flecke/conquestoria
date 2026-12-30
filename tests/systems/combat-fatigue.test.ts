// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { GameState, Unit, UnitType } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { resolveCombat } from '@/domain/combat/combat.queries';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { hasFoughtRecently } from '@/domain/units/healing.queries';
import { computeRatioDamage } from '@/domain/combat/combat-damage.queries';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { healUnitForTurn } from '@/domain/units/healing.turn';
import { renderSelectedUnitInfo } from '@/adapters/ui/selected-unit-info';

const HOME = { q: 0, r: 0 };
const FRONT = { q: 1, r: 0 };
/** `ai-1` keeps a city here: a civilization with no city is eliminated. */
const RIVAL_HOME = { q: 6, r: 6 };

/** A wounded `player` unit in its own city and an `ai-1` unit beside it, with every tech up to `techEra`. */
function siege(techEra: number, health = 40, type: UnitType = 'warrior') {
  const base = createNewGame(undefined, 'fatigue', 'small');
  const counters = { nextUnitId: 100, nextCityId: 100, nextCampId: 100, nextQuestId: 100 };
  const tiles = { ...base.map.tiles };
  for (const position of [HOME, FRONT]) {
    tiles[hexKey(position)] = { ...tiles[hexKey(position)]!, terrain: 'plains', owner: null, wonder: null };
  }
  tiles[hexKey(HOME)] = { ...tiles[hexKey(HOME)]!, owner: 'player' };
  const map = { ...base.map, tiles, rivers: [] };
  const city = { ...foundCity('player', HOME, map, counters), buildings: [] };
  const rivalCity = { ...foundCity('ai-1', RIVAL_HOME, map, counters), buildings: [] };
  const defender: Unit = { ...createUnit(type, 'player', HOME, counters), id: 'defender', health };
  const attacker: Unit = { ...createUnit(type, 'ai-1', FRONT, counters), id: 'attacker', health };
  const completed = TECH_TREE.filter(tech => tech.era <= techEra).map(tech => tech.id);
  const civilizations = {
    ...base.civilizations,
    player: { ...base.civilizations.player!, cities: [city.id], units: ['defender'], techState: { ...base.civilizations.player!.techState, completed } },
    'ai-1': { ...base.civilizations['ai-1']!, cities: [rivalCity.id], units: ['attacker'], techState: { ...base.civilizations['ai-1']!.techState, completed } },
  };
  const state: GameState = { ...base, map, civilizations, cities: { [city.id]: city, [rivalCity.id]: rivalCity }, units: { defender, attacker } };
  return { state, defender, attacker };
}

const gained = (state: GameState, unit: Unit) => healUnitForTurn(state, unit).health - unit.health;

describe('#2343 units that fought recently heal at half speed', () => {
  it('halves a full-tech city heal from 33 to 17 or less', () => {
    const { state, defender } = siege(13);
    expect(gained(state, defender)).toBe(33);
    expect(gained(state, { ...defender, lastCombatTurn: state.turn })).toBeLessThanOrEqual(17);
    expect(gained(state, { ...defender, lastCombatTurn: state.turn - 1 })).toBeLessThanOrEqual(17);
    expect(gained(state, { ...defender, lastCombatTurn: state.turn - 2 })).toBe(33);
  });

  it('stamps both sides of a resolved fight', () => {
    const { state, attacker, defender } = siege(1, 100);
    const result = resolveCombat(attacker, defender, state.map, 7, undefined, 1, state);
    const after = applyCombatOutcomeToState(state, result, 7).state;
    expect(after.units.attacker?.lastCombatTurn).toBe(state.turn);
    expect(after.units.defender?.lastCombatTurn).toBe(state.turn);
  });

  it.each(['player', 'ai-1'])('slows attacker and defender alike when %s is the hot-seat player ending the round', seat => {
    const { state, attacker, defender } = siege(5, 100);
    const result = resolveCombat(attacker, defender, state.map, 7, undefined, 5, state);
    const fought = applyCombatOutcomeToState({ ...state, currentPlayer: seat }, result, 7).state;
    for (const id of ['attacker', 'defender']) {
      expect(hasFoughtRecently(fought.units[id]!, fought.turn)).toBe(true);
    }
    const next = processTurn(fought, new EventBus());
    for (const id of ['attacker', 'defender']) {
      expect(hasFoughtRecently(next.units[id]!, next.turn)).toBe(true);
      expect(hasFoughtRecently(next.units[id]!, next.turn + 1)).toBe(false);
    }
  });

  it.each([1, 5, 9, 11])('lets an equal attacker make net progress on a city defender in era %i', era => {
    const { state, defender } = siege(era);
    const eraScale = era <= 1 ? 1.5 : era === 2 ? 1.2 : 1;
    const averageHit = computeRatioDamage({ atkStrength: 1, defStrength: 1, ratioRoll: 0.5, baseRoll: 0.5, eraScale }).dealt;
    expect(averageHit).toBeGreaterThan(gained(state, { ...defender, lastCombatTurn: state.turn }));
  });

  it('shows the health the unit will actually gain', () => {
    const { state, defender } = siege(13);
    const fought = { ...defender, lastCombatTurn: state.turn };
    const world: GameState = { ...state, units: { ...state.units, defender: fought } };
    const container = document.createElement('div');
    renderSelectedUnitInfo(container, world, 'defender', {} as never);
    const expected = processTurn(world, new EventBus()).units.defender!.health - fought.health;
    expect(container.textContent).toContain(`Recovering slowly: fought recently · +${expected} HP next turn`);
  });

  it('says nothing for a unit that has not fought recently', () => {
    const { state } = siege(13);
    const container = document.createElement('div');
    renderSelectedUnitInfo(container, state, 'defender', {} as never);
    expect(container.textContent).not.toContain('Recovering slowly');
  });

  it('plays a turn from a save that has no fight record, healing in full', () => {
    const { state, defender } = siege(13);
    const loaded = JSON.parse(JSON.stringify(state)) as GameState;
    expect(loaded.units.defender).not.toHaveProperty('lastCombatTurn');
    expect(processTurn(loaded, new EventBus()).units.defender!.health).toBe(defender.health + 33);
  });

  it('rejects future lastCombatTurn and non-finite health or turn in unit-healing helpers', async () => {
    const { healUnit, markUnitsFought, restUnit } = await import('@/domain/units/healing.commands');
    expect(hasFoughtRecently({ lastCombatTurn: 15 }, 10)).toBe(false);
    expect(hasFoughtRecently({ lastCombatTurn: Number.NaN }, 10)).toBe(false);

    const { defender } = siege(1);
    const nanUnit = { ...defender, health: Number.NaN };
    expect(healUnit(nanUnit, true, true)).toBe(nanUnit);
    expect(restUnit(nanUnit)).toBe(nanUnit);
    const units = { defender };
    expect(markUnitsFought(units, ['defender'], Number.NaN)).toBe(units);
  });
});
