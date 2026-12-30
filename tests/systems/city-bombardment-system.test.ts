import { workingStateOf, type WorkingState } from '@/core/working-state';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { GameState, UnitType } from '@/core/types';
import { canUnitBombardCity, previewUnitCityBombardment, resolveUnitCityBombardment } from '@/domain/combat/city-bombardment.commands';
import { CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN } from '@/domain/combat/city-siege.queries';
import {
  CITY_SIEGE_ROLE_MULTIPLIER,
  describeCitySiegeRole,
  getCitySiegeRoleMultiplier,
  UNIT_DEFINITIONS,
} from '@/domain/roster/unit-definitions.catalog';
import { UNIT_DESCRIPTIONS } from '@/domain/roster/unit-descriptions.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';

function makeState(options: {
  attackerType?: UnitType;
  attackerPos?: { q: number; r: number };
  cityBuildings?: string[];
  cityHp?: number;
  garrison?: boolean;
} = {}): WorkingState {
  const state = {
    turn: 30,
    map: { width: 8, height: 8, wrapsHorizontally: false, tiles: {} },
    cities: {
      port: {
        id: 'port', name: 'Port', owner: 'player', position: { q: 0, r: 0 },
        population: 4, food: 0, foodNeeded: 15, buildings: options.cityBuildings ?? ['coastal_battery'],
        productionQueue: [], productionProgress: 0, ownedTiles: [], workedTiles: [], focus: 'balanced',
        maturity: 'city', unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, hp: options.cityHp ?? 100,
      },
    },
    units: {
      cruiser: {
        id: 'cruiser', type: options.attackerType ?? 'missile_cruiser', owner: 'ai-1',
        position: options.attackerPos ?? { q: 1, r: 0 },
        movementPointsLeft: 4, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      },
    },
    civilizations: {
      player: { id: 'player', cities: ['port'], units: [], gold: 100, techState: { completed: [] } },
      'ai-1': {
        id: 'ai-1', cities: [], units: ['cruiser'], gold: 100, techState: { completed: [] },
        diplomacy: { atWarWith: ['player'] },
      },
    },
  } as unknown as GameState;

  if (options.garrison) {
    (state.units as Record<string, unknown>).guard = {
      id: 'guard', type: 'spearman', owner: 'player', position: { q: 0, r: 0 },
      movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    owned(state.civilizations, 'player').units = ['guard'];
  }
  return workingStateOf(state);
}

describe('resolveUnitCityBombardment', () => {
  it('uses the naval defense result for Battery counterfire, consumes the ship, and leaves the city capturable', () => {
    const result = resolveUnitCityBombardment(makeState(), {
      attackerUnitId: 'cruiser', cityId: 'port', source: 'ai',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fixtureValue(result.state.cities.port).hp).toBe(80);
    expect(fixtureValue(result.state.units.cruiser).health).toBe(96);
    expect(fixtureValue(result.state.units.cruiser).hasActed).toBe(true);
    expect(fixtureValue(result.state.units.cruiser).movementPointsLeft).toBe(0);
    expect(result.batteryEvent).toMatchObject({ recipientCivId: 'player', damage: 4, source: 'ai' });
    // #974: the event carries the firing domain -- 'city:naval-bombarded' became a lie once
    // land and air units could bombard.
    expect(result.cityEvent).toEqual({
      cityId: 'port', recipientCivId: 'player', source: 'ai', hpLost: 20, domain: 'naval',
    });
  });

  // #974: a city already floored at 1 HP cannot be damaged further. Returning `no-damage`
  // rather than succeeding-for-zero is what stops the action burning the unit's turn; the
  // caller surfaces the reason instead.
  it('refuses rather than burning a turn when the city is already at its 1 HP floor', () => {
    const result = resolveUnitCityBombardment(makeState({ cityHp: 1 }), {
      attackerUnitId: 'cruiser', cityId: 'port', source: 'player',
    });

    expect(result).toMatchObject({ ok: false, reason: 'no-damage' });
    expect(fixtureValue(result.state.units.cruiser).hasActed).toBe(false);
  });

  it('never destroys a city, flooring it at 1 HP instead', () => {
    const result = resolveUnitCityBombardment(makeState({ cityHp: 3 }), {
      attackerUnitId: 'cruiser', cityId: 'port', source: 'player',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fixtureValue(result.state.cities.port).hp).toBe(1);
  });

  // The per-turn cap exists because friendly stacking is uncapped: without it a stack of
  // cheap units would floor any city in one turn. It applies to every domain, so a fleet
  // is bounded exactly like a siege line.
  describe('#974 per-city per-turn cap', () => {
    it('records damage dealt so a second attacker the same turn is capped', () => {
      const first = resolveUnitCityBombardment(makeState(), {
        attackerUnitId: 'cruiser', cityId: 'port', source: 'player',
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(fixtureValue(first.state.cities.port).bombardment).toEqual({ turn: 30, hpLostThisTurn: 20 });
      expect(first.hpLost).toBe(CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN);

      const second = resolveUnitCityBombardment(
        {
          ...first.state,
          units: {
            ...first.state.units,
            cruiser: { ...fixtureValue(first.state.units.cruiser), hasActed: false, movementPointsLeft: 4 },
          },
        },
        { attackerUnitId: 'cruiser', cityId: 'port', source: 'player' },
      );

      expect(second).toMatchObject({ ok: false, reason: 'no-damage' });
    });

    it('resets the tally on a new turn', () => {
      const first = resolveUnitCityBombardment(makeState(), {
        attackerUnitId: 'cruiser', cityId: 'port', source: 'player',
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      const nextTurn = {
        ...first.state,
        turn: 31,
        units: {
          ...first.state.units,
          cruiser: { ...fixtureValue(first.state.units.cruiser), hasActed: false, movementPointsLeft: 4 },
        },
      };
      const again = resolveUnitCityBombardment(nextTurn, {
        attackerUnitId: 'cruiser', cityId: 'port', source: 'player',
      });

      expect(again.ok).toBe(true);
      if (!again.ok) return;
      // The tally starts fresh rather than carrying turn 30's 20 forward. The shot itself is
      // slightly weaker than turn 30's because the ship took Battery counter-fire and damage
      // scales with health -- so this asserts the reset, not a hardcoded number.
      expect(fixtureValue(again.state.cities.port).bombardment).toEqual({ turn: 31, hpLostThisTurn: again.hpLost });
      expect(again.hpLost).toBeGreaterThan(0);
    });
  });

  describe('#974 land bombardment', () => {
    it('lets a land siege unit bombard a city it could never previously touch from range', () => {
      const result = resolveUnitCityBombardment(
        makeState({ attackerType: 'catapult', attackerPos: { q: 2, r: 0 }, cityBuildings: [] }),
        { attackerUnitId: 'cruiser', cityId: 'port', source: 'player' },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.hpLost).toBe(16); // strength 20 * 0.4 * 2 (siege role, #2339), unwalled
      expect(result.cityEvent?.domain).toBe('land');
    });

    it('fires through a garrison at half effect, rather than being blocked outright', () => {
      const undefended = resolveUnitCityBombardment(
        makeState({ attackerType: 'catapult', attackerPos: { q: 2, r: 0 }, cityBuildings: [] }),
        { attackerUnitId: 'cruiser', cityId: 'port', source: 'player' },
      );
      const defended = resolveUnitCityBombardment(
        makeState({ attackerType: 'catapult', attackerPos: { q: 2, r: 0 }, cityBuildings: [], garrison: true }),
        { attackerUnitId: 'cruiser', cityId: 'port', source: 'player' },
      );

      expect(undefended.ok && defended.ok).toBe(true);
      if (!undefended.ok || !defended.ok) return;
      expect(defended.hpLost).toBe(Math.floor(undefended.hpLost * 0.5));
    });
  });

  // Standing off at range is safe; standing next to a walled city is not. That asymmetry is
  // what makes a slow, longer-ranged siege unit worth its cost.
  describe('#974 counter-fire is adjacency-only', () => {
    it('returns fire on a bombardier standing next to a walled city', () => {
      const result = resolveUnitCityBombardment(
        makeState({ attackerType: 'catapult', attackerPos: { q: 1, r: 0 }, cityBuildings: ['walls'] }),
        { attackerUnitId: 'cruiser', cityId: 'port', source: 'player' },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.counterFireDamage).toBeGreaterThan(0);
    });

    it('does not reach a bombardier standing off at range', () => {
      const result = resolveUnitCityBombardment(
        makeState({ attackerType: 'catapult', attackerPos: { q: 2, r: 0 }, cityBuildings: ['walls'] }),
        { attackerUnitId: 'cruiser', cityId: 'port', source: 'player' },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.counterFireDamage).toBe(0);
    });

    it('does not return fire from an unwalled city at any range', () => {
      const result = resolveUnitCityBombardment(
        makeState({ attackerType: 'catapult', attackerPos: { q: 1, r: 0 }, cityBuildings: [] }),
        { attackerUnitId: 'cruiser', cityId: 'port', source: 'player' },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.counterFireDamage).toBe(0);
    });
  });

  // Ranged units must not be able to farm veterancy safely by shelling a city.
  it('awards no experience for bombardment', () => {
    const result = resolveUnitCityBombardment(makeState(), {
      attackerUnitId: 'cruiser', cityId: 'port', source: 'player',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fixtureValue(result.state.units.cruiser).experience).toBe(0);
  });

  // #1198: the same carrier shape through the bombardment executor's own counter-fire kill.
  it('a carrier killed by counter-fire takes its based aircraft with it (#1198)', () => {
    const state = makeState({ attackerType: 'carrier', cityBuildings: ['walls'] });
    state.units.cruiser = { ...fixtureValue(state.units.cruiser), health: 1 };
    (state.units as Record<string, unknown>).jet = {
      id: 'jet', type: 'biplane', owner: 'ai-1', position: { q: 1, r: 0 },
      movementPointsLeft: 0, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      airBase: { kind: 'carrier', unitId: 'cruiser' },
    };
    owned(state.civilizations, 'ai-1').units = ['cruiser', 'jet'];

    const result = resolveUnitCityBombardment(state, { attackerUnitId: 'cruiser', cityId: 'port', source: 'ai' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attackerDied).toBe(true);
    expect(result.state.units.cruiser).toBeUndefined();
    expect(result.state.units.jet).toBeUndefined();
    expect(fixtureValue(result.state.civilizations['ai-1']).units).toEqual([]);
  });

  it('a gene-therapy-ready bombardier survives lethal counter-fire at 1 HP', () => {
    const state = makeState({ cityBuildings: ['walls'] });
    state.units.cruiser = { ...fixtureValue(state.units.cruiser), health: 1, geneTherapyReady: true };

    const result = resolveUnitCityBombardment(state, { attackerUnitId: 'cruiser', cityId: 'port', source: 'ai' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attackerDied).toBe(false);
    expect(result.state.units.cruiser).toMatchObject({ health: 1, geneTherapyReady: false });
  });

  it('reports attackerDied and skips wall counter-fire when Coastal Battery kills the bombarding ship', () => {
    const state = makeState({ cityBuildings: ['walls', 'coastal_battery'], attackerPos: { q: 1, r: 0 } });
    state.units.cruiser = { ...fixtureValue(state.units.cruiser), health: 2 };
    const originalDef = UNIT_DEFINITIONS.missile_cruiser;
    UNIT_DEFINITIONS.missile_cruiser = { ...originalDef, strength: 3000 };
    try {
      const result = resolveUnitCityBombardment(state, { attackerUnitId: 'cruiser', cityId: 'port', source: 'ai' });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.batteryEvent?.attackerDied).toBe(true);
      expect(result.attackerDied).toBe(true);
      expect(result.counterFireDamage).toBe(0);
      expect(result.state.units.cruiser).toBeUndefined();
    } finally {
      UNIT_DEFINITIONS.missile_cruiser = originalDef;
    }
  });

  it('previewUnitCityBombardment matches resolveUnitCityBombardment counter-fire on a walled city-state', () => {
    const state = makeState({ attackerType: 'catapult', attackerPos: { q: 1, r: 0 }, cityBuildings: ['walls'] });
    state.cities.port = { ...fixtureValue(state.cities.port), owner: 'mc-1' };
    state.minorCivs = {
      'mc-1': { id: 'mc-1', diplomacy: { atWarWith: ['ai-1'] } },
    } as unknown as GameState['minorCivs'];
    owned(state.civilizations, 'ai-1').diplomacy.atWarWith = ['mc-1'];

    const preview = previewUnitCityBombardment(state, fixtureValue(state.units.cruiser), fixtureValue(state.cities.port));
    const resolved = resolveUnitCityBombardment(state, { attackerUnitId: 'cruiser', cityId: 'port', source: 'ai' });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(preview.counterFire).toBeGreaterThan(0);
    expect(preview.counterFire).toBe(resolved.counterFireDamage);
  });

  it('rejects embarked cargo and based aircraft in canUnitBombardCity', () => {
    const cargoState = makeState({ attackerType: 'catapult', attackerPos: { q: 2, r: 0 }, cityBuildings: [] });
    cargoState.units.cruiser = { ...fixtureValue(cargoState.units.cruiser), transportId: 'hull-1' };
    expect(canUnitBombardCity(cargoState, fixtureValue(cargoState.units.cruiser), fixtureValue(cargoState.cities.port)))
      .toEqual({ ok: false, reason: 'not-bombard-capable' });

    const airState = makeState({ attackerType: 'bomber', attackerPos: { q: 2, r: 0 }, cityBuildings: [] });
    airState.units.cruiser = { ...fixtureValue(airState.units.cruiser), airBase: { kind: 'city', cityId: 'home' } };
    expect(canUnitBombardCity(airState, fixtureValue(airState.units.cruiser), fixtureValue(airState.cities.port)))
      .toEqual({ ok: false, reason: 'not-bombard-capable' });
    const nanState = makeState();
    owned(nanState.units, 'cruiser').health = Number.NaN;
    expect(canUnitBombardCity(nanState, fixtureValue(nanState.units.cruiser), fixtureValue(nanState.cities.port)))
      .toEqual({ ok: false, reason: 'not-bombard-capable' });
    expect(previewUnitCityBombardment(nanState, fixtureValue(nanState.units.cruiser), fixtureValue(nanState.cities.port)).hpLoss).toBeGreaterThanOrEqual(0);
  });
});

describe('#2339 siege units are the best units for damaging cities', () => {
  const FORTIFICATION_TECHS = ['fortification-engineering', 'professional-army'];
  const COLUMNS = [
    { buildings: ['walls'], techs: [] as string[] },
    { buildings: ['walls', 'star_fort'], techs: FORTIFICATION_TECHS },
    { buildings: ['walls', 'bunker', 'coastal_battery'], techs: [...FORTIFICATION_TECHS, 'torpedo-warfare'] },
  ];

  function hpLoss(type: UnitType, buildings: string[], techs: string[], garrison = false): number {
    const state = makeState({ attackerType: type, cityBuildings: buildings, garrison });
    owned(state.civilizations, 'player').techState.completed = [...techs];
    return previewUnitCityBombardment(state, fixtureValue(state.units.cruiser), fixtureValue(state.cities.port)).hpLoss;
  }

  // [no garrison, garrison] per column, from the issue's measured table.
  it.each([
    ['catapult', [[13, 6], [2, 1], [0, 0]]],
    ['cannon', [[20, 11], [10, 5], [7, 3]]],
    ['artillery', [[20, 17], [20, 10], [18, 9]]],
    ['infantry', [[14, 7], [2, 1], [0, 0]]],
    ['tank', [[15, 7], [4, 2], [1, 0]]],
    ['battleship', [[20, 20], [20, 14], [7, 3]]],
  ] as const)('%s removes the expected HP per shot (±1)', (type, rows) => {
    rows.forEach(([open, held], column) => {
      const { buildings, techs } = fixtureValue(COLUMNS[column]);
      expect(Math.abs(hpLoss(type, buildings, techs) - open), `column ${column}`).toBeLessThanOrEqual(1);
      expect(Math.abs(hpLoss(type, buildings, techs, true) - held), `column ${column} garrisoned`).toBeLessThanOrEqual(1);
    });
  });

  const techEra = (id: string | null | undefined) => TECH_TREE.find(tech => tech.id === id)?.era ?? 1;

  it.each([4, 5, 6, 7, 8, 9, 10, 11])('era %i: the best siege unit doubles the best line unit unless capped', era => {
    const buildings = ['walls', 'star_fort', 'bunker', 'coastal_battery']
      .filter(id => techEra(fixtureValue(BUILDINGS[id]).techRequired) <= era);
    const techs = TECH_TREE.filter(tech => tech.era <= era).map(tech => tech.id);
    const available = TRAINABLE_UNITS.filter(unit => techEra(unit.techRequired) <= era).map(unit => unit.type);
    const best = (matches: (multiplier: number) => boolean) => Math.max(0, ...available
      .filter(type => matches(getCitySiegeRoleMultiplier(type)))
      .map(type => hpLoss(type, buildings, techs)));
    const siege = best(multiplier => multiplier > 1);
    const line = best(multiplier => multiplier === 0.75);
    expect(siege >= 2 * line || siege === CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN, `siege ${siege} vs line ${line}`).toBe(true);
    expect(siege).toBeGreaterThan(0);
  });

  it('gives unlisted units 1 and never grants a new bombard ability', () => {
    expect(getCitySiegeRoleMultiplier('destroyer')).toBe(1);
    expect(getCitySiegeRoleMultiplier('warrior')).toBe(1);
    expect(CITY_SIEGE_ROLE_MULTIPLIER.musketeer).toBeUndefined();
  });

  it('names the role in every affected unit description', () => {
    expect(describeCitySiegeRole('artillery')).toBe('Siege unit: ×2.25 damage to cities.');
    expect(describeCitySiegeRole('tank')).toBe('Weak against cities: ×0.75 damage to them.');
    expect(describeCitySiegeRole('bomber')).toBeUndefined();
    for (const type of Object.keys(CITY_SIEGE_ROLE_MULTIPLIER) as UnitType[]) {
      expect(UNIT_DESCRIPTIONS[type], type).toContain(`${describeCitySiegeRole(type)}`);
    }
  });
});
