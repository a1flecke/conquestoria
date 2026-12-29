import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { assertType, describe, it, expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import type { City, GameState, HexCoord, HexTile } from '@/core/types';
import {
  foundReligion, chooseBoon, preach, canPreachTarget, getCityConversionPoints,
  getReligionTithesGold, getStrongestPressure, processReligionTurn,
} from '@/systems/religion-system';
import {
  OCCUPATION_ACCRUAL, MISSIONARY_ACTION_COOLDOWN_TURNS,
} from '@/systems/religion-definitions';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { hexKey } from '@/kernel/hex-utils';
import { makeReligionFixture } from './helpers/religion-fixture';

describe('#591 MR4 — foundReligion', () => {
  it('creates a religion, marks the building city as holy, and has the capital adopt it', () => {
    const { state, civId, capitalId, templeCity } = makeReligionFixture();
    const bus = new EventBus();
    const next = foundReligion(state, civId, templeCity, bus);
    const religionId = `religion-${civId}`;
    expect(next.religions![religionId]).toMatchObject({ ownerCivId: civId });
    expect(fixtureValue(next.religions![religionId]).boon).toBeUndefined();
    expect(next.cityFaith![templeCity]).toMatchObject({ religionId, isHolyCity: true });
    expect(next.cityFaith![capitalId]).toMatchObject({ religionId });
  });

  it('does not double-count the building city as both holy and capital when they are the same city', () => {
    const { state, civId, templeCity } = makeReligionFixture();
    const founded = foundReligion({ ...state, civilizations: { ...state.civilizations, [civId]: { ...fixtureValue(state.civilizations[civId]), cities: [templeCity] } } }, civId, templeCity, new EventBus());
    expect(founded.cityFaith![templeCity]).toMatchObject({ religionId: `religion-${civId}`, isHolyCity: true });
  });

  it('is a no-op if the civ already has a religion', () => {
    const { state, civId, templeCity } = makeReligionFixture();
    const bus = new EventBus();
    const founded = foundReligion(state, civId, templeCity, bus);
    const second = foundReligion(founded, civId, templeCity, bus);
    expect(second).toBe(founded);
  });

  it('picks a name from NAME_CANDIDATES deterministically by seed', () => {
    const { state, civId, templeCity } = makeReligionFixture();
    const a = foundReligion(state, civId, templeCity, new EventBus());
    const b = foundReligion(state, civId, templeCity, new EventBus());
    expect(fixtureValue(a.religions![`religion-${civId}`]).name).toBe(fixtureValue(b.religions![`religion-${civId}`]).name);
    expect(fixtureValue(a.religions![`religion-${civId}`]).name.length).toBeGreaterThan(0);
  });

  it('emits religion:founded exactly once', () => {
    const { state, civId, templeCity } = makeReligionFixture();
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('religion:founded', e => events.push(e));
    foundReligion(state, civId, templeCity, bus);
    expect(events).toHaveLength(1);
  });

  it('is a no-op for a nonexistent civ', () => {
    const { state, templeCity } = makeReligionFixture();
    const next = foundReligion(state, 'no-such-civ', templeCity, new EventBus());
    expect(next).toBe(state);
  });
});

describe('#591 MR4 — chooseBoon', () => {
  it('sets the boon on the owner\'s religion', () => {
    const { state, civId, templeCity } = makeReligionFixture();
    const founded = foundReligion(state, civId, templeCity, new EventBus());
    const next = chooseBoon(founded, `religion-${civId}`, 'serenity');
    expect(fixtureValue(next.religions![`religion-${civId}`]).boon).toBe('serenity');
  });

  it('is a no-op for a nonexistent religion id', () => {
    const { state } = makeReligionFixture();
    expect(chooseBoon(state, 'no-such-religion', 'tithes')).toBe(state);
  });

  it('does not overwrite an already-chosen boon', () => {
    const { state, civId, templeCity } = makeReligionFixture();
    const founded = foundReligion(state, civId, templeCity, new EventBus());
    const chosen = chooseBoon(founded, `religion-${civId}`, 'serenity');
    expect(chooseBoon(chosen, `religion-${civId}`, 'tithes')).toBe(chosen);
    expect(fixtureValue(chosen.religions![`religion-${civId}`]).boon).toBe('serenity');
  });
});

function addCity(state: GameState, id: string, owner: string, coord: HexCoord, overrides: Partial<City> = {}): GameState {
  const tile: HexTile = {
    coord, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none',
    owner, improvementTurnsLeft: 0, hasRiver: false, wonder: null, regionKey: 'landmass-1',
  };
  const city: City = {
    id, name: id, owner, position: coord, population: 4, food: 0, foodNeeded: 20,
    buildings: [], productionQueue: [], productionProgress: 0,
    ownedTiles: [coord], workedTiles: [], focus: 'balanced', maturity: 'outpost',
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
    ...overrides,
  };
  return {
    ...state,
    map: { ...state.map, tiles: { ...state.map.tiles, [hexKey(coord)]: tile } },
    cities: { ...state.cities, [id]: city },
  };
}

function markVisible(state: GameState, civId: string, coords: HexCoord[]): GameState {
  const tiles = { ...(fixtureValue(state.civilizations[civId]).visibility?.tiles ?? {}) };
  for (const c of coords) tiles[hexKey(c)] = 'visible';
  return {
    ...state,
    civilizations: {
      ...state.civilizations,
      [civId]: { ...fixtureValue(state.civilizations[civId]), visibility: { tiles } },
    },
  };
}

interface PreachScenarioOptions {
  atWar?: boolean;
  holyCity?: boolean;
  occupied?: boolean; // target is civId's own city under occupation (originalOwner = otherCivId)
  zeal?: boolean;
  discovered?: boolean; // default true
  targetOwnCityFlipped?: boolean; // target is civId's own city that flipped to otherCivId's faith
}

function seedPreachScenario(opts: PreachScenarioOptions = {}) {
  const bus = new EventBus();
  const fixture = makeReligionFixture();
  const { civId, otherCivId } = fixture;
  let state = workingStateOf(foundReligion(fixture.state, civId, fixture.templeCity, bus));

  if (opts.zeal) {
    state = {
      ...state,
      civilizations: {
        ...state.civilizations,
        [civId]: {
          ...fixtureValue(state.civilizations[civId]),
          techState: { ...fixtureValue(state.civilizations[civId]).techState, completed: [...fixtureValue(state.civilizations[civId]).techState.completed, 'missionary-zeal'] },
        },
      },
    };
  }

  const targetPos: HexCoord = { q: 20, r: 20 };
  const targetOwner = (opts.holyCity || opts.occupied || opts.targetOwnCityFlipped) ? civId : otherCivId;
  state = workingStateOf(addCity(state, 'target-city', targetOwner, targetPos, opts.occupied ? { occupation: { originalOwnerId: otherCivId, turnsRemaining: 5 } } : {}));

  if (opts.holyCity) {
    state = { ...state, cityFaith: { ...state.cityFaith, 'target-city': { religionId: `religion-${civId}`, isHolyCity: true } } };
  } else if (opts.targetOwnCityFlipped) {
    state = workingStateOf(foundReligion(state, otherCivId, fixture.otherCity, bus));
    state = { ...state, cityFaith: { ...state.cityFaith, 'target-city': { religionId: `religion-${otherCivId}` } } };
  }

  if (opts.atWar) {
    state = {
      ...state,
      civilizations: {
        ...state.civilizations,
        [civId]: { ...fixtureValue(state.civilizations[civId]), diplomacy: { ...fixtureValue(state.civilizations[civId]).diplomacy, atWarWith: [otherCivId] } },
      },
    };
  }

  const missionary = createUnit('missionary', civId, targetPos, state.idCounters);
  missionary.chargesRemaining = 2;
  state = {
    ...state,
    units: { ...state.units, [missionary.id]: missionary },
    civilizations: {
      ...state.civilizations,
      [civId]: { ...fixtureValue(state.civilizations[civId]), units: [...fixtureValue(state.civilizations[civId]).units, missionary.id] },
    },
  };

  if (opts.discovered !== false) {
    state = workingStateOf(markVisible(state, civId, [targetPos]));
  }

  return { state, bus, unitId: missionary.id, cityId: 'target-city', civId, otherCivId };
}

describe('preach() (#592)', () => {
  it('grants PREACH_POINTS (50) toward a freshly-founded target city, not doubled', () => {
    const { state, bus, unitId, cityId, civId } = seedPreachScenario();
    const result = preach(state, unitId, cityId, bus);
    expect(result.ok).toBe(true);
    expect(getCityConversionPoints(result.state.cityFaith?.[cityId], `religion-${civId}`)).toBe(50);
  });

  it('grants PREACH_OCCUPIED_DOUBLE (100) and converts outright when target is occupied AND owner has missionary-zeal', () => {
    const { state, bus, unitId, cityId, civId } = seedPreachScenario({ occupied: true, zeal: true });
    const result = preach(state, unitId, cityId, bus);
    expect(result.ok && result.converted).toBe(true);
    expect(fixtureValue(result.state.cityFaith?.[cityId]).religionId).toBe(`religion-${civId}`);
  });

  it('grants only PREACH_POINTS (50, not doubled) when occupied but owner lacks missionary-zeal', () => {
    const { state, bus, unitId, cityId, civId } = seedPreachScenario({ occupied: true, zeal: false });
    const result = preach(state, unitId, cityId, bus);
    expect(getCityConversionPoints(result.state.cityFaith?.[cityId], `religion-${civId}`)).toBe(50);
  });

  it('grants only PREACH_POINTS (50) when owner has missionary-zeal but target is NOT occupied', () => {
    const { state, bus, unitId, cityId, civId } = seedPreachScenario({ zeal: true });
    const result = preach(state, unitId, cityId, bus);
    expect(getCityConversionPoints(result.state.cityFaith?.[cityId], `religion-${civId}`)).toBe(50);
  });

  it('does NOT double when the occupied target is a rival city the missionary owner does not itself occupy', () => {
    // Regression: target-city.owner = otherCivId, occupation.originalOwnerId = civId (i.e.
    // otherCivId captured this city FROM civId) -- civId's missionary has missionary-zeal
    // and preaches it anyway (not at war, discovered). The city IS occupied, but NOT by
    // civId, so this must NOT get the doubled bonus -- only the actual occupier's preach
    // should double, per "a city the owner holds under occupation."
    const bus = new EventBus();
    const fixture = makeReligionFixture();
    const { civId, otherCivId } = fixture;
    let state = workingStateOf(foundReligion(fixture.state, civId, fixture.templeCity, bus));
    state = {
      ...state,
      civilizations: {
        ...state.civilizations,
        [civId]: {
          ...fixtureValue(state.civilizations[civId]),
          techState: { ...fixtureValue(state.civilizations[civId]).techState, completed: [...fixtureValue(state.civilizations[civId]).techState.completed, 'missionary-zeal'] },
        },
      },
    };
    const targetPos: HexCoord = { q: 20, r: 20 };
    state = workingStateOf(addCity(state, 'rival-occupied-city', otherCivId, targetPos, { occupation: { originalOwnerId: civId, turnsRemaining: 5 } }));
    const missionary = createUnit('missionary', civId, targetPos, state.idCounters);
    missionary.chargesRemaining = 2;
    state = {
      ...state,
      units: { ...state.units, [missionary.id]: missionary },
      civilizations: {
        ...state.civilizations,
        [civId]: { ...fixtureValue(state.civilizations[civId]), units: [...fixtureValue(state.civilizations[civId]).units, missionary.id] },
      },
    };
    state = workingStateOf(markVisible(state, civId, [targetPos]));

    const result = preach(state, missionary.id, 'rival-occupied-city', bus);
    expect(result.ok).toBe(true);
    expect(getCityConversionPoints(result.state.cityFaith?.['rival-occupied-city'], `religion-${civId}`)).toBe(50);
  });

  it('refuses to preach a holy city', () => {
    const { state, bus, unitId, cityId } = seedPreachScenario({ holyCity: true });
    const result = preach(state, unitId, cityId, bus);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('holy-city');
  });

  it('refuses to preach a city owned by a civ the missionary owner is at war with', () => {
    const { state, bus, unitId, cityId } = seedPreachScenario({ atWar: true });
    const result = preach(state, unitId, cityId, bus);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('at-war');
  });

  it('refuses to preach an undiscovered city', () => {
    const { state, bus, unitId, cityId } = seedPreachScenario({ discovered: false });
    const result = preach(state, unitId, cityId, bus);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('undiscovered');
  });

  it('consumes one charge per preach; refuses on-cooldown same turn; consumes the unit at 0 charges after cooldown elapses', () => {
    const { state, bus, unitId, cityId } = seedPreachScenario();
    const afterFirst = preach(state, unitId, cityId, bus);
    expect(afterFirst.ok && afterFirst.state.units[unitId]?.chargesRemaining).toBe(1);
    expect(afterFirst.ok && afterFirst.unitConsumed).toBe(false);

    // same turn: still on cooldown
    const immediateSecond = preach(afterFirst.ok ? afterFirst.state : state, unitId, cityId, bus);
    expect(immediateSecond.ok).toBe(false);
    if (!immediateSecond.ok) expect(immediateSecond.reason).toBe('on-cooldown');

    // advance past the cooldown window
    const cooledDownState = { ...(afterFirst.ok ? afterFirst.state : state), turn: state.turn + MISSIONARY_ACTION_COOLDOWN_TURNS };
    const afterSecond = preach(cooledDownState, unitId, cityId, bus);
    expect(afterSecond.ok && afterSecond.unitConsumed).toBe(true);
    expect(afterSecond.ok && afterSecond.state.units[unitId]).toBeUndefined();
  });

  it('refuses when the missionary has no charges left', () => {
    const { state, bus, unitId, cityId } = seedPreachScenario();
    const zeroCharges = { ...state, units: { ...state.units, [unitId]: { ...fixtureValue(state.units[unitId]), chargesRemaining: 0 } } };
    const result = preach(zeroCharges, unitId, cityId, bus);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('no-charges');
  });

  it('does not offer or execute Preach for a dead missionary on an eligible tile', () => {
    const { state, bus, unitId, cityId } = seedPreachScenario();
    expect(canPreachTarget(state, unitId, cityId)).toBe(true);
    const dead = { ...fixtureValue(state.units[unitId]), health: 0 };
    const current = { ...state, units: { ...state.units, [unitId]: dead } };
    const events: unknown[] = [];
    bus.on('religion:city-converted', event => events.push(event));
    bus.on('religion:preached', event => events.push(event));

    expect.soft(canPreachTarget(current, unitId, cityId)).toBe(false);
    const result = preach(current, unitId, cityId, bus);
    expect.soft(result).toMatchObject({ ok: false, reason: 'not-missionary' });
    expect.soft(result.state).toBe(current);
    expect(events).toEqual([]);
  });

  it('refuses when the missionary is out of range (not on/adjacent to the target city)', () => {
    const { state, bus, unitId, cityId } = seedPreachScenario();
    const farAway = { ...state, units: { ...state.units, [unitId]: { ...fixtureValue(state.units[unitId]), position: { q: 0, r: 0 } } } };
    const result = preach(farAway, unitId, cityId, bus);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('out-of-range');
  });

  it('own cities are a valid preach target (re-convert a flipped city)', () => {
    const { state, bus, unitId, cityId } = seedPreachScenario({ targetOwnCityFlipped: true });
    const result = preach(state, unitId, cityId, bus);
    expect(result.ok).toBe(true);
  });

  it('refuses to preach a city under its anti-flip-flop cooldown when the preaching civ is NOT the exempt civ', () => {
    // Regression: preach() must respect CityFaith.conversionCooldownUntilTurn just like
    // passive spread does, or a missionary trivially bypasses the whole anti-flip-flop
    // mechanic. Here otherCivId just converted the city (cooldown exempts otherCivId,
    // the political owner at conversion time); civId's missionary tries to flip it to
    // civId's own faith during the cooldown window and must be refused.
    const { state, bus, unitId, cityId, otherCivId } = seedPreachScenario();
    const cooling = {
      ...state,
      cityFaith: {
        ...state.cityFaith,
        [cityId]: {
          religionId: `religion-${otherCivId}`,
          conversionCooldownUntilTurn: state.turn + 5,
          conversionCooldownExemptCivId: otherCivId,
        },
      },
    };
    const result = preach(cooling, unitId, cityId, bus);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('city-conversion-cooldown');
  });

  it('the exempt civ (the city\'s own political owner) can still preach through its own cooldown window', () => {
    // Same setup as above, but the cooldown's exempt civ IS the preaching civ (civId owns
    // the city politically; it just flipped religions and civId wants it back
    // immediately) -- this must succeed, preserving "re-convert a flipped city."
    const { state, bus, unitId, cityId, civId, otherCivId } = seedPreachScenario();
    const cooling = {
      ...state,
      cities: { ...state.cities, [cityId]: { ...fixtureValue(state.cities[cityId]), owner: civId } },
      cityFaith: {
        ...fixtureValue(state.cityFaith),
        [cityId]: {
          religionId: `religion-${otherCivId}`,
          conversionCooldownUntilTurn: state.turn + 5,
          conversionCooldownExemptCivId: civId,
        },
      },
    };
    const result = preach(cooling, unitId, cityId, bus);
    expect(result.ok).toBe(true);
  });

  it('canPreachTarget matches preach()\'s own refusal conditions (no drift between UI eligibility and the real gate)', () => {
    const { state, unitId, cityId } = seedPreachScenario({ holyCity: true });
    expect(canPreachTarget(state, unitId, cityId)).toBe(false);
    const ok = seedPreachScenario();
    expect(canPreachTarget(ok.state, ok.unitId, ok.cityId)).toBe(true);
    // @ts-expect-error A snapshot of a missionary cannot authorize an offer. Pass its live roster ID.
    assertType<Parameters<typeof canPreachTarget>[1]>(fixtureValue(ok.state.units[ok.unitId]));
  });
});

describe('occupation passive pressure (#592)', () => {
  it('an occupied city accrues OCCUPATION_ACCRUAL/turn toward the occupier faith', () => {
    const bus = new EventBus();
    const fixture = makeReligionFixture();
    const { civId, otherCivId } = fixture;
    let state = foundReligion(fixture.state, civId, fixture.templeCity, bus);
    const targetPos: HexCoord = { q: 20, r: 20 };
    state = addCity(state, 'occupied-city', civId, targetPos, { occupation: { originalOwnerId: otherCivId, turnsRemaining: 5 } });

    const before = getCityConversionPoints(state.cityFaith?.['occupied-city'], `religion-${civId}`);
    const next = processReligionTurn(state, bus);
    const after = getCityConversionPoints(next.cityFaith?.['occupied-city'], `religion-${civId}`);
    expect(after - before).toBe(OCCUPATION_ACCRUAL);
  });

  it('occupation accrual stops once occupation ends (city.occupation cleared)', () => {
    const bus = new EventBus();
    const fixture = makeReligionFixture();
    const { civId } = fixture;
    let state = foundReligion(fixture.state, civId, fixture.templeCity, bus);
    const targetPos: HexCoord = { q: 20, r: 20 };
    state = addCity(state, 'occupied-city', civId, targetPos); // no occupation field

    const before = getCityConversionPoints(state.cityFaith?.['occupied-city'], `religion-${civId}`);
    const next = processReligionTurn(state, bus);
    const after = getCityConversionPoints(next.cityFaith?.['occupied-city'], `religion-${civId}`);
    expect(after).toBe(before);
  });

  it('occupied city under missionary-zeal + preach converts outright in one call, matching the doubled matrix case', () => {
    const { state, bus, unitId, cityId, civId } = seedPreachScenario({ occupied: true, zeal: true });
    const result = preach(state, unitId, cityId, bus);
    expect(result.ok && result.converted).toBe(true);
    expect(getCityConversionPoints(result.state.cityFaith?.[cityId], `religion-${civId}`)).toBe(0); // bucket cleared/replaced once converted, religionId set directly
  });

  it('occupation accrual respects the anti-flip-flop cooldown just like passive spread and preach', () => {
    // Regression: a city that just converted to religion A must not be immediately
    // grindable toward the occupier's DIFFERENT religion via occupation accrual -- that
    // would be a loophole around the cooldown from the military-conquest side.
    const bus = new EventBus();
    const fixture = makeReligionFixture();
    const { civId, otherCivId } = fixture;
    let state = foundReligion(fixture.state, civId, fixture.templeCity, bus);
    const targetPos: HexCoord = { q: 20, r: 20 };
    state = addCity(state, 'occupied-city', civId, targetPos, { occupation: { originalOwnerId: otherCivId, turnsRemaining: 5 } });
    // City politically owned by civId (the occupier here) already follows a DIFFERENT
    // religion (otherCivId's), and is under a cooldown that exempts otherCivId, not civId.
    state = {
      ...state,
      cityFaith: {
        ...state.cityFaith,
        'occupied-city': {
          religionId: `religion-${otherCivId}`,
          conversionCooldownUntilTurn: state.turn + 5,
          conversionCooldownExemptCivId: otherCivId,
        },
      },
    };

    const before = getCityConversionPoints(state.cityFaith?.['occupied-city'], `religion-${civId}`);
    const next = processReligionTurn(state, bus);
    const after = getCityConversionPoints(next.cityFaith?.['occupied-city'], `religion-${civId}`);
    expect(after).toBe(before);
  });

  it('occupation accrual skips an occupied city that already follows the occupier religion', () => {
    const bus = new EventBus();
    const fixture = makeReligionFixture();
    const { civId, otherCivId } = fixture;
    let state = foundReligion(fixture.state, civId, fixture.templeCity, bus);
    const targetPos: HexCoord = { q: 20, r: 20 };
    state = addCity(state, 'occupied-same-faith', civId, targetPos, { occupation: { originalOwnerId: otherCivId, turnsRemaining: 5 } });
    state = {
      ...state,
      cityFaith: {
        ...state.cityFaith,
        'occupied-same-faith': { religionId: `religion-${civId}` },
      },
    };
    const convertedEvents: unknown[] = [];
    bus.on('religion:city-converted', e => convertedEvents.push(e));

    const next = processReligionTurn(state, bus);
    expect(getCityConversionPoints(next.cityFaith?.['occupied-same-faith'], `religion-${civId}`)).toBe(0);
    expect(convertedEvents).toEqual([]);
  });

  it('getReligionTithesGold ignores razed or missing cities still present in cityFaith', () => {
    const bus = new EventBus();
    const fixture = makeReligionFixture();
    const { civId } = fixture;
    let state = foundReligion(fixture.state, civId, fixture.templeCity, bus);
    state = chooseBoon(state, civId, 'tithes');
    state = {
      ...state,
      cityFaith: {
        ...state.cityFaith,
        'razed-ghost-city': { religionId: `religion-${civId}` },
      },
    };
    expect(getReligionTithesGold(state, civId)).toBe(0);
  });

  it('getReligionTithesGold excludes eliminated civs and getStrongestPressure ignores paused trade routes', () => {
    const bus = new EventBus();
    const fixture = makeReligionFixture();
    const { civId, otherCivId } = fixture;
    let state = foundReligion(fixture.state, civId, fixture.templeCity, bus);
    state = chooseBoon(state, `religion-${civId}`, 'tithes');
    state = addCity(state, 'foreign-follower', otherCivId, { q: 20, r: 20 });
    state = {
      ...state,
      cityFaith: {
        ...state.cityFaith,
        'foreign-follower': { religionId: `religion-${civId}` },
      },
    };
    expect(getReligionTithesGold(state, civId)).toBe(1);

    const elimTarget: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        [otherCivId]: { ...fixtureValue(state.civilizations[otherCivId]), isEliminated: true },
      },
    };
    expect(getReligionTithesGold(elimTarget, civId)).toBe(0);

    const elimOwner: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        [civId]: { ...fixtureValue(state.civilizations[civId]), isEliminated: true },
      },
    };
    expect(getReligionTithesGold(elimOwner, civId)).toBe(0);

    const targetCity = addCity(state, 'remote-target', otherCivId, { q: 25, r: 25 });
    const pausedRouteState: GameState = {
      ...targetCity,
      marketplace: {
        ...targetCity.marketplace!,
        tradeRoutes: [{
          id: 'paused-route',
          fromCityId: fixture.templeCity,
          toCityId: 'remote-target',
          goldPerTrip: 10,
          turnsPerTrip: 3,
          paused: true,
        }],
      },
    };
    expect(getStrongestPressure(pausedRouteState, 'remote-target')).toBeNull();
  });

  it('rejects embarked missionaries in both canPreachTarget and preach', () => {
    const { state, bus, unitId, cityId } = seedPreachScenario();
    const embarked: GameState = {
      ...state,
      units: {
        ...state.units,
        [unitId]: { ...fixtureValue(state.units[unitId]), transportId: 'transport-1' },
      },
    };
    expect(canPreachTarget(embarked, unitId, cityId)).toBe(false);
    const result = preach(embarked, unitId, cityId, bus);
    expect(result).toEqual({ ok: false, state: embarked, reason: 'out-of-range' });
  });

  it('rejects eliminated civs and foreign cities in foundReligion/chooseBoon and ignores stale foreign cities in chooseAiBoon', async () => {
    const { chooseAiBoon } = await import('@/systems/religion-system');
    const bus = new EventBus();
    const fixture = makeReligionFixture();
    const { civId, otherCivId } = fixture;

    const foreignCityState = addCity(fixture.state, 'foreign-city', otherCivId, { q: 10, r: 10 });
    expect(foundReligion(foreignCityState, civId, 'foreign-city', bus)).toBe(foreignCityState);

    const eliminatedState: GameState = {
      ...fixture.state,
      civilizations: {
        ...fixture.state.civilizations,
        [civId]: { ...fixtureValue(fixture.state.civilizations[civId]), isEliminated: true },
      },
    };
    expect(foundReligion(eliminatedState, civId, fixture.templeCity, bus)).toBe(eliminatedState);

    const founded = foundReligion(fixture.state, civId, fixture.templeCity, bus);
    const foundedElim: GameState = {
      ...founded,
      civilizations: {
        ...founded.civilizations,
        [civId]: { ...fixtureValue(founded.civilizations[civId]), isEliminated: true },
      },
    };
    expect(chooseBoon(foundedElim, `religion-${civId}`, 'tithes')).toBe(foundedElim);

    const staleUnrestState: GameState = {
      ...foreignCityState,
      cities: {
        ...foreignCityState.cities,
        'foreign-city': { ...fixtureValue(foreignCityState.cities['foreign-city']), unrestLevel: 2 },
      },
      civilizations: {
        ...foreignCityState.civilizations,
        [civId]: { ...fixtureValue(foreignCityState.civilizations[civId]), cities: ['foreign-city'] },
      },
    };
    expect(chooseAiBoon(staleUnrestState, civId)).toBe('tithes');
  });

  it('ignores non-finite or non-positive delta in applyCityConversionPoints', async () => {
    const { applyCityConversionPoints } = await import('@/systems/religion-system');
    const existing = { religionId: 'religion-other', conversionProgress: { 'religion-a': 20 } };

    expect(applyCityConversionPoints(existing, 'religion-a', Number.NaN)).toEqual({ cityFaith: existing, converted: false });
    expect(applyCityConversionPoints(existing, 'religion-a', 0)).toEqual({ cityFaith: existing, converted: false });
    expect(applyCityConversionPoints(existing, 'religion-a', -15)).toEqual({ cityFaith: existing, converted: false });
    expect(getCityConversionPoints({ religionId: 'religion-other', conversionProgress: { 'religion-a': Number.NaN } }, 'religion-a')).toBe(0);
    expect(getCityConversionPoints({ religionId: 'religion-other', conversionProgress: { 'religion-a': Number.POSITIVE_INFINITY } }, 'religion-a')).toBe(0);
  });

  it('rejects non-finite state.turn in foundReligion and ignores eliminated war opponents in chooseAiBoon', async () => {
    const { chooseAiBoon } = await import('@/systems/religion-system');
    const { state: base, civId, templeCity } = makeReligionFixture();
    const bus = new EventBus();
    const nanTurn = { ...base, turn: Number.NaN };
    expect(foundReligion(nanTurn, civId, templeCity, bus)).toBe(nanTurn);

    const enemyId = Object.keys(base.civilizations).find(id => id !== civId)!;
    const elimEnemyWar = {
      ...base,
      civilizations: {
        ...base.civilizations,
        [civId]: {
          ...fixtureValue(base.civilizations[civId]),
          diplomacy: { ...fixtureValue(base.civilizations[civId]).diplomacy, atWarWith: [enemyId] },
        },
        [enemyId]: { ...fixtureValue(base.civilizations[enemyId]), isEliminated: true },
      },
    };
    expect(chooseAiBoon(elimEnemyWar, civId)).toBe('tithes');
  });

  it('skips occupation faith accrual for cities owned by an eliminated civilization', () => {
    const { state: base, civId, templeCity } = makeReligionFixture();
    const bus = new EventBus();
    const founded = foundReligion(base, civId, templeCity, bus);
    const occupied = addCity(founded, 'occ-city', civId, { q: 10, r: 10 });
    const elimOccupied: GameState = {
      ...occupied,
      cities: {
        ...occupied.cities,
        'occ-city': { ...fixtureValue(occupied.cities['occ-city']), occupation: { originalOwnerId: 'ai-1', turnsRemaining: 3 } },
      },
      civilizations: {
        ...occupied.civilizations,
        [civId]: { ...fixtureValue(occupied.civilizations[civId]), isEliminated: true },
      },
    };
    const after = processReligionTurn(elimOccupied, bus);
    expect(after.cityFaith?.['occ-city']).toBeUndefined();
  });
});

