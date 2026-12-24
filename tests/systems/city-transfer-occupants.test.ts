import { workingStateOf } from '@/core/working-state';
import { draftOf } from '@/core/types/immutability';
import { owned, ownedAll } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { Unit } from '@/core/types';
import { resolveMajorCityCapture, transferCapturedCityOwnership } from '@/systems/city-capture-system';
import { applyCitySiegeOutcome } from '@/systems/city-siege-system';
import { foundCity } from '@/systems/city-lifecycle';
import { EventBus } from '@/core/event-bus';
import { hexKey, mapDistance } from '@/systems/hex-utils';
import { hexDistance, hexNeighbors } from '@/systems/deterministic-hex-plane';
import { executeSettlement } from '@/systems/settlement-system';
import { getNationalProjectCivYieldBonus } from '@/systems/national-project-system';
import { createUnit } from '@/systems/unit-lifecycle';
import { assertSaveStateInvariants } from '../helpers/save-state-invariants';
import { buildBaselineSave } from '../storage/fixtures/save-compat/baseline';

/**
 * A city can change hands without a battle: a peace settlement cedes it, a spy's flip_loyalty
 * mission turns it, a religion's loyalty pull defects it. All three go through
 * transferCapturedCityOwnership. A military capture first needs an empty city, and it resolves the
 * city's air base; a peaceful transfer can happen with the old owner's units still inside.
 */
function cededCityWithOccupants(seed: string) {
  const baseline = buildBaselineSave(seed);
  const state = workingStateOf(baseline.state);
  const cityId = baseline.aiCityId;
  const city = state.cities[cityId];
  const counters = state.idCounters;
  // The ceding civ keeps another city, so losing this one does not eliminate it.
  const elsewhere = Object.values(state.map.tiles).find(tile => (tile.terrain === 'grassland' || tile.terrain === 'plains')
    && Object.values(state.cities).every(other => mapDistance(state.map, other.position, tile.coord) >= 6))!;
  const second = foundCity('ai-1', elsewhere.coord, state.map, counters);
  state.cities[second.id] = second;
  owned(state.civilizations, 'ai-1').cities.push(second.id);
  const add = (unit: Unit) => {
    state.units[unit.id] = unit;
    owned(state.civilizations, unit.owner).units.push(unit.id);
    return unit;
  };
  // The ceding civ's own garrison stands in the city.
  const garrison = Object.values(state.units).find(unit => unit.owner === 'ai-1' && hexKey(unit.position) === hexKey(fixtureValue(city).position))
    ?? add(createUnit('warrior', 'ai-1', fixtureValue(city).position, counters));
  // An aircraft based at the city's airfield.
  state.cities[cityId] = { ...fixtureValue(city), buildings: [...fixtureValue(city).buildings, 'airfield'] };
  const plane = add({ ...createUnit('biplane', 'ai-1', fixtureValue(city).position, counters), airBase: { kind: 'city', cityId } });
  return { state, cityId, garrisonId: garrison.id, planeId: plane.id, cityPosition: fixtureValue(city).position };
}

describe('a city that changes hands without a battle leaves no foreign units inside it', () => {
  it('moves the old garrison out and resolves its based aircraft, keeping every invariant', () => {
    const { state, cityId, garrisonId, planeId, cityPosition } = cededCityWithOccupants('ceded-city-occupants');
    assertSaveStateInvariants(state, 'before the transfer');

    const after = transferCapturedCityOwnership(state, cityId, 'player', state.turn);

    expect(fixtureValue(after.cities[cityId]).owner).toBe('player');
    assertSaveStateInvariants(after, 'after the transfer');
    // The garrison is not deleted: it stands next to the city it left, still its owner's.
    const garrison = after.units[garrisonId];
    expect(garrison?.owner).toBe('ai-1');
    expect(hexDistance(garrison!.position, cityPosition)).toBe(1);
    // The aircraft is no longer based in a city its owner does not hold.
    const plane = after.units[planeId];
    if (plane?.airBase?.kind === 'city') expect(after.cities[plane.airBase.cityId]?.owner).toBe(plane.owner);
  });

  it('a peace settlement that cedes an occupied city leaves the game valid', () => {
    const { state, cityId, garrisonId } = cededCityWithOccupants('settlement-cedes-occupied-city');
    const next = executeSettlement(state, 'player', 'ai-1', [
      { kind: 'transfer_city', cityId, fromCivId: 'ai-1', toCivId: 'player' },
    ], state.turn, new EventBus());

    expect(fixtureValue(next.cities[cityId]).owner).toBe('player');
    expect(next.units[garrisonId]?.owner).toBe('ai-1');
    assertSaveStateInvariants(next, 'after the settlement');
  });

  it('sails a loaded transport out of port with its cargo aboard', () => {
    const { state, cityId, cityPosition } = cededCityWithOccupants('ceded-port-transport');
    const water = hexNeighbors(cityPosition)[0]!;
    owned(state, 'map').tiles[hexKey(water)] = { ...draftOf(state.map.tiles[hexKey(water)]!), terrain: 'coast' };
    for (const unit of ownedAll(state.units)) {
      if (hexKey(unit.position) === hexKey(water)) unit.position = { ...cityPosition };
    }
    const counters = state.idCounters;
    const ship = { ...createUnit('transport', 'ai-1', cityPosition, counters), cargoUnitIds: [] as string[] };
    const rider = { ...createUnit('warrior', 'ai-1', cityPosition, counters), transportId: ship.id };
    ship.cargoUnitIds = [rider.id];
    for (const unit of [ship, rider]) {
      state.units[unit.id] = unit;
      owned(state.civilizations, 'ai-1').units.push(unit.id);
    }
    assertSaveStateInvariants(state, 'before the transfer');

    const after = transferCapturedCityOwnership(state, cityId, 'player', state.turn);

    expect(after.units[ship.id]?.position).toEqual(water);
    expect(after.units[rider.id]).toMatchObject({ position: water, transportId: ship.id });
    assertSaveStateInvariants(after, 'after the transfer');
  });

  it('razing a city with aircraft at its airfield leaves none based at a city that is gone', () => {
    const { state, cityId, garrisonId, planeId } = cededCityWithOccupants('razed-airfield');
    // A raze, like any capture, needs the city's ground defenders gone first.
    delete state.units[garrisonId];
    owned(state.civilizations, 'ai-1').units = fixtureValue(state.civilizations['ai-1']).units.filter(id => id !== garrisonId);
    assertSaveStateInvariants(state, 'before the raze');

    const result = resolveMajorCityCapture(state, cityId, 'player', 'raze', state.turn);

    expect(result.outcome).toBe('razed');
    expect(result.state.cities[cityId]).toBeUndefined();
    const plane = result.state.units[planeId];
    if (plane?.airBase?.kind === 'city') expect(result.state.cities[plane.airBase.cityId]).toBeDefined();
    assertSaveStateInvariants(result.state, 'after the raze');
  });

  it('a city destroyed by a siege leaves no aircraft based at it and no ship beached on its land', () => {
    const { state, cityId, garrisonId, planeId, cityPosition } = cededCityWithOccupants('siege-destroyed-city');
    delete state.units[garrisonId];
    owned(state.civilizations, 'ai-1').units = fixtureValue(state.civilizations['ai-1']).units.filter(id => id !== garrisonId);
    // A ship in port: the city tile is land, so once the city is gone the ship must be on water.
    const water = hexNeighbors(cityPosition)[0]!;
    owned(state, 'map').tiles[hexKey(water)] = { ...draftOf(state.map.tiles[hexKey(water)]!), terrain: 'coast' };
    for (const unit of ownedAll(state.units)) {
      if (hexKey(unit.position) === hexKey(water)) unit.position = { ...cityPosition };
    }
    const ship = createUnit('galley', 'ai-1', cityPosition, state.idCounters);
    state.units[ship.id] = ship;
    owned(state.civilizations, 'ai-1').units.push(ship.id);
    assertSaveStateInvariants(state, 'before the siege');

    const after = applyCitySiegeOutcome(state, cityId, { hpLost: 100, newHp: 0, outcome: 'destroyed', goldLost: 0 });

    expect(after.cities[cityId]).toBeUndefined();
    const plane = after.units[planeId];
    if (plane?.airBase?.kind === 'city') expect(after.cities[plane.airBase.cityId]).toBeDefined();
    expect(after.units[ship.id]?.position).toEqual(water);
    assertSaveStateInvariants(after, 'after the siege');
  });

  it('a city destroyed by a siege takes its national project, faith and wonder project with it, as a razed one does', () => {
    const { state, cityId, garrisonId } = cededCityWithOccupants('siege-destroyed-records');
    delete state.units[garrisonId];
    owned(state.civilizations, 'ai-1').units = fixtureValue(state.civilizations['ai-1']).units.filter(id => id !== garrisonId);
    state.cities[cityId] = { ...fixtureValue(state.cities[cityId]), buildings: [...fixtureValue(state.cities[cityId]).buildings, 'communal_stores'] };
    state.builtNationalProjects = { 'ai-1:communal_stores': { civId: 'ai-1', cityId, eraBuilt: 1 } };
    state.cityFaith = { ...(state.cityFaith ?? {}), [cityId]: { followers: {} } as never };
    state.legendaryWonderProjects = {
      ...(state.legendaryWonderProjects ?? {}),
      'probe-project': { wonderId: 'probe', ownerId: 'ai-1', cityId } as never,
    };
    expect(getNationalProjectCivYieldBonus(state, 'ai-1').food).toBe(2);

    const after = applyCitySiegeOutcome(state, cityId, { hpLost: 100, newHp: 0, outcome: 'destroyed', goldLost: 0 });

    expect(after.cities[cityId]).toBeUndefined();
    // The owner no longer draws the empire-wide bonus of a city that is gone, and may rebuild it.
    expect(after.builtNationalProjects?.['ai-1:communal_stores']).toBeUndefined();
    expect(getNationalProjectCivYieldBonus(after, 'ai-1').food ?? 0).toBe(0);
    expect(after.cityFaith?.[cityId]).toBeUndefined();
    expect(after.legendaryWonderProjects?.['probe-project']).toBeUndefined();
    assertSaveStateInvariants(after, 'after the siege');
  });
});
