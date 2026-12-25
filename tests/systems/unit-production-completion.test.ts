import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCityInState } from '@/systems/city-founding-system';
import { EventBus } from '@/kernel/event-bus';
import type { GameState, Unit, UnitType } from '@/core/types';
import { TRAINABLE_UNITS } from '@/systems/city-unit-catalog';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { isSpyUnitType } from '@/systems/spy-unit-types';
import { hasAITradeRole } from '@/systems/unit-strategic-roles';
import { createEspionageCivState } from '@/systems/espionage-system';
import { announceUnitProduction, completeUnitProduction } from '@/systems/unit-production-completion';
import { applyGeneTherapyRecharge } from '@/systems/gene-therapy-system';
import { removeUnits } from '@/systems/unit-removal-system';
import { isNavalTransportUnit } from '@/systems/transport-system';
import { createUnit } from '@/systems/unit-lifecycle';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { assertAirBaseIntegrity, assertCargoReciprocity, assertUnitRosters } from '../helpers/save-state-invariants';
import { owned } from '../helpers/owned-state';

/**
 * #1202 — generic lifecycle coverage for every trainable unit.
 *
 * The categories are DERIVED from typed definition metadata (never a hand-kept list of unit names), so a new
 * `TRAINABLE_UNITS` entry joins the matrix on its own. A category's companion contract is the only hand-written
 * part: it states what must exist after production and what must be gone after removal. A future unit whose
 * production writes some other piece of state fails the footprint guard until someone categorises it.
 */
type Category = 'spy' | 'air-based' | 'carrier' | 'transport' | 'trade' | 'missionary' | 'settler' | 'ordinary';

function categoryOf(type: UnitType): Category {
  const definition = UNIT_DEFINITIONS[type];
  if (isSpyUnitType(type)) return 'spy';
  if (definition.airOperation) return 'air-based';
  if (definition.carrierDeckCapacity != null) return 'carrier';
  if (isNavalTransportUnit({ type } as Unit)) return 'transport';
  if (hasAITradeRole(type)) return 'trade';
  if (type === 'missionary') return 'missionary';
  if (definition.canFoundCity) return 'settler';
  return 'ordinary';
}

/** Top-level `GameState` keys a completion may change, beyond the three every unit touches. */
const FOOTPRINT: Record<Category, string[]> = {
  spy: ['espionage'],
  'air-based': [],
  carrier: [],
  transport: [],
  trade: [],
  missionary: [],
  settler: [],
  ordinary: [],
};
const BASE_FOOTPRINT = ['units', 'civilizations', 'idCounters'];

interface Fixture { state: WorkingState; civId: string; cityId: string }

function fixtureFor(type: UnitType, seed = 'unit-lifecycle'): Fixture {
  const start = createNewGame(undefined, `${seed}-${type}`, 'small');
  const civId = start.currentPlayer;
  const settlerId = fixtureValue(start.civilizations[civId]).units.find(id => start.units[id]?.type === 'settler')!;
  const founded = foundCityInState(start, settlerId, new EventBus());
  const state = workingStateOf(founded.state);
  const cityId = founded.cityId;
  state.cities[cityId] = { ...fixtureValue(state.cities[cityId]), buildings: [...fixtureValue(state.cities[cityId]).buildings] };
  const definition = UNIT_DEFINITIONS[type];
  if (definition.airOperation) {
    owned(state.cities, cityId).buildings.push(fixtureValue(definition.airOperation.baseKinds[0]));
  }
  if (definition.domain === 'naval') {
    // #1725: a hull needs a genuinely coastal port; make this fixture city one.
    const city = state.cities[cityId];
    const neighbour = mapNeighbors(state.map, fixtureValue(city).position).find(coord => state.map.tiles[hexKey(coord)]);
    if (neighbour) {
      owned(state, 'map').tiles[hexKey(neighbour)] = { ...draftOf(state.map.tiles[hexKey(neighbour)]!), terrain: 'coast' };
    }
  }
  state.espionage = { ...(state.espionage ?? {}), [civId]: { ...createEspionageCivState(), maxSpies: 50 } };
  return { state, civId, cityId };
}

/** What must hold right after production, per category. Throws when it does not. */
function assertCompanionCreated(category: Category, state: GameState, unit: Unit, civId: string, cityId: string): void {
  expect(state.units[unit.id], 'the unit exists').toBeDefined();
  expect(fixtureValue(state.civilizations[civId]).units, 'it is on its owner roster').toContain(unit.id);
  switch (category) {
    case 'spy':
      expect(state.espionage?.[civId]?.spies[unit.id], 'a spy has its espionage record').toBeDefined();
      break;
    case 'air-based':
      expect(fixtureValue(state.units[unit.id]).airBase, 'an aircraft is based').toEqual({ kind: 'city', cityId });
      break;
    case 'missionary':
      expect(fixtureValue(state.units[unit.id]).chargesRemaining ?? 0, 'a missionary has charges').toBeGreaterThan(0);
      break;
    default:
      break;
  }
}

describe('completeUnitProduction (#1202) — every trainable unit, through the one completion', () => {
  it('covers the whole catalog with no silent skips', () => {
    expect(TRAINABLE_UNITS.length).toBeGreaterThan(50);
    const categories = new Set(TRAINABLE_UNITS.map(entry => categoryOf(entry.type)));
    // The categories the audit found must all be populated; an empty one means the derivation broke.
    for (const category of ['spy', 'air-based', 'carrier', 'transport', 'trade', 'missionary', 'settler', 'ordinary'] as Category[]) {
      expect(categories.has(category), `no trainable unit categorised as ${category}`).toBe(true);
    }
  });

  // #1724: city production is the last place a unit is placed unconditionally at
  // `city.position`. A blocked centre must fall back to a legal neighbour, and when no
  // legal tile exists the completion must not create a unit or consume an id.
  it('falls back to a legal neighbour when the city centre cannot hold the unit', () => {
    const { state, civId, cityId } = fixtureFor('warrior', 'spawn-blocked-city');
    const city = state.cities[cityId];
    const foreignCivId = Object.keys(state.civilizations).find(id => id !== civId)!;
    const foreign = { ...createUnit('warrior', foreignCivId, fixtureValue(city).position, state.idCounters), id: 'foreign-blocker' };
    state.units[foreign.id] = foreign;
    owned(state.civilizations, foreignCivId).units.push(foreign.id);
    const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
    const exit = mapNeighbors(state.map, fixtureValue(city).position).find(coord =>
      Boolean(state.map.tiles[hexKey(coord)]) && !occupied.has(hexKey(coord)));
    expect(exit, 'fixture needs a free neighbour').toBeDefined();
    owned(state, 'map').tiles[hexKey(exit!)] = { ...draftOf(state.map.tiles[hexKey(exit!)]!), terrain: 'grassland', elevation: 'lowland' };

    const completion = completeUnitProduction(state, { civId, cityId, unitType: 'warrior' });

    if (!completion.ok) throw new Error(`warrior did not complete: ${completion.reason}`);
    expect(completion.unit.position).toEqual(exit);
    expect(completion.unit.position).not.toEqual(fixtureValue(city).position);
  });

  it('reports no legal city spawn without creating a unit or consuming an id', () => {
    const { state, civId, cityId } = fixtureFor('warrior', 'spawn-no-tile');
    const city = state.cities[cityId];
    const foreignCivId = Object.keys(state.civilizations).find(id => id !== civId)!;
    const foreign = { ...createUnit('warrior', foreignCivId, fixtureValue(city).position, state.idCounters), id: 'foreign-blocker' };
    state.units[foreign.id] = foreign;
    owned(state.civilizations, foreignCivId).units.push(foreign.id);
    for (const coord of mapNeighbors(state.map, fixtureValue(city).position)) {
      const key = hexKey(coord);
      if (state.map.tiles[key]) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]), terrain: 'ocean', elevation: 'lowland' };
    }
    const idsBefore = { ...state.idCounters };
    const unitsBefore = Object.keys(state.units).length;

    const completion = completeUnitProduction(state, { civId, cityId, unitType: 'warrior' });

    expect(completion).toEqual({ ok: false, reason: 'no-legal-city-spawn-tile' });
    expect(state.idCounters).toEqual(idsBefore);
    expect(Object.keys(state.units)).toHaveLength(unitsBefore);
  });

  it.each(TRAINABLE_UNITS.map(entry => [entry.type] as const))('%s: completes, rosters hold, companions exist, footprint is declared', type => {
    const category = categoryOf(type);
    const { state, civId, cityId } = fixtureFor(type);

    const completion = completeUnitProduction(state, { civId, cityId, unitType: type });

    if (!completion.ok) throw new Error(`${type} did not complete: ${completion.reason}`);
    expect(completion.unit.type).toBe(type);
    expect(completion.unit.owner).toBe(civId);
    assertCompanionCreated(category, completion.state, completion.unit, civId, cityId);
    expect(() => assertUnitRosters(completion.state)).not.toThrow();
    expect(() => assertCargoReciprocity(completion.state)).not.toThrow();
    expect(() => assertAirBaseIntegrity(completion.state)).not.toThrow();

    // Footprint: only declared top-level keys changed. A unit whose production writes anything else is a new
    // lifecycle category and must be added to FOOTPRINT (and given a companion contract) before it ships.
    const changed = (Object.keys(completion.state) as Array<keyof GameState>)
      .filter(key => completion.state[key] !== state[key]);
    const allowed = new Set([...BASE_FOOTPRINT, ...FOOTPRINT[category]]);
    expect(changed.filter(key => !allowed.has(key)), `${type} (${category}) changed undeclared state`).toEqual([]);
    expect(state.units[completion.unit.id], 'the input state is untouched').toBeUndefined();
  });

  it('announces the unit once from the returned data, and a spy recruitment only for spies', () => {
    const spyType = TRAINABLE_UNITS.find(entry => categoryOf(entry.type) === 'spy')!.type;
    const ordinaryType = TRAINABLE_UNITS.find(entry => categoryOf(entry.type) === 'ordinary')!.type;
    for (const [type, expectSpy] of [[spyType, true], [ordinaryType, false]] as const) {
      const { state, civId, cityId } = fixtureFor(type);
      const completion = completeUnitProduction(state, { civId, cityId, unitType: type });
      if (!completion.ok) throw new Error(completion.reason);
      const bus = new EventBus();
      const trained: unknown[] = [];
      const recruited: unknown[] = [];
      bus.on('city:unit-trained', payload => trained.push(payload));
      bus.on('espionage:spy-recruited', payload => recruited.push(payload));

      announceUnitProduction(bus, cityId, civId, completion);

      expect(trained).toEqual([{ cityId, unitType: type }]);
      expect(recruited.length).toBe(expectSpy ? 1 : 0);
    }
  });

  it('refuses an aircraft with nowhere to land instead of producing a homeless one', () => {
    const type = TRAINABLE_UNITS.find(entry => categoryOf(entry.type) === 'air-based')!.type;
    const { state, civId, cityId } = fixtureFor(type);
    state.cities[cityId] = { ...fixtureValue(state.cities[cityId]), buildings: fixtureValue(state.cities[cityId]).buildings.filter(id => !['airfield', 'helicopter_base', 'stealth_airbase'].includes(id)) };

    const completion = completeUnitProduction(state, { civId, cityId, unitType: type });

    expect(completion.ok).toBe(false);
  });
});

describe('removing a produced unit (#1202 × #1198) — one representative per lifecycle category', () => {
  const representative = (category: Category): UnitType => TRAINABLE_UNITS.find(entry => categoryOf(entry.type) === category)!.type;

  function produce(type: UnitType) {
    const fixture = fixtureFor(type, 'unit-removal-matrix');
    const completion = completeUnitProduction(fixture.state, { civId: fixture.civId, cityId: fixture.cityId, unitType: type });
    if (!completion.ok) throw new Error(completion.reason);
    return { ...fixture, state: completion.state, unit: completion.unit };
  }
  const expectClean = (state: GameState, unitId: string, civId: string): void => {
    expect(state.units[unitId]).toBeUndefined();
    expect(fixtureValue(state.civilizations[civId]).units).not.toContain(unitId);
    expect(() => assertUnitRosters(state)).not.toThrow();
    expect(() => assertCargoReciprocity(state)).not.toThrow();
    expect(() => assertAirBaseIntegrity(state)).not.toThrow();
  };

  it.each(['ordinary', 'settler', 'missionary', 'air-based'] as Category[])('%s: removal leaves every index clean', category => {
    const { state, unit, civId } = produce(representative(category));
    expectClean(removeUnits(state, [unit.id], { reason: 'destroyed' }).state, unit.id, civId);
  });

  it('spy: a killed spy ends its record; a spy that goes off-map by design keeps it', () => {
    const { state, unit, civId } = produce(representative('spy'));
    const killed = removeUnits(state, [unit.id], { reason: 'destroyed' }).state;
    expectClean(killed, unit.id, civId);
    expect(killed.espionage?.[civId]?.spies[unit.id], 'the dead spy keeps no record').toBeUndefined();
    const embedded = removeUnits(state, [unit.id], { reason: 'consumed' }).state;
    expect(embedded.espionage?.[civId]?.spies[unit.id], 'an embedded spy IS its record').toBeDefined();
  });

  it('trade: removing a committed caravan ends its route', () => {
    const { state, unit, civId } = produce(representative('trade'));
    const committed: GameState = {
      ...state,
      units: { ...state.units, [unit.id]: { ...unit, committedToRouteId: 'route-1' } },
      marketplace: {
        tradeRoutes: [{ id: 'route-1', fromCityId: 'a', toCityId: 'b', goldPerTrip: 5, turnsPerTrip: 3 }],
      },
    };
    const next = removeUnits(committed, [unit.id], { reason: 'destroyed' }).state;
    expectClean(next, unit.id, civId);
    expect(next.marketplace!.tradeRoutes).toEqual([]);
  });

  it('transport: removing the hull takes its cargo; removing the cargo clears the manifest', () => {
    const { state, unit: hull, civId, cityId } = produce(representative('transport'));
    const cargoType = TRAINABLE_UNITS.find(entry => categoryOf(entry.type) === 'ordinary')!.type;
    const cargoCompletion = completeUnitProduction(state, { civId, cityId, unitType: cargoType });
    if (!cargoCompletion.ok) throw new Error(cargoCompletion.reason);
    const cargo = cargoCompletion.unit;
    const loaded: GameState = {
      ...cargoCompletion.state,
      units: {
        ...cargoCompletion.state.units,
        [hull.id]: { ...fixtureValue(cargoCompletion.state.units[hull.id]), cargoUnitIds: [cargo.id], position: { ...cargo.position } },
        [cargo.id]: { ...fixtureValue(cargoCompletion.state.units[cargo.id]), transportId: hull.id },
      },
    };
    const hullGone = removeUnits(loaded, [hull.id], { reason: 'destroyed' }).state;
    expectClean(hullGone, hull.id, civId);
    expect(hullGone.units[cargo.id]).toBeUndefined();
    const cargoGone = removeUnits(loaded, [cargo.id], { reason: 'destroyed' }).state;
    expectClean(cargoGone, cargo.id, civId);
    expect(fixtureValue(cargoGone.units[hull.id]).cargoUnitIds ?? []).not.toContain(cargo.id);
  });

  it('carrier: removing the carrier takes its air wing', () => {
    const { state, unit: carrier, civId, cityId } = produce(representative('carrier'));
    const airType = representative('air-based');
    // Produced on the carrier's own state: separate fixtures reuse unit ids.
    const hosted: GameState = {
      ...state,
      cities: { ...state.cities, [cityId]: { ...fixtureValue(state.cities[cityId]), buildings: [...fixtureValue(state.cities[cityId]).buildings, 'airfield'] } },
    };
    const air = completeUnitProduction(hosted, { civId, cityId, unitType: airType });
    if (!air.ok) throw new Error(air.reason);
    const withJet: GameState = {
      ...air.state,
      units: {
        ...air.state.units,
        [air.unit.id]: { ...air.unit, airBase: { kind: 'carrier', unitId: carrier.id }, position: { ...carrier.position } },
      },
    };
    expect(() => assertAirBaseIntegrity(withJet)).not.toThrow();
    const next = removeUnits(withJet, [carrier.id], { reason: 'destroyed' }).state;
    expectClean(next, carrier.id, civId);
    expect(next.units[air.unit.id]).toBeUndefined();
  });
});

describe('the guard is not vacuous (#1202)', () => {
  // These sabotage the STATE a unit's lifecycle should have produced, never production code.
  it('creation: a spy whose espionage record was never made fails the companion contract', () => {
    const type = TRAINABLE_UNITS.find(entry => categoryOf(entry.type) === 'spy')!.type;
    const { state, civId, cityId } = fixtureFor(type);
    const completion = completeUnitProduction(state, { civId, cityId, unitType: type });
    if (!completion.ok) throw new Error(completion.reason);
    const { [completion.unit.id]: _dropped, ...spies } = fixtureValue(completion.state.espionage![civId]).spies;
    const sabotaged: GameState = {
      ...completion.state,
      espionage: { ...fixtureValue(completion.state.espionage), [civId]: { ...fixtureValue(completion.state.espionage![civId]), spies } },
    };
    expect(() => assertCompanionCreated('spy', sabotaged, completion.unit, civId, cityId)).toThrow();
  });

  it('removal: a state where the dead spy kept its record is exactly what the removal matrix rejects', () => {
    const type = TRAINABLE_UNITS.find(entry => categoryOf(entry.type) === 'spy')!.type;
    const { state, civId, cityId } = fixtureFor(type);
    const completion = completeUnitProduction(state, { civId, cityId, unitType: type });
    if (!completion.ok) throw new Error(completion.reason);
    // 'consumed' deliberately keeps the record -- the same state a forgotten cleanup would leave.
    const leaked = removeUnits(completion.state, [completion.unit.id], { reason: 'consumed' }).state;
    expect(leaked.espionage?.[civId]?.spies[completion.unit.id]).toBeDefined();
    const clean = removeUnits(completion.state, [completion.unit.id], { reason: 'destroyed' }).state;
    expect(clean.espionage?.[civId]?.spies[completion.unit.id]).toBeUndefined();
  });

  it('footprint: a completion that writes an undeclared key is flagged', () => {
    const type = TRAINABLE_UNITS.find(entry => categoryOf(entry.type) === 'ordinary')!.type;
    const { state, civId, cityId } = fixtureFor(type);
    const completion = completeUnitProduction(state, { civId, cityId, unitType: type });
    if (!completion.ok) throw new Error(completion.reason);
    const sabotaged: GameState = { ...completion.state, embargoes: [...(completion.state.embargoes ?? []), { fake: true } as never] };
    const changed = (Object.keys(sabotaged) as Array<keyof GameState>).filter(key => sabotaged[key] !== state[key]);
    const allowed = new Set([...BASE_FOOTPRINT, ...FOOTPRINT.ordinary]);
    expect(changed.filter(key => !allowed.has(key))).toContain('embargoes');
  });
});

describe('completeUnitProduction — gene therapy charges only the units it applies to', () => {
  // Catalog-derived, never a hand-kept roster: the strength-0 trainable set is exactly the
  // set `chargeUnitsOnGeneTherapyResearch` excludes ("Strength-0 civilians ... are left
  // undefined — UNIT_DESCRIPTIONS.cyber_unit explicitly says Gene Therapy does not apply").
  const strengthZeroTrainable = TRAINABLE_UNITS
    .map(entry => entry.type)
    .filter(type => (UNIT_DEFINITIONS[type]?.strength ?? 0) <= 0);
  const combatTrainable = TRAINABLE_UNITS
    .map(entry => entry.type)
    .filter(type => (UNIT_DEFINITIONS[type]?.strength ?? 0) > 0);

  function fixtureWithGeneTherapy(type: UnitType, seed: string): Fixture {
    const fixture = fixtureFor(type, seed);
    owned(owned(fixture.state.civilizations, fixture.civId), 'techState').completed.push('gene-therapy');
    owned(fixture.state.cities, fixture.cityId).buildings.push('gene_therapy_clinic');
    return fixture;
  }

  it('has both sets populated — the derivation is not vacuous', () => {
    expect(strengthZeroTrainable.length).toBeGreaterThan(3);
    expect(combatTrainable.length).toBeGreaterThan(10);
  });

  it.each(combatTrainable.map(type => [type] as const))(
    '%s: produced in a Gene Therapy Clinic city starts pre-charged (the clinic\'s advertised effect)',
    type => {
      const { state, civId, cityId } = fixtureWithGeneTherapy(type, `gene-therapy-clinic-${type}`);
      const completion = completeUnitProduction(state, { civId, cityId, unitType: type });
      if (!completion.ok) throw new Error(`${type} did not complete: ${completion.reason}`);
      expect(completion.unit.geneTherapyReady, `${type} starts pre-charged from a clinic city`).toBe(true);
    },
  );

  it('a combat unit produced post-tech WITHOUT the clinic starts uncharged but eligible — the idle-city recharge loop re-arms it', () => {
    const type = combatTrainable[0]!;
    const { state, civId, cityId } = fixtureFor(type, 'gene-therapy-no-clinic');
    owned(owned(state.civilizations, civId), 'techState').completed.push('gene-therapy');

    const completion = completeUnitProduction(state, { civId, cityId, unitType: type });
    if (!completion.ok) throw new Error(completion.reason);
    expect(completion.unit.geneTherapyReady, 'uncharged, but the modification is present').toBe(false);

    // Prerequisite: the produced unit stands on its own city tile, so the recharge path is live.
    expect(completion.unit.position).toEqual(fixtureValue(state.cities[cityId]).position);
    expect(state.map.tiles[hexKey(fixtureValue(state.cities[cityId]).position)]?.owner).toBe(civId);
    const recharged = applyGeneTherapyRecharge(completion.state, civId, [completion.unit.id]);
    expect(fixtureValue(recharged.units[completion.unit.id]).geneTherapyReady, 'an eligible unit re-arms after an idle city round').toBe(true);
  });

  it.each(strengthZeroTrainable.map(type => [type] as const))(
    '%s: a strength-0 civilian is never armed — not even from a Gene Therapy Clinic city',
    type => {
      const { state, civId, cityId } = fixtureWithGeneTherapy(type, `gene-therapy-civilian-${type}`);
      const completion = completeUnitProduction(state, { civId, cityId, unitType: type });
      if (!completion.ok) throw new Error(`${type} did not complete: ${completion.reason}`);
      expect(completion.unit.geneTherapyReady, `${type} never carries the gene therapy flag`).toBeUndefined();
    },
  );

  it('the round-end recharge loop never arms a produced civilian either (the second half of the defect)', () => {
    const { state, civId, cityId } = fixtureWithGeneTherapy('settler', 'gene-therapy-civilian-recharge');
    const completion = completeUnitProduction(state, { civId, cityId, unitType: 'settler' });
    if (!completion.ok) throw new Error(completion.reason);

    // Prerequisite: a parked settler idles on its own city tile — exactly where the recharge loop looks.
    expect(completion.unit.position).toEqual(fixtureValue(state.cities[cityId]).position);
    expect(completion.unit.hasMoved).toBe(false);
    expect(completion.unit.hasActed).toBe(false);

    const recharged = applyGeneTherapyRecharge(completion.state, civId, [completion.unit.id]);
    expect(fixtureValue(recharged.units[completion.unit.id]).geneTherapyReady, 'a civilian never re-arms').toBeUndefined();
  });
});

describe('completeUnitProduction — Grand Contest unit XP (#1693)', () => {
  // The one completion serves the turn path and the gold rush-buy alike (#1202), so both entry points get it here.
  const landCombat = TRAINABLE_UNITS.map(e => e.type)
    .find(type => (UNIT_DEFINITIONS[type]?.strength ?? 0) > 0 && (UNIT_DEFINITIONS[type]?.domain ?? 'land') === 'land')!;
  const airCombat = TRAINABLE_UNITS.map(e => e.type)
    .find(type => (UNIT_DEFINITIONS[type]?.strength ?? 0) > 0 && UNIT_DEFINITIONS[type]?.airOperation)!;

  function withFlightGold(fixture: Fixture, flag: 'on' | 'off' = 'on'): Fixture {
    const { state, civId } = fixture;
    state.settings = { ...state.settings, grandContests: flag };
    // Festival of Flight gold medal: +15 experience on new combat units.
    state.grandContests = {
      active: {},
      history: { 'festival-of-flight': { lastEdition: 1, lastClosedTurn: state.turn } },
      awards: [{
        contestId: 'festival-of-flight', edition: 1, civId, medal: 'gold', champion: false,
        awardedTurn: state.turn, halfwayTurn: state.turn + 15,
      }],
      nextOpenAfterTurn: 0,
    };
    return fixture;
  }

  function experienceOf(fixture: Fixture, unitType: UnitType): number {
    const completion = completeUnitProduction(fixture.state, { civId: fixture.civId, cityId: fixture.cityId, unitType });
    if (!completion.ok) throw new Error(`${unitType} did not complete: ${completion.reason}`);
    return completion.unit.experience;
  }

  it('a combat unit of any domain gets contest unit XP; a settler does not', () => {
    expect(experienceOf(withFlightGold(fixtureFor(landCombat, 'contest-xp')), landCombat))
      .toBe(experienceOf(fixtureFor(landCombat, 'contest-xp'), landCombat) + 15);
    expect(experienceOf(withFlightGold(fixtureFor(airCombat, 'contest-xp')), airCombat))
      .toBe(experienceOf(fixtureFor(airCombat, 'contest-xp'), airCombat) + 15);
    expect(experienceOf(withFlightGold(fixtureFor('settler', 'contest-xp')), 'settler'))
      .toBe(experienceOf(fixtureFor('settler', 'contest-xp'), 'settler'));
  });

  it('flag off: no contest unit XP', () => {
    expect(experienceOf(withFlightGold(fixtureFor(landCombat, 'contest-xp'), 'off'), landCombat))
      .toBe(experienceOf(fixtureFor(landCombat, 'contest-xp'), landCombat));
  });

  it('rejects eliminated civilizations and cities owned by another civilization', () => {
    const { state, civId, cityId } = fixtureFor('warrior', 'production-ownership-guard');
    const foreignCityState: GameState = {
      ...state,
      cities: { ...state.cities, [cityId]: { ...fixtureValue(state.cities[cityId]), owner: 'ai-1' } },
    };
    expect(completeUnitProduction(foreignCityState, { civId, cityId, unitType: 'warrior' }))
      .toEqual({ ok: false, reason: 'unknown-civ-or-city' });

    const eliminatedState: GameState = {
      ...state,
      civilizations: { ...state.civilizations, [civId]: { ...fixtureValue(state.civilizations[civId]), isEliminated: true } },
    };
    expect(completeUnitProduction(eliminatedState, { civId, cityId, unitType: 'warrior' }))
      .toEqual({ ok: false, reason: 'unknown-civ-or-city' });
  });
});
