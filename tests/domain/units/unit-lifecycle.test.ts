import type { WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { UNIT_DESCRIPTIONS } from '@/domain/roster/unit-descriptions.catalog';
import { healUnit } from '@/domain/units/healing.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { resetUnitTurn } from '@/domain/units/unit-reset.turn';
import { moveUnit } from '@/domain/units/low-level-move.commands';
import { getMovementCostForUnit } from '@/domain/units/movement-cost.queries';
import { getBlockingMapEntityAt, getBlockingMapEntityKeys, isBlockingCityFor } from '@/domain/units/movement-legality.queries';
import { getMovementRange, getMovementRangeDetails } from '@/domain/units/movement-range.queries';
import { getUnmovedUnits } from '@/domain/units/order-state.queries';
import { findPath, findPathToCity } from '@/domain/units/pathfinding.queries';
import type { GameMap, GameState } from '@/core/types';
import { generateMap } from '@/engine/worldgen/map-generator';
import { hexKey } from '@/kernel/hex-utils';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { PIRATE_HULL_TYPES } from '@/domain/roster/pirate-hulls.catalog';
import { createEmptyPirateState } from '@/core/pirate-state';
import { createNewGame } from '@/engine/setup/game-state';
import { getMovementBlockerReason } from '@/application/view-models/unit-movement-explainer';
import { explainerState } from '../../systems/helpers/movement-explainer-fixture';
import { owned, ownedDiplomacy, ownedPirates } from '../../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('isBlockingCityFor (#543 export for paradrop reuse)', () => {
  it('blocks a foreign, unallied city', () => {
    const state = {
      civilizations: { 'civ-a': { diplomacy: {} }, 'civ-b': { diplomacy: {} } },
    } as unknown as GameState;
    const unit = { owner: 'civ-a' } as unknown as import('@/core/types').Unit;
    const foreignCity = { owner: 'civ-b' } as unknown as import('@/core/types').City;
    expect(isBlockingCityFor(state, unit, foreignCity)).toBe(true);
  });

  it('does not block the unit\'s own city', () => {
    const state = { civilizations: { 'civ-a': { diplomacy: {} } } } as unknown as GameState;
    const unit = { owner: 'civ-a' } as unknown as import('@/core/types').Unit;
    const ownCity = { owner: 'civ-a' } as unknown as import('@/core/types').City;
    expect(isBlockingCityFor(state, unit, ownCity)).toBe(false);
  });

  it('does not block a foreign city with an active alliance treaty', () => {
    const state = {
      civilizations: {
        'civ-a': { diplomacy: { treaties: [{ type: 'alliance', civA: 'civ-a', civB: 'civ-b' }] } },
        'civ-b': { diplomacy: {} },
      },
    } as unknown as GameState;
    const unit = { owner: 'civ-a' } as unknown as import('@/core/types').Unit;
    const alliedCity = { owner: 'civ-b' } as unknown as import('@/core/types').City;
    expect(isBlockingCityFor(state, unit, alliedCity)).toBe(false);
  });
});

describe('Paratrooper unit definition (#543)', () => {
  it('is a land unit weaker than contemporary Infantry, with paradrop capability', () => {
    // techRequired/requiredTechs/upgradesTo live on TrainableUnitEntry
    // (trainable-units.catalog.ts TRAINABLE_UNITS), not UnitDefinition -- covered by
    // the city.turn.test.ts contract test instead (Task 7).
    const paratrooper = UNIT_DEFINITIONS.paratrooper;
    const infantry = UNIT_DEFINITIONS.infantry;
    expect(paratrooper.domain).toBe('land');
    expect(paratrooper.strength).toBeLessThan(infantry.strength);
    expect(paratrooper.paradrop).toEqual({ range: 4, baseKinds: ['airfield'] });
  });

  it('has a plain-language, mechanically honest description', () => {
    expect(UNIT_DESCRIPTIONS.paratrooper).toMatch(/paradrop/i);
    expect(UNIT_DESCRIPTIONS.paratrooper).not.toMatch(/instant|guaranteed|unstoppable/i);
  });
});

describe('air assault capability wiring (#543 Phase 2)', () => {
  it('Attack Helicopter has the airAssault capability, keyed to helicopter_base', () => {
    expect(UNIT_DEFINITIONS.attack_helicopter.airAssault).toEqual({ baseKinds: ['helicopter_base'] });
  });

  it('Combat Drone (also helicopter_base-eligible) does NOT have the airAssault capability', () => {
    expect(UNIT_DEFINITIONS.combat_drone.airAssault).toBeUndefined();
  });

  it('marks exactly the historical infantry lineage as airAssaultPassengerEligible', () => {
    const eligible = ['musketeer', 'grenadier', 'rifleman', 'machine_gunner', 'infantry', 'mechanized_infantry', 'exosuit_infantry', 'marine', 'paratrooper'] as const;
    for (const type of eligible) {
      expect(UNIT_DEFINITIONS[type].airAssaultPassengerEligible).toBe(true);
    }
    const excluded = ['mobile_aa', 'anti_tank_gun', 'cannon', 'artillery', 'rocket_artillery', 'tank', 'main_battle_tank', 'cavalry', 'settler', 'worker', 'attack_helicopter'] as const;
    for (const type of excluded) {
      expect(UNIT_DEFINITIONS[type].airAssaultPassengerEligible).toBeUndefined();
    }
  });
});

describe('attack_helicopter air assault description honesty (#543 Phase 2)', () => {
  it('describes Air Assault as an action, not persistent cargo/embarkation', () => {
    const description = UNIT_DESCRIPTIONS.attack_helicopter;
    expect(description).toMatch(/air assault/i);
    expect(description).not.toMatch(/load|carries|aboard|embark/i);
  });
});

describe('Naval Strike Aircraft (#582)', () => {
  it('is a carrier-capable, non-intercepting strike aircraft weaker than the era-10 fighters', () => {
    const strike = UNIT_DEFINITIONS.naval_strike_aircraft;
    const jetFighter = UNIT_DEFINITIONS.jet_fighter;
    expect(strike.domain).toBe('air');
    expect(strike.strength).toBeLessThan(jetFighter.strength);
    expect(strike.airOperation).toEqual({
      baseKinds: ['airfield', 'carrier'], operationalRange: 4, ferryRange: 8,
      missions: ['strike', 'rebase'], carrierEligible: true,
    });
  });

  it('has a plain-language, mechanically honest description that clarifies it cannot intercept (not merely omits the word)', () => {
    const description = UNIT_DESCRIPTIONS.naval_strike_aircraft;
    expect(description).toMatch(/ships/i);
    expect(description).not.toMatch(/\bcan intercept|able to intercept/i);
    expect(description).toMatch(/cannot intercept/i);
  });
});

describe('Maritime Patrol Aircraft (#582)', () => {
  it('is a non-combat, carrier- and airfield-capable patrol aircraft, two-tech gated', () => {
    const patrol = UNIT_DEFINITIONS.maritime_patrol_aircraft;
    expect(patrol.strength).toBe(0);
    expect(patrol.attackProfile).toBeUndefined();
    expect(patrol.airOperation).toEqual({
      baseKinds: ['airfield', 'carrier'], operationalRange: 5, ferryRange: 10,
      missions: ['patrol', 'rebase'], carrierEligible: true,
    });
  });

  it('has a plain-language description that does not claim passive/idle detection', () => {
    const description = UNIT_DESCRIPTIONS.maritime_patrol_aircraft;
    expect(description).toMatch(/searches|patrol/i);
    expect(description).not.toMatch(/passively|automatically detects/i);
  });
});

describe('Supercarrier (#582)', () => {
  it('is a bigger-deck naval hull with no speed advantage over Carrier', () => {
    const supercarrier = UNIT_DEFINITIONS.supercarrier;
    const carrier = UNIT_DEFINITIONS.carrier;
    expect(supercarrier.carrierDeckCapacity).toBe(3);
    expect(carrier.carrierDeckCapacity).toBe(2);
    expect(supercarrier.movementPoints).toBe(carrier.movementPoints);
    expect(supercarrier.strength).toBeGreaterThan(carrier.strength);
  });

  it('Carrier upgrades into Supercarrier and is no longer terminal', () => {
    const entry = TRAINABLE_UNITS.find(u => u.type === 'carrier')!;
    expect(entry.upgradesTo).toBe('supercarrier');
    expect(entry.obsoletedByTech).toBe('ocean-robotics');
  });
});

describe('Trebuchet catalog contract (#684)', () => {
  it('defines the slow city-focused Era-4 bombard unit', () => {
    expect(UNIT_DEFINITIONS.trebuchet).toMatchObject({
      strength: 27,
      movementPoints: 1,
      productionCost: 125,
      attackProfile: { kind: 'bombard', range: 2, targets: ['unit', 'city'] },
    });
    expect(TRAINABLE_UNITS.find(unit => unit.type === 'trebuchet')).toMatchObject({
      techRequired: 'siege-warfare',
      requiredTechs: ['fortresses'],
      upgradesTo: 'cannon',
    });
  });
});

describe('Rocket Artillery catalog contract (#686)', () => {
  it('defines the Rocketry-gated range-three siege successor with bounded saturation capability', () => {
    expect(UNIT_DEFINITIONS.rocket_artillery).toMatchObject({
      strength: 57,
      movementPoints: 2,
      productionCost: 260,
      attackProfile: { kind: 'bombard', range: 3, targets: ['unit', 'city'] },
      splash: { damageFraction: 0.25, maxTargets: 2 },
    });
    expect(TRAINABLE_UNITS.find(unit => unit.type === 'rocket_artillery')).toMatchObject({
      techRequired: 'rocketry',
    });
  });
});

describe('Missile Cruiser catalog contract (#689)', () => {
  it('defines the three-tech-gated fleet air-defense successor', () => {
    const type = 'missile_cruiser' as import('@/core/types').UnitType;
    expect(UNIT_DEFINITIONS[type]).toMatchObject({
      strength: 70, movementPoints: 5, visionRange: 3, productionCost: 285,
      domain: 'naval', waterAccess: 'ocean',
      attackProfile: { kind: 'ranged', range: 3, targets: ['unit', 'city'] },
      airDefenseProvider: { radius: 1, defenseModifier: 10, stackingGroup: 'ground-air-defense', protectedDomains: ['naval'] },
    });
    expect(TRAINABLE_UNITS.find(unit => unit.type === type)).toMatchObject({
      techRequired: 'carrier-warfare', requiredTechs: ['radar-systems', 'rocketry'], coastalRequired: true,
    });
  });
});

function zocRangeState(): GameState {
  const state = createNewGame(undefined, 'zoc-range', 'small');
  const mover = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'mover', movementPointsLeft: 2 };
  const enemy = { ...createUnit('warrior', 'ai-1', { q: 2, r: -1 }, mkC()), id: 'enemy' };
  state.units = { mover, enemy };
  owned(state.civilizations, 'player').units = ['mover'];
  ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
  for (const key of ['0,0', '1,0', '2,0', '2,-1']) {
    owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'plains' };
  }
  return state;
}

describe('getMovementRangeDetails zone of control', () => {
  it('keeps the legal entry but does not extend movement beyond it', () => {
    const state = zocRangeState();
    const range = getMovementRangeDetails(state, 'mover');

    expect(range.reachable.map(hexKey)).toContain('1,0');
    expect(range.zocLimited.map(hexKey)).toContain('1,0');
    expect(range.reachable.map(hexKey)).not.toContain('2,0');
  });
});

// #843: an undefended (no garrison unit) foreign city radiates no Zone of Control,
// unlike a hostile unit -- these tests prove the BFS treats it as a blocking obstacle
// anyway, via getBlockingMapEntityAt/getBlockingMapEntityKeys, instead of ordinary
// walkable terrain. The city always sits at (2,0); `moverPosition` controls whether the
// mover starts already adjacent to it (1,0) or 2+ hexes away (0,0).
//
// IMPORTANT (found during implementation, see #843 plan Task 6 correction): a blocking
// entity's own tile must behave EXACTLY like a hostile unit's tile under Zone of Control --
// reachable ONLY when the mover is already directly adjacent to it *before* this action,
// never via "I have enough movement points to get within striking distance." An earlier
// version of this fix added the city to `reachable` whenever the BFS visited it regardless
// of hop count (matching only "don't walk past it", not "don't treat it as reachable from
// far away"), which left the original bug half-fixed: a mover 2 hexes away with 3 movement
// points still saw the city highlighted as reachable, and tapping it still produced the
// "Move adjacent, then use the city assault action" rejection instead of a plain move --
// the exact symptom from the original report. The regression tests below assert the
// corrected, adjacency-gated behavior; a prior version of this file asserted the opposite
// (that the city stays reachable from 2+ hexes away) and that assertion was itself the bug.
function undefendedCityRangeState(
  moverPosition: { q: number; r: number } = { q: 0, r: 0 },
  movementPointsLeft = 3,
): GameState {
  const state = createNewGame(undefined, 'undefended-city-range', 'small');
  const mover = { ...createUnit('scout', 'player', moverPosition, mkC()), id: 'mover', movementPointsLeft };
  state.units = { mover };
  owned(state.civilizations, 'player').units = ['mover'];
  ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
  for (const key of ['0,0', '1,0', '2,0', '3,0']) {
    owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'plains' };
  }
  const city = foundCity('ai-1', { q: 2, r: 0 }, state.map, state.idCounters);
  city.id = 'undefended-city';
  state.cities = { [city.id]: city };
  owned(state.civilizations, 'ai-1').cities = [city.id];
  return state;
}

describe('#843 getMovementRangeDetails vs undefended foreign city', () => {
  it('marks an already-adjacent undefended enemy city reachable but does not walk past it', () => {
    // Exactly 1 movement point -- just enough to step onto the city, with no budget left
    // over to reach (3,0) by some unrelated route that never touches the city. This isolates
    // "walked through the city" from "took a legal detour with leftover movement."
    const state = undefendedCityRangeState({ q: 1, r: 0 }, 1); // adjacent to the city at (2,0)
    const range = getMovementRangeDetails(state, 'mover');
    const keys = range.reachable.map(hexKey);

    expect(keys).toContain('2,0'); // the city itself, reachable for assault
    expect(keys).not.toContain('3,0'); // BFS must not walk through the city
  });

  it('does NOT mark a 2+-hexes-away undefended city reachable, even with enough movement to approach it', () => {
    // This is the exact reported scenario: 2 hexes from the city with 3 movement points --
    // enough to reach adjacency this turn, but the city must not be shown/treated as
    // reachable until the mover is actually standing next to it.
    const state = undefendedCityRangeState({ q: 0, r: 0 });
    const range = getMovementRangeDetails(state, 'mover');
    const keys = range.reachable.map(hexKey);

    expect(keys).toContain('1,0'); // the ordinary approach tile remains a normal move
    expect(keys).not.toContain('2,0'); // the city itself must not be "reachable" yet
    expect(keys).not.toContain('3,0'); // and definitely not anything beyond it
  });

  it('does not mark the city zoc-limited (it is blocked by the city, not ZOC)', () => {
    const state = undefendedCityRangeState({ q: 1, r: 0 });
    const range = getMovementRangeDetails(state, 'mover');
    expect(range.zocLimited.map(hexKey)).not.toContain('2,0');
  });

  it('leaves an allied foreign city fully passable, matching validateUnitMove', () => {
    const state = undefendedCityRangeState({ q: 0, r: 0 });
    ownedDiplomacy(owned(state.civilizations, 'player')).treaties.push({
      type: 'alliance', civA: 'player', civB: 'ai-1', turnsRemaining: 5,
    });
    const range = getMovementRangeDetails(state, 'mover');
    const keys = range.reachable.map(hexKey);

    expect(keys).toContain('2,0');
    expect(keys).toContain('3,0'); // BFS walks straight through an allied city
  });
});

describe('#843 getMovementRange vs undefended foreign city (blockingKeys param)', () => {
  it('remains unfixed for callers that omit blockingKeys entirely (back-compat)', () => {
    // Existing callers that never pass blockingKeys keep their old (buggy) behavior --
    // this documents that omitting the param is a structural no-op, not a silent fix, so a
    // future caller of getMovementRange must opt in via blockingKeys to get the #843 fix.
    const state = undefendedCityRangeState({ q: 0, r: 0 });
    const unit = state.units.mover;
    const occupancy = { unitIdsByHex: {}, ownersByUnitId: {} };
    const range = getMovementRange(fixtureValue(unit), state.map, occupancy.unitIdsByHex, occupancy.ownersByUnitId, undefined, {});
    expect(range.map(hexKey)).toContain('3,0');
  });

  it('includes the city only when the mover starts directly adjacent to it', () => {
    const state = undefendedCityRangeState({ q: 1, r: 0 }, 1);
    const unit = state.units.mover;
    const occupancy = { unitIdsByHex: {}, ownersByUnitId: {} };
    const blockingKeys = getBlockingMapEntityKeys(state, fixtureValue(unit));
    expect(blockingKeys.has('2,0')).toBe(true);

    const range = getMovementRange(fixtureValue(unit), state.map, occupancy.unitIdsByHex, occupancy.ownersByUnitId, undefined, {}, blockingKeys);
    const keys = range.map(hexKey);
    expect(keys).toContain('2,0');
    expect(keys).not.toContain('3,0');
  });

  it('excludes the city entirely when the mover is 2+ hexes away, even with blockingKeys supplied', () => {
    const state = undefendedCityRangeState({ q: 0, r: 0 });
    const unit = state.units.mover;
    const occupancy = { unitIdsByHex: {}, ownersByUnitId: {} };
    const blockingKeys = getBlockingMapEntityKeys(state, fixtureValue(unit));

    const range = getMovementRange(fixtureValue(unit), state.map, occupancy.unitIdsByHex, occupancy.ownersByUnitId, undefined, {}, blockingKeys);
    const keys = range.map(hexKey);
    expect(keys).not.toContain('2,0');
    expect(keys).not.toContain('3,0');
  });
});

describe('#843 getBlockingMapEntityAt', () => {
  it('reports the foreign city at its own coordinate regardless of the mover\'s distance from it', () => {
    // getBlockingMapEntityAt itself is a pure "is this coordinate blocking" lookup with no
    // adjacency concept -- the distance gate lives in the BFS callers (getMovementRange/
    // getMovementRangeDetails), not here, so this must return the same result regardless of
    // where the mover currently stands.
    const state = undefendedCityRangeState({ q: 0, r: 0 });
    const unit = state.units.mover;
    expect(getBlockingMapEntityAt(state, fixtureValue(unit), { q: 2, r: 0 })).toEqual({
      reason: 'foreign-city', entityId: 'undefended-city',
    });
  });

  it('returns null for a coordinate with no city', () => {
    const state = undefendedCityRangeState();
    const unit = state.units.mover;
    expect(getBlockingMapEntityAt(state, fixtureValue(unit), { q: 1, r: 0 })).toBeNull();
  });

  it('returns null for an allied foreign city', () => {
    const state = undefendedCityRangeState();
    ownedDiplomacy(owned(state.civilizations, 'player')).treaties.push({
      type: 'alliance', civA: 'player', civB: 'ai-1', turnsRemaining: 5,
    });
    const unit = state.units.mover;
    expect(getBlockingMapEntityAt(state, fixtureValue(unit), { q: 2, r: 0 })).toBeNull();
  });

  it('returns null for the unit\'s own city', () => {
    const state = undefendedCityRangeState();
    owned(state.cities, 'undefended-city').owner = 'player';
    const unit = state.units.mover;
    expect(getBlockingMapEntityAt(state, fixtureValue(unit), { q: 2, r: 0 })).toBeNull();
  });

  // #843 root-cause review: the bug applies identically to minor-civ (city-state) cities, not
  // just major-civ ones -- resolveSelectedUnitTapIntent's cityAtTarget lookup is generic across
  // state.cities regardless of owner kind, and so is getBlockingMapEntityAt. This was asserted
  // in the root-cause writeup but never had its own automated proof; this closes that gap.
  it('blocks an undefended minor-civ (city-state) city the same as a major-civ one', () => {
    const state = undefendedCityRangeState({ q: 0, r: 0 });
    owned(state.cities, 'undefended-city').owner = 'mc-warriors';
    const unit = state.units.mover;

    expect(getBlockingMapEntityAt(state, fixtureValue(unit), { q: 2, r: 0 })).toEqual({
      reason: 'foreign-city', entityId: 'undefended-city',
    });
    expect(getMovementRangeDetails(state, 'mover').reachable.map(hexKey)).not.toContain('2,0');
  });
});

// #843 hot-seat regression: blocking must key off the ACTING unit's owner, never
// state.currentPlayer (CLAUDE.md's Hot Seat rule -- "NEVER hardcode ownership checks,
// always use the acting unit's owner"). Two human-controlled civs share the device and
// take turns; state.currentPlayer flips between their turns. Civ B's undefended city must
// block civ A's unit identically regardless of which civ's seat happens to be active when
// the check runs.
function hotSeatCityBlockState(activePlayer: 'civ-a' | 'civ-b'): GameState {
  const state = createNewGame(undefined, 'hot-seat-city-block', 'small');
  state.hotSeat = {
    playerCount: 2,
    mapSize: 'small',
    players: [
      { name: 'Player One', slotId: 'civ-a', civType: 'rome', isHuman: true },
      { name: 'Player Two', slotId: 'civ-b', civType: 'egypt', isHuman: true },
    ],
  };
  state.currentPlayer = activePlayer;
  for (const key of ['0,0', '1,0', '2,0']) {
    owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'plains' };
  }
  const mover = { ...createUnit('scout', 'civ-a', { q: 0, r: 0 }, mkC()), id: 'mover', movementPointsLeft: 1 };
  state.units = { mover };
  state.civilizations['civ-a'] = {
    ...fixtureValue(state.civilizations.player), id: 'civ-a', name: 'Civ A', isHuman: true, units: ['mover'], cities: [],
  };
  state.civilizations['civ-b'] = {
    ...fixtureValue(state.civilizations['ai-1']), id: 'civ-b', name: 'Civ B', isHuman: true, units: [], cities: [],
  };
  delete state.civilizations.player;
  delete state.civilizations['ai-1'];
  ownedDiplomacy(owned(state.civilizations, 'civ-a')).atWarWith = ['civ-b'];
  ownedDiplomacy(owned(state.civilizations, 'civ-b')).atWarWith = ['civ-a'];
  const city = foundCity('civ-b', { q: 1, r: 0 }, state.map, state.idCounters);
  city.id = 'civ-b-city';
  state.cities = { [city.id]: city };
  owned(state.civilizations, 'civ-b').cities = [city.id];
  return state;
}

describe('#843 hot-seat: blocking follows the acting unit\'s owner, not state.currentPlayer', () => {
  it('blocks civ A\'s unit from civ B\'s undefended city while civ A\'s seat is active', () => {
    const state = hotSeatCityBlockState('civ-a');
    const unit = state.units.mover;
    expect(getBlockingMapEntityAt(state, fixtureValue(unit), { q: 1, r: 0 })).toEqual({
      reason: 'foreign-city', entityId: 'civ-b-city',
    });
    expect(getMovementRangeDetails(state, 'mover').reachable.map(hexKey)).toContain('1,0');
  });

  it('gives the identical result once civ B\'s seat becomes active, for the same civ-A unit', () => {
    // Only state.currentPlayer changes between these two states -- the acting unit (civ A's
    // scout) and its owner are identical. A currentPlayer-keyed implementation would (wrongly)
    // change its answer here; an owner-keyed one must not.
    const stillCivAsTurn = hotSeatCityBlockState('civ-a');
    const nowCivBsTurn = hotSeatCityBlockState('civ-b');
    const unitDuringA = stillCivAsTurn.units.mover;
    const unitDuringB = nowCivBsTurn.units.mover;

    expect(getBlockingMapEntityAt(nowCivBsTurn, fixtureValue(unitDuringB), { q: 1, r: 0 }))
      .toEqual(getBlockingMapEntityAt(stillCivAsTurn, fixtureValue(unitDuringA), { q: 1, r: 0 }));
    expect(getMovementRangeDetails(nowCivBsTurn, 'mover').reachable.map(hexKey))
      .toEqual(getMovementRangeDetails(stillCivAsTurn, 'mover').reachable.map(hexKey));
  });
});

// #845: the same hot-seat requirement, but for barbarian camps -- both hot-seat civs
// (neither of which is 'barbarian') must be blocked identically by the same undefended camp
// regardless of which civ's seat is currently active.
function hotSeatCampBlockState(activePlayer: 'civ-a' | 'civ-b'): GameState {
  const state = createNewGame(undefined, 'hot-seat-camp-block', 'small');
  state.hotSeat = {
    playerCount: 2,
    mapSize: 'small',
    players: [
      { name: 'Player One', slotId: 'civ-a', civType: 'rome', isHuman: true },
      { name: 'Player Two', slotId: 'civ-b', civType: 'egypt', isHuman: true },
    ],
  };
  state.currentPlayer = activePlayer;
  for (const key of ['0,0', '1,0', '2,0']) {
    owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'plains' };
  }
  const mover = { ...createUnit('scout', 'civ-a', { q: 0, r: 0 }, mkC()), id: 'mover', movementPointsLeft: 1 };
  state.units = { mover };
  state.civilizations['civ-a'] = {
    ...fixtureValue(state.civilizations.player), id: 'civ-a', name: 'Civ A', isHuman: true, units: ['mover'], cities: [],
  };
  state.civilizations['civ-b'] = {
    ...fixtureValue(state.civilizations['ai-1']), id: 'civ-b', name: 'Civ B', isHuman: true, units: [], cities: [],
  };
  delete state.civilizations.player;
  delete state.civilizations['ai-1'];
  // Clear the procedurally-generated cities from createNewGame's default 'player'/'ai-1'
  // civs -- otherwise one may sit at/near (1,0) and shadow the camp this test cares about.
  state.cities = {};
  state.barbarianCamps = {
    'camp-1': { id: 'camp-1', position: { q: 1, r: 0 }, strength: 10, spawnCooldown: 3 },
  };
  return state;
}

describe('#845 hot-seat: camp blocking follows the acting unit\'s owner, not state.currentPlayer', () => {
  it('blocks civ A\'s unit from an undefended camp while civ A\'s seat is active', () => {
    const state = hotSeatCampBlockState('civ-a');
    const unit = state.units.mover;
    expect(getBlockingMapEntityAt(state, fixtureValue(unit), { q: 1, r: 0 })).toEqual({
      reason: 'barbarian-camp', entityId: 'camp-1',
    });
  });

  it('gives the identical result once civ B\'s seat becomes active, for the same civ-A unit', () => {
    const stillCivAsTurn = hotSeatCampBlockState('civ-a');
    const nowCivBsTurn = hotSeatCampBlockState('civ-b');
    const unitDuringA = stillCivAsTurn.units.mover;
    const unitDuringB = nowCivBsTurn.units.mover;

    expect(getBlockingMapEntityAt(nowCivBsTurn, fixtureValue(unitDuringB), { q: 1, r: 0 }))
      .toEqual(getBlockingMapEntityAt(stillCivAsTurn, fixtureValue(unitDuringA), { q: 1, r: 0 }));
    expect(getMovementRangeDetails(nowCivBsTurn, 'mover').reachable.map(hexKey))
      .toEqual(getMovementRangeDetails(stillCivAsTurn, 'mover').reachable.map(hexKey));
  });
});

// #965: a pirate faction's coastal-enclave headquarters anchors on a LAND tile
// (pirate-factions design: "a legal non-city land tile adjacent to navigable
// coastal water ... naval assault occurs from an adjacent water tile"). Before
// this fix, that land anchor was invisible to getBlockingMapEntityAt/Keys -- it
// only knew about state.cities and state.barbarianCamps -- so land units walked
// straight onto the enclave and stacked there, and nothing ever razed it. The
// intended contract, per the design and the issue: land units cannot enter or
// assault the enclave at all; it is impassable to them until a warship destroys
// it from the sea. Unlike a foreign city or a barbarian camp, its anchor is
// therefore NEVER a reachable tap target for a land unit -- not even from direct
// adjacency -- because there is no land action to offer there.
function enclaveBlockState(
  moverPosition: { q: number; r: number } = { q: 0, r: 0 },
  movementPointsLeft = 3,
): WorkingState {
  const state = createNewGame(undefined, 'pirate-enclave-block', 'small');
  const mover = { ...createUnit('scout', 'player', moverPosition, mkC()), id: 'mover', movementPointsLeft };
  state.units = { mover };
  owned(state.civilizations, 'player').units = ['mover'];
  state.cities = {};
  for (const key of ['0,0', '1,0', '2,0', '3,0']) {
    owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'plains' };
  }
  state.pirates = createEmptyPirateState();
  ownedPirates(state).factions['pirate-1'] = {
    id: 'pirate-1', name: 'The Salt Reavers', spawnedRound: 1, behavior: 'raiding',
    maritimeStage: 2, notoriety: 2, shipIds: [],
    headquarters: { kind: 'coastal-enclave', position: { q: 2, r: 0 }, integrity: 100, maxIntegrity: 100 },
    tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null,
    transitionGuards: { emittedEventKeys: [] },
  };
  return state;
}

describe('#965 pirate coastal-enclave anchor blocks land units', () => {
  it('getBlockingMapEntityAt reports the enclave at its land anchor for a non-pirate land unit', () => {
    const state = enclaveBlockState();
    expect(getBlockingMapEntityAt(state, fixtureValue(state.units.mover), { q: 2, r: 0 })).toEqual({
      reason: 'pirate-enclave', entityId: 'pirate-1',
    });
  });

  it('does not block that faction\'s own unit from its own enclave anchor', () => {
    const state = enclaveBlockState();
    const pirateUnit = { ...fixtureValue(state.units.mover), id: 'reaver', owner: 'pirate-1' };
    state.units.reaver = pirateUnit;
    expect(getBlockingMapEntityAt(state, pirateUnit, { q: 2, r: 0 })).toBeNull();
  });

  it('getBlockingMapEntityKeys includes the enclave anchor for a land unit', () => {
    const state = enclaveBlockState();
    expect(getBlockingMapEntityKeys(state, fixtureValue(state.units.mover)).has('2,0')).toBe(true);
  });

  it('getMovementRangeDetails never marks the enclave anchor reachable, even from direct adjacency', () => {
    // 1 movement point: just enough to step onto an adjacent tile, with no budget
    // to reach (3,0) by any detour -- isolates "walked through the enclave" from
    // "took a legal route around it with leftover movement" (mirrors #843).
    const adjacent = enclaveBlockState({ q: 1, r: 0 }, 1); // mover stands directly next to the enclave at (2,0)
    const keys = getMovementRangeDetails(adjacent, 'mover').reachable.map(hexKey);
    expect(keys).toContain('0,0'); // ordinary retreat tile is still a normal move
    expect(keys).not.toContain('2,0'); // no land assault action -> never a tap target
    expect(keys).not.toContain('3,0'); // and the BFS must not walk through it
  });

  it('getMovementBlockerReason explains the enclave must be assaulted by sea', () => {
    // #1025 MR4: the explainer now derives the blocking entity from state itself,
    // rather than the caller passing it in.
    const state = enclaveBlockState({ q: 1, r: 0 });
    // #1002: the explanation is scoped to the owner's knowledge — the enclave must be explored.
    for (const key of ['0,0', '1,0', '2,0', '3,0']) owned(owned(state.civilizations, 'player'), 'visibility').tiles[key] = 'visible';
    const reason = getMovementBlockerReason(state, 'mover', { q: 2, r: 0 });
    expect(reason?.code).toBe('pirate-enclave');
    expect(reason?.message.toLowerCase()).toMatch(/sea|warship|ship/);
  });

  it('keys the block off the acting unit\'s owner, not state.currentPlayer (hot-seat safe)', () => {
    const state = enclaveBlockState({ q: 1, r: 0 });
    const asPlayerTurn = getBlockingMapEntityAt(state, fixtureValue(state.units.mover), { q: 2, r: 0 });
    state.currentPlayer = 'ai-1'; // a different seat becomes active; the acting unit is unchanged
    const asOtherTurn = getBlockingMapEntityAt(state, fixtureValue(state.units.mover), { q: 2, r: 0 });
    expect(asOtherTurn).toEqual(asPlayerTurn);
    expect(asOtherTurn).toEqual({ reason: 'pirate-enclave', entityId: 'pirate-1' });
  });
});

function createWrappedGrasslandMap(width: number, height: number): Draft<GameMap> {
  const tiles: Draft<GameMap['tiles']> = {};
  for (let q = 0; q < width; q++) {
    for (let r = 0; r < height; r++) {
      tiles[hexKey({ q, r })] = {
        coord: { q, r },
        terrain: 'grassland',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        owner: null,
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
      };
    }
  }

  return {
    width,
    height,
    wrapsHorizontally: true,
    tiles,
    rivers: [],
  };
}

function createStackCorridorMap(): Draft<GameMap> {
  const tiles: Draft<GameMap['tiles']> = {};
  for (let q = 0; q < 5; q++) {
    for (let r = 0; r < 3; r++) {
      const isCorridor = r === 1 && q >= 1 && q <= 3;
      tiles[hexKey({ q, r })] = {
        coord: { q, r },
        terrain: isCorridor ? 'grassland' : 'mountain',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        owner: null,
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
      };
    }
  }

  return {
    width: 5,
    height: 3,
    wrapsHorizontally: false,
    tiles,
    rivers: [],
  };
}

function createRiverDetourMap(): Draft<GameMap> {
  const coords = [
    { q: 0, r: 0 },
    { q: 1, r: 0 },
    { q: 2, r: 0 },
    { q: 0, r: 1 },
    { q: 1, r: 1 },
  ];
  const tiles = Object.fromEntries(coords.map(coord => [hexKey(coord), {
    coord,
    terrain: 'grassland' as const,
    elevation: 'lowland' as const,
    resource: null,
    improvement: 'none' as const,
    owner: null,
    improvementTurnsLeft: 0,
    hasRiver: false,
    wonder: null,
  }]));

  return {
    width: 3,
    height: 2,
    wrapsHorizontally: false,
    tiles,
    rivers: [
      { from: { q: 0, r: 0 }, to: { q: 1, r: 0 } },
      { from: { q: 1, r: 0 }, to: { q: 2, r: 0 } },
    ],
  };
}

describe('createUnit', () => {
  it('creates a unit with full movement points', () => {
    const unit = createUnit('warrior', 'p1', { q: 5, r: 5 }, mkC());
    expect(unit.type).toBe('warrior');
    expect(unit.owner).toBe('p1');
    expect(unit.position).toEqual({ q: 5, r: 5 });
    expect(unit.movementPointsLeft).toBe(UNIT_DEFINITIONS.warrior.movementPoints);
    expect(unit.health).toBe(100);
  });

  it('creates workers with two default charges', () => {
    const worker = createUnit('worker', 'player', { q: 0, r: 0 }, mkC());

    expect(worker.chargesRemaining).toBe(2);
  });

  it('applies a persistent viking movement bonus', () => {
    const unit = createUnit(
      'warrior',
      'p1',
      { q: 5, r: 5 },
      mkC(),
      { type: 'naval_raiding', movementBonus: 1, coastalVisionBonus: 1 },
    );
    expect(unit.movementPointsLeft).toBe(UNIT_DEFINITIONS.warrior.movementPoints + 1);
    expect(resetUnitTurn(unit).movementPointsLeft).toBe(UNIT_DEFINITIONS.warrior.movementPoints + 1);
  });
});

describe('resetUnitTurn (#542 revealedThisTurn clearing)', () => {
  it('clears revealedThisTurn, matching how skippedTurn and interceptedTurn already clear', () => {
    const unit = { ...createUnit('submarine', 'p1', { q: 0, r: 0 }, mkC()), revealedThisTurn: true as const };

    expect(resetUnitTurn(unit).revealedThisTurn).toBeUndefined();
  });

  it('leaves a submarine with no revealedThisTurn set unaffected', () => {
    const unit = createUnit('submarine', 'p1', { q: 0, r: 0 }, mkC());

    expect(resetUnitTurn(unit).revealedThisTurn).toBeUndefined();
  });
});

describe('hostile-only unit definitions', () => {
  const HOSTILE_ONLY_UNIT_TYPES = new Set(['rogue_handler', 'rogue_elephant']);
  // #544 MR3: great_general is civ-owned (not hostile) but shares the same
  // "spawned exclusively by a dedicated system, never city-trained" shape —
  // see .claude/rules/game-systems.md's beast-unit exception.
  const SYSTEM_SPAWNED_ONLY_UNIT_TYPES = new Set(['great_general']);
  function unexpectedUntrainableTypes(
    definitions: Record<string, { productionCost: number }>,
    trainableTypes: Set<string>,
  ): string[] {
    return Object.entries(definitions)
      .filter(([type]) => !trainableTypes.has(type))
      .filter(([type, definition]) =>
        definition.productionCost !== 0
          || (!type.startsWith('beast_') && !type.startsWith('pirate_')
            && !HOSTILE_ONLY_UNIT_TYPES.has(type) && !SYSTEM_SPAWNED_ONLY_UNIT_TYPES.has(type)),
      )
      .map(([type]) => type)
      .sort();
  }

  // era-12 units: both cyber_unit and stealth_bomber are now in TRAINABLE_UNITS (Task 3)
  const ERA_12_PENDING_TRAINABLE: Set<string> = new Set([]);

  it('permits only explicit beast, pirate, and crisis zero-cost units outside city training', () => {
    const trainableTypes = new Set([
      ...TRAINABLE_UNITS.map(unit => unit.type),
      ...ERA_12_PENDING_TRAINABLE,
    ]);
    expect(unexpectedUntrainableTypes(UNIT_DEFINITIONS, trainableTypes)).toEqual([]);
    for (const type of PIRATE_HULL_TYPES) expect(trainableTypes.has(type)).toBe(false);
  });

  it('still rejects an ordinary zero-cost unit omitted from the trainable catalog', () => {
    const trainableTypes = new Set(TRAINABLE_UNITS.map(unit => unit.type));
    expect(unexpectedUntrainableTypes({
      ...UNIT_DEFINITIONS,
      forgotten_patrol_boat: { productionCost: 0 },
    }, trainableTypes)).toContain('forgotten_patrol_boat');
  });
});

describe('getUnmovedUnits', () => {
  it('excludes loaded cargo and busy workers from units needing orders', () => {
    const idleWarrior = createUnit('warrior', 'player', { q: 0, r: 0 }, mkC());
    idleWarrior.id = 'idle-warrior';
    const busyWorker = createUnit('worker', 'player', { q: 1, r: 0 }, mkC());
    busyWorker.id = 'busy-worker';
    busyWorker.workerTask = { action: 'farm', coord: { q: 1, r: 0 } };
    const loadedWarrior = createUnit('warrior', 'player', { q: 2, r: 0 }, mkC());
    loadedWarrior.id = 'loaded-warrior';
    loadedWarrior.transportId = 'transport-1';

    expect(getUnmovedUnits({
      [idleWarrior.id]: idleWarrior,
      [busyWorker.id]: busyWorker,
      [loadedWarrior.id]: loadedWarrior,
    }, 'player').map(unit => unit.id)).toEqual(['idle-warrior']);
  });

  it('excludes aircraft that are assigned to an air base from units needing orders', () => {
    const basedBiplane = createUnit('biplane', 'player', { q: 0, r: 0 }, mkC());
    basedBiplane.id = 'based-biplane';
    basedBiplane.airBase = { kind: 'city', cityId: 'airfield' };

    expect(getUnmovedUnits({ [basedBiplane.id]: basedBiplane }, 'player')).toEqual([]);
  });
});

describe('getMovementRange', () => {
  let map: GameMap;

  beforeAll(() => {
    map = generateMap(30, 30, 'move-test');
  });

  it('returns reachable hexes for a unit', () => {
    const landTile = Object.values(map.tiles).find(
      t => t.terrain === 'grassland' || t.terrain === 'plains'
    )!;
    const unit = createUnit('scout', 'p1', landTile.coord, mkC());
    const range = getMovementRange(unit, map, {});
    expect(range.length).toBeGreaterThan(0);
    expect(range.length).toBeGreaterThanOrEqual(1);
  });

  it('includes enemy-occupied tiles in range for attack', () => {
    const landTile = Object.values(map.tiles).find(
      t => t.terrain === 'grassland' || t.terrain === 'plains'
    )!;
    const unit = createUnit('warrior', 'p1', landTile.coord, mkC());
    // Find a neighbor tile that's also passable
    const neighborTiles = Object.values(map.tiles).filter(t =>
      (t.terrain === 'grassland' || t.terrain === 'plains') &&
      Math.abs(t.coord.q - landTile.coord.q) + Math.abs(t.coord.r - landTile.coord.r) <= 2
    );
    const enemyTile = neighborTiles.find(t => hexKey(t.coord) !== hexKey(landTile.coord));
    if (!enemyTile) throw new Error('fixture precondition failed: enemyTile');

    const enemyKey = hexKey(enemyTile.coord);
    const unitPositions: Record<string, string> = {
      [hexKey(landTile.coord)]: unit.id,
      [enemyKey]: 'enemy1',
    };
    const unitOwners: Record<string, string> = {
      [unit.id]: 'p1',
      'enemy1': 'barbarian',
    };
    const range = getMovementRange(unit, map, unitPositions, unitOwners);
    const keys = range.map(h => hexKey(h));
    expect(keys).toContain(enemyKey);
  });

  it('includes same-owner occupied tiles as stackable movement destinations', () => {
    const map = createWrappedGrasslandMap(5, 3);
    const unit = createUnit('warrior', 'p1', { q: 1, r: 1 }, mkC());
    const friendly = createUnit('worker', 'p1', { q: 2, r: 1 }, mkC());
    friendly.id = 'friendly-worker';

    const range = getMovementRange(unit, map, {
      [hexKey(unit.position)]: [unit.id],
      [hexKey(friendly.position)]: [friendly.id],
    }, {
      [unit.id]: 'p1',
      [friendly.id]: 'p1',
    });

    expect(range.map(hexKey)).toContain('2,1');
  });

  it('can path through same-owner stacks but not through hostile stacks', () => {
    const map = createStackCorridorMap();
    const unit = createUnit('scout', 'p1', { q: 1, r: 1 }, mkC());

    const friendlyRange = getMovementRange(unit, map, {
      [hexKey(unit.position)]: [unit.id],
      '2,1': ['friendly-warrior'],
    }, {
      [unit.id]: 'p1',
      'friendly-warrior': 'p1',
    });

    const hostileRange = getMovementRange(unit, map, {
      [hexKey(unit.position)]: [unit.id],
      '2,1': ['enemy-warrior'],
    }, {
      [unit.id]: 'p1',
      'enemy-warrior': 'ai-1',
    });

    expect(friendlyRange.map(hexKey)).toContain('3,1');
    expect(hostileRange.map(hexKey)).toContain('2,1');
    expect(hostileRange.map(hexKey)).not.toContain('3,1');
  });

  it('does not include impassable tiles', () => {
    const landTile = Object.values(map.tiles).find(
      t => t.terrain === 'grassland'
    )!;
    const unit = createUnit('warrior', 'p1', landTile.coord, mkC());
    const range = getMovementRange(unit, map, {});
    const terrains = range.map(hex => fixtureValue(map.tiles[hexKey(hex)]).terrain);
    expect(terrains).not.toEqual([]);
    expect(terrains).not.toContain('ocean');
    expect(terrains).not.toContain('mountain');
  });
});

describe('getMovementRange river awareness', () => {
  it('excludes a tile 2 steps away when a river crossing consumes all remaining MP', () => {
    // Warrior has 2 MP. Plains-plains path with river between step 0 and step 1:
    //   {0,0}→{1,0}: terrain 1 + river 1 = 2 MP → 0 remaining
    // Then {1,0}→{2,0}: needs 1 more MP but none left → {2,0} must NOT be highlighted
    const map = createWrappedGrasslandMap(5, 5);
    map.rivers = [{ from: { q: 0, r: 0 }, to: { q: 1, r: 0 } }];
    const warrior = createUnit('warrior', 'p1', { q: 0, r: 0 }, mkC());
    const range = getMovementRange(warrior, map, {});
    const keys = range.map(hexKey);
    expect(keys).toContain('1,0'); // adjacent river step still reachable (uses all 2 MP)
    expect(keys).not.toContain('2,0'); // 3 MP needed (terrain 1 + river 1 + terrain 1) > 2 available
  });

  it('includes the 2-step tile when bridge-building removes the river crossing penalty', () => {
    const map = createWrappedGrasslandMap(5, 5);
    map.rivers = [{ from: { q: 0, r: 0 }, to: { q: 1, r: 0 } }];
    const warrior = createUnit('warrior', 'p1', { q: 0, r: 0 }, mkC());
    // With bridge-building: step 1 costs 1 (no river penalty) + step 2 costs 1 = 2 total = reachable
    const range = getMovementRange(warrior, map, {}, undefined, undefined, { completedTechs: ['bridge-building'] });
    const keys = range.map(hexKey);
    expect(keys).toContain('2,0');
  });

  it('naval units are never penalised for river crossings', () => {
    // Galley is a naval unit — it never pays the +1 river crossing cost
    const map = createWrappedGrasslandMap(5, 5);
    // Make all tiles coast so the galley can enter them
    for (const key of Object.keys(map.tiles)) {
      map.tiles[key] = { ...map.tiles[key]!, terrain: 'coast' };
    }
    map.rivers = [{ from: { q: 0, r: 0 }, to: { q: 1, r: 0 } }];
    const galley = createUnit('galley', 'p1', { q: 0, r: 0 }, mkC());
    const range = getMovementRange(galley, map, {});
    const keys = range.map(hexKey);
    // Galley has multiple MP; regardless, crossing the river edge should not cost extra
    expect(keys).toContain('1,0');
    expect(keys).toContain('2,0'); // reachable because no river penalty for naval
  });
});

describe('moveUnit', () => {
  it('updates unit position and deducts movement', () => {
    const unit = createUnit('scout', 'p1', { q: 5, r: 5 }, mkC());
    const moved = moveUnit(unit, { q: 6, r: 5 }, 1);
    expect(moved.position).toEqual({ q: 6, r: 5 });
    expect(moved.movementPointsLeft).toBe(unit.movementPointsLeft - 1);
    expect(moved.hasMoved).toBe(true);
  });
});

describe('getMovementBlockerReason (#1025 MR4: derives from resolveUnitMoveIntent)', () => {
  /** A foreign city the mover is not allied with, placed on the state at `coord`. */
  function withForeignCity(state: WorkingState, coord: { q: number; r: number }): GameState {
    state.cities = {
      'foreign-1': { id: 'foreign-1', name: 'Elsewhere', owner: 'enemy', position: coord } as never,
    };
    return state;
  }

  it('scout can enter an adjacent mountain tile via forced march (mountains now passable)', () => {
    const map = createWrappedGrasslandMap(5, 5);
    map.tiles['2,2'] = { ...fixtureValue(map.tiles['2,2']), terrain: 'mountain' };
    const scout = createUnit('scout', 'player', { q: 2, r: 1 }, mkC());
    // Mountain cost is 4 but scout is adjacent with ≥1 movement — forced march allows it.
    expect(getMovementBlockerReason(explainerState(scout, map), scout.id, { q: 2, r: 2 })).toBeNull();
  });

  it('uses a distinct reason for land units tapping water', () => {
    const map = createWrappedGrasslandMap(5, 5);
    map.tiles['2,2'] = { ...fixtureValue(map.tiles['2,2']), terrain: 'coast' };
    const scout = createUnit('scout', 'player', { q: 2, r: 1 }, mkC());
    expect(getMovementBlockerReason(explainerState(scout, map), scout.id, { q: 2, r: 2 })?.code).toBe('impassable-water');
  });

  it('explains a passable destination that costs more movement than remains', () => {
    const map = createWrappedGrasslandMap(5, 5);
    const scout = createUnit('scout', 'player', { q: 0, r: 0 }, mkC());
    scout.movementPointsLeft = 1;
    expect(getMovementBlockerReason(explainerState(scout, map), scout.id, { q: 2, r: 0 })?.code).toBe('insufficient-movement');
  });

  it('explains when a river crossing makes a multi-step move too expensive', () => {
    const map = createStackCorridorMap();
    const warrior = createUnit('warrior', 'player', { q: 1, r: 1 }, mkC());
    map.rivers = [{ from: { q: 1, r: 1 }, to: { q: 2, r: 1 } }];
    expect(getMovementBlockerReason(explainerState(warrior, map), warrior.id, { q: 3, r: 1 })?.code)
      .toBe('insufficient-movement');
  });

  it('redacts a rejection to the scouting message when the destination is unexplored', () => {
    // #1025 MR4: redaction now applies to a REJECTION, not to a legal move. A land unit
    // tapping an unexplored water tile is rejected (impassable-water) and then redacted.
    const map = createWrappedGrasslandMap(5, 5);
    map.tiles['2,2'] = { ...fixtureValue(map.tiles['2,2']), terrain: 'coast' };
    const scout = createUnit('scout', 'player', { q: 2, r: 1 }, mkC());
    // #1002: the explainer reads the owner's own visibility map rather than a caller option.
    const state = explainerState(scout, map);
    owned(state.civilizations, scout.owner).visibility = {
      tiles: { ...state.civilizations[scout.owner]!.visibility.tiles, '2,2': 'unexplored' },
    };
    expect(getMovementBlockerReason(state, scout.id, { q: 2, r: 2 }))
      .toEqual({ code: 'unexplored', message: 'Too far away to spot.' });
  });

  it('blocks a coastal-only Transport from ocean regardless of completed techs', () => {
    const map = createWrappedGrasslandMap(5, 5);
    map.tiles['0,0'] = { ...fixtureValue(map.tiles['0,0']), terrain: 'coast' };
    map.tiles['1,0'] = { ...fixtureValue(map.tiles['1,0']), terrain: 'coast' };
    map.tiles['2,0'] = { ...fixtureValue(map.tiles['2,0']), terrain: 'ocean' };
    const transport = createUnit('transport', 'player', { q: 0, r: 0 }, mkC());
    expect(getMovementBlockerReason(explainerState(transport, map), transport.id, { q: 1, r: 0 })).toBeNull();
    expect(
      getMovementBlockerReason(
        explainerState(transport, map, { completedTechs: ['galleys', 'celestial-navigation'] }),
        transport.id, { q: 2, r: 0 },
      )?.code,
    ).toBe('requires-ocean-hull');
  });

  // #843: the explainer must give the same foreign-city reason validateUnitMove would.
  it('reports the foreign-city reason for a foreign city on the destination', () => {
    const map = createWrappedGrasslandMap(5, 5);
    const scout = createUnit('scout', 'player', { q: 0, r: 0 }, mkC());
    const state = withForeignCity(explainerState(scout, map), { q: 2, r: 0 });
    expect(getMovementBlockerReason(state, scout.id, { q: 2, r: 0 })).toEqual({
      code: 'foreign-city',
      message: 'Move adjacent, then use the city assault action.',
    });
  });

  it('takes the foreign-city reason over an otherwise-passable adjacent tile', () => {
    const map = createWrappedGrasslandMap(5, 5);
    const scout = createUnit('scout', 'player', { q: 0, r: 0 }, mkC());
    const state = withForeignCity(explainerState(scout, map), { q: 1, r: 0 });
    // Adjacent + passable would otherwise return null (forced march) — the city must still win.
    expect(getMovementBlockerReason(state, scout.id, { q: 1, r: 0 })?.code).toBe('foreign-city');
  });

  it('falls through to null when the adjacent tile is plain passable ground', () => {
    const map = createWrappedGrasslandMap(5, 5);
    const scout = createUnit('scout', 'player', { q: 0, r: 0 }, mkC());
    expect(getMovementBlockerReason(explainerState(scout, map), scout.id, { q: 1, r: 0 })).toBeNull();
  });
});

describe('findPath', () => {
  let map: GameMap;

  beforeAll(() => {
    map = generateMap(30, 30, 'path-test');
  });

  it('finds path between adjacent land tiles', () => {
    const landTiles = Object.values(map.tiles).filter(
      t => t.terrain === 'grassland' || t.terrain === 'plains'
    );
    if (landTiles.length < 2) throw new Error('fixture precondition failed: landTiles.length < 2');

    const path = findPath(fixtureValue(landTiles[0]).coord, fixtureValue(landTiles[1]).coord, map);
    expect(path?.[0]).toEqual(fixtureValue(landTiles[0]).coord);
    expect(path?.at(-1)).toEqual(fixtureValue(landTiles[1]).coord);
  });

  it('returns null for unreachable destination', () => {
    const landTile = Object.values(map.tiles).find(t => t.terrain === 'grassland')!;
    const oceanTile = Object.values(map.tiles).find(t => t.terrain === 'ocean')!;
    expect(findPath(landTile.coord, oceanTile.coord, map)).toBeNull();
  });

  it('finds the shortest wrapped path across the map edge', () => {
    const wrappedMap = createWrappedGrasslandMap(5, 3);
    const path = findPath({ q: 0, r: 1 }, { q: 4, r: 1 }, wrappedMap);
    expect(path).toEqual([{ q: 0, r: 1 }, { q: 4, r: 1 }]);
  });

  it('prefers a longer route when it avoids more expensive river crossings', () => {
    const riverMap = createRiverDetourMap();
    const warrior = createUnit('warrior', 'player', { q: 0, r: 0 }, mkC());

    const path = findPath(warrior.position, { q: 2, r: 0 }, riverMap, 'land', { unit: warrior });

    expect(path).toEqual([
      { q: 0, r: 0 },
      { q: 0, r: 1 },
      { q: 1, r: 1 },
      { q: 2, r: 0 },
    ]);
  });

  it('takes the shorter river route after Bridge Building removes the surcharge', () => {
    const riverMap = createRiverDetourMap();
    const warrior = createUnit('warrior', 'player', { q: 0, r: 0 }, mkC());

    const path = findPath(warrior.position, { q: 2, r: 0 }, riverMap, 'land', {
      unit: warrior,
      completedTechs: ['bridge-building'],
    });

    expect(path).toEqual([
      { q: 0, r: 0 },
      { q: 1, r: 0 },
      { q: 2, r: 0 },
    ]);
  });
});

describe('wrapped movement', () => {
  it('includes horizontally wrapped neighbors in movement range', () => {
    const wrappedMap = createWrappedGrasslandMap(5, 3);
    const unit = createUnit('warrior', 'p1', { q: 0, r: 1 }, mkC());
    const range = getMovementRange(unit, wrappedMap, {});
    expect(range).toContainEqual({ q: 4, r: 1 });
  });
});

describe('resetUnitTurn', () => {
  it('restores movement points and clears flags', () => {
    let unit = createUnit('warrior', 'p1', { q: 5, r: 5 }, mkC());
    unit = draftOf(moveUnit(unit, { q: 6, r: 5 }, 1));
    expect(unit.hasMoved).toBe(true);

    const reset = resetUnitTurn(unit);
    expect(reset.movementPointsLeft).toBe(UNIT_DEFINITIONS.warrior.movementPoints);
    expect(reset.hasMoved).toBe(false);
    expect(reset.hasActed).toBe(false);
  });

  it('reduces movement by 1 (never below 1) when severely overextended (#544)', () => {
    let unit = createUnit('warrior', 'p1', { q: 5, r: 5 }, mkC());
    unit = { ...unit, landSupply: { state: 'severe', hostileUnsupportedTurns: 6, suppliedTurnsSinceRecovery: 0 } };
    const reset = resetUnitTurn(unit);
    expect(reset.movementPointsLeft).toBe(UNIT_DEFINITIONS.warrior.movementPoints - 1);
  });

  it('floors severe-overextension movement at 1 even for an already-1-movement unit', () => {
    expect(UNIT_DEFINITIONS.catapult.movementPoints).toBe(1);
    let unit = createUnit('catapult', 'p1', { q: 5, r: 5 }, mkC());
    unit = { ...unit, landSupply: { state: 'severe', hostileUnsupportedTurns: 6, suppliedTurnsSinceRecovery: 0 } };
    const reset = resetUnitTurn(unit);
    expect(reset.movementPointsLeft).toBe(1); // would be 0 without the floor
  });

  it('does not reduce movement for degraded (only severe applies the movement penalty)', () => {
    let unit = createUnit('warrior', 'p1', { q: 5, r: 5 }, mkC());
    unit = { ...unit, landSupply: { state: 'degraded', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 } };
    const reset = resetUnitTurn(unit);
    expect(reset.movementPointsLeft).toBe(UNIT_DEFINITIONS.warrior.movementPoints);
  });

  it('keeps worker acted and immobile when it has an active workerTask', () => {
    const worker = createUnit('worker', 'p1', { q: 0, r: 0 }, mkC());
    const workerWithTask = {
      ...worker,
      workerTask: { action: 'farm' as const, coord: { q: 0, r: 0 } },
    };

    const reset = resetUnitTurn(workerWithTask);

    expect(reset.hasActed).toBe(true);
    expect(reset.movementPointsLeft).toBe(0);
    expect(reset.workerTask).toEqual(workerWithTask.workerTask);
  });

  it('restores worker movement once workerTask is cleared', () => {
    const worker = createUnit('worker', 'p1', { q: 0, r: 0 }, mkC());
    const workerNoTask = { ...worker, workerTask: undefined };

    const reset = resetUnitTurn(workerNoTask);

    expect(reset.hasActed).toBe(false);
    expect(reset.movementPointsLeft).toBe(UNIT_DEFINITIONS.worker.movementPoints);
  });
});

describe('#544 MR4 — resetUnitTurn clears General per-turn flags', () => {
  it('clears generalNoCommandThisTurn at the owner\'s next turn', () => {
    const unit = { ...createUnit('great_general', 'p1', { q: 0, r: 0 }, mkC()), generalNoCommandThisTurn: true };
    const reset = resetUnitTurn(unit);
    expect(reset.generalNoCommandThisTurn).toBeUndefined();
  });

  it('clears rallyProtectedThisRound at the owner\'s next turn', () => {
    const unit = { ...createUnit('warrior', 'p1', { q: 0, r: 0 }, mkC()), rallyProtectedThisRound: true };
    const reset = resetUnitTurn(unit);
    expect(reset.rallyProtectedThisRound).toBeUndefined();
  });

  it('clears hasCapturedCityThisTurn at the owner\'s next turn', () => {
    const unit = { ...createUnit('warrior', 'p1', { q: 0, r: 0 }, mkC()), hasCapturedCityThisTurn: true };
    const reset = resetUnitTurn(unit);
    expect(reset.hasCapturedCityThisTurn).toBeUndefined();
  });

  it('does not disturb lastStandHold, which must persist across turns until it expires or is consumed', () => {
    const hold = { formationId: 'gen1-5', defenseBonusMultiplier: 1.15, expiresTurn: 9 };
    const unit = { ...createUnit('warrior', 'p1', { q: 0, r: 0 }, mkC()), lastStandHold: hold };
    const reset = resetUnitTurn(unit);
    expect(reset.lastStandHold).toEqual(hold);
  });
});

describe('skippedTurn cycling flag', () => {
  it('excludes skipped units from unmoved cycling without treating skip as movement or action', () => {
    const skipped = {
      ...createUnit('scout', 'player', { q: 2, r: 2 }, mkC()),
      id: 'unit-skipped',
      skippedTurn: true,
      movementPointsLeft: 0,
    };
    const fresh = {
      ...createUnit('warrior', 'player', { q: 3, r: 2 }, mkC()),
      id: 'unit-fresh',
    };

    const unmoved = getUnmovedUnits({ [skipped.id]: skipped, [fresh.id]: fresh }, 'player');

    expect(unmoved.map(unit => unit.id)).toEqual(['unit-fresh']);
    expect(skipped.hasMoved).toBe(false);
    expect(skipped.hasActed).toBe(false);
  });

  it('still allows passive healing for a skipped unit that did not move or act', () => {
    const skipped = {
      ...createUnit('scout', 'player', { q: 2, r: 2 }, mkC()),
      health: 50,
      skippedTurn: true,
      movementPointsLeft: 0,
    };

    const healed = healUnit(skipped, false, false);

    expect(healed.health).toBe(55);
  });

  it('clears skippedTurn during turn reset', () => {
    const skipped = {
      ...createUnit('scout', 'player', { q: 2, r: 2 }, mkC()),
      skippedTurn: true,
      movementPointsLeft: 0,
    };

    const reset = resetUnitTurn(skipped);

    expect(reset.skippedTurn).toBeUndefined();
    expect(reset.movementPointsLeft).toBe(UNIT_DEFINITIONS.scout.movementPoints);
  });
});

describe('new unit types', () => {
  it('swordsman has correct stats', () => {
    const unit = createUnit('swordsman', 'player', { q: 0, r: 0 }, mkC());
    expect(unit.type).toBe('swordsman');
    expect(UNIT_DEFINITIONS.swordsman.strength).toBe(25);
    expect(UNIT_DEFINITIONS.swordsman.movementPoints).toBe(2);
    expect(UNIT_DEFINITIONS.swordsman.visionRange).toBe(2);
    expect(UNIT_DEFINITIONS.swordsman.productionCost).toBe(50);
  });

  it('pikeman has correct stats', () => {
    const unit = createUnit('pikeman', 'player', { q: 0, r: 0 }, mkC());
    expect(unit.type).toBe('pikeman');
    expect(UNIT_DEFINITIONS.pikeman.strength).toBe(35);
    expect(UNIT_DEFINITIONS.pikeman.productionCost).toBe(70);
  });

  it('musketeer has correct stats', () => {
    const unit = createUnit('musketeer', 'player', { q: 0, r: 0 }, mkC());
    expect(unit.type).toBe('musketeer');
    expect(UNIT_DEFINITIONS.musketeer.strength).toBe(40);
    expect(UNIT_DEFINITIONS.musketeer.productionCost).toBe(90);
  });
});

describe('Expedition terrain movement (terrainCostOverrides)', () => {
  it('expedition has movement cost 1 on hills (override, default is 2)', () => {
    const def = UNIT_DEFINITIONS['expedition'];
    const cost = getMovementCostForUnit('hills', 'land', def.terrainCostOverrides);
    expect(cost).toBe(1);
  });

  it('expedition has movement cost 1 on mountains (override, default is 4)', () => {
    const def = UNIT_DEFINITIONS['expedition'];
    const cost = getMovementCostForUnit('mountain', 'land', def.terrainCostOverrides);
    expect(cost).toBe(1);
  });

  it('warriors pay the standard cost 4 for mountains (no override)', () => {
    const def = UNIT_DEFINITIONS['warrior'];
    const cost = getMovementCostForUnit('mountain', 'land', def.terrainCostOverrides);
    expect(cost).toBe(4);
  });

  it('warriors pay cost 2 for hills (no override)', () => {
    const def = UNIT_DEFINITIONS['warrior'];
    const cost = getMovementCostForUnit('hills', 'land', def.terrainCostOverrides);
    expect(cost).toBe(2);
  });
});

describe('findPathToCity (#553 MR1/4 — Trade Routes Overhaul)', () => {
  // Real cities are never founded on ocean/coast terrain (see map-generator.ts's
  // start-terrain filter) — they sit on land tiles merely adjacent to water. Plain
  // findPath(..., 'naval') can never reach a city's own land tile; findPathToCity must
  // dock at an adjacent ocean/coast neighbor and treat the city as one final step.
  function makeCoastalMap(): Draft<GameMap> {
    const map = createWrappedGrasslandMap(5, 5);
    map.wrapsHorizontally = false;
    for (let r = 0; r < 5; r++) {
      map.tiles[hexKey({ q: 1, r })] = { ...map.tiles[hexKey({ q: 1, r })]!, terrain: 'ocean' };
    }
    return map;
  }

  it('land domain behaves exactly like findPath (delegates when direct path exists)', () => {
    const map = createWrappedGrasslandMap(5, 5);
    const via = findPathToCity({ q: 0, r: 0 }, { q: 2, r: 0 }, map, 'land');
    const direct = findPath({ q: 0, r: 0 }, { q: 2, r: 0 }, map, 'land');
    expect(via).toEqual(direct);
  });

  it('naval domain returns null when the destination city is not coastal (no adjacent water)', () => {
    const map = createWrappedGrasslandMap(5, 5); // no ocean anywhere
    const path = findPathToCity({ q: 0, r: 0 }, { q: 2, r: 0 }, map, 'naval');
    expect(path).toBeNull();
  });

  it('naval domain reaches a coastal city by docking at its nearest ocean/coast neighbor', () => {
    const map = makeCoastalMap();
    const path = findPathToCity({ q: 0, r: 0 }, { q: 2, r: 0 }, map, 'naval');
    // Final step must be the city's own tile, even though that tile is grassland.
    expect(path![path!.length - 1]).toEqual({ q: 2, r: 0 });
  });

  it('naval domain still works when the destination city tile is itself coast/ocean (direct path short-circuit)', () => {
    const map = makeCoastalMap();
    map.tiles[hexKey({ q: 2, r: 0 })] = { ...map.tiles[hexKey({ q: 2, r: 0 })]!, terrain: 'coast' };
    const path = findPathToCity({ q: 0, r: 0 }, { q: 2, r: 0 }, map, 'naval');
    expect(path![path!.length - 1]).toEqual({ q: 2, r: 0 });
  });

  it('air domain behaves exactly like findPath (delegates unconditionally)', () => {
    const map = createWrappedGrasslandMap(5, 5);
    const via = findPathToCity({ q: 0, r: 0 }, { q: 4, r: 4 }, map, 'air');
    const direct = findPath({ q: 0, r: 0 }, { q: 4, r: 4 }, map, 'air');
    expect(via).toEqual(direct);
  });

  it('healUnit and canHeal do not treat dead units at 0 HP as healable and guard non-finite bonuses and restUnit', async () => {
    const { canHeal } = await import('@/domain/units/healing.queries');
    const { restUnit } = await import('@/domain/units/healing.commands');
    const dead = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 0 };
    expect(canHeal(dead)).toBe(false);
    expect(healUnit(dead, true, true)).toBe(dead);
    expect(restUnit(dead)).toBe(dead);

    const wounded = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: 50 };
    expect(healUnit(wounded, true, true, { flat: Number.NaN, mult: 1 }).health).toBe(70);
    expect(healUnit(wounded, true, true, { flat: 0, mult: -2 }).health).toBe(50);
  });

  it('findReadyScoutUnitId ignores eliminated civs and dead, embarked, air-based, or foreign units', async () => {
    const { findReadyScoutUnitId } = await import('@/systems/scout-readiness');
    const state = createNewGame(undefined, 'scout-readiness-guards', 'small');
    const dead = { ...createUnit('scout', 'player', { q: 1, r: 1 }, mkC()), id: 'u-dead', health: 0 };
    const embarked = { ...createUnit('scout', 'player', { q: 1, r: 1 }, mkC()), id: 'u-emb', transportId: 'ship-1' };
    const based = { ...createUnit('scout', 'player', { q: 1, r: 1 }, mkC()), id: 'u-air', airBase: { kind: 'city' as const, cityId: 'c1' } };
    const foreign = { ...createUnit('scout', 'ai-1', { q: 1, r: 1 }, mkC()), id: 'u-for' };
    const nanHealth = { ...createUnit('scout', 'player', { q: 1, r: 1 }, mkC()), id: 'u-nanhp', health: Number.NaN };
    const nanMp = { ...createUnit('scout', 'player', { q: 1, r: 1 }, mkC()), id: 'u-nanmp', movementPointsLeft: Number.NaN };
    const ready = { ...createUnit('scout', 'player', { q: 1, r: 1 }, mkC()), id: 'u-ready' };
    state.units = { 'u-dead': dead, 'u-emb': embarked, 'u-air': based, 'u-for': foreign, 'u-nanhp': nanHealth, 'u-nanmp': nanMp, 'u-ready': ready };
    owned(state.civilizations, 'player').units = ['u-dead', 'u-emb', 'u-air', 'u-for', 'u-nanhp', 'u-nanmp', 'u-ready'];

    expect(findReadyScoutUnitId(state, 'player')).toBe('u-ready');

    owned(state.civilizations, 'player').isEliminated = true;
    expect(findReadyScoutUnitId(state, 'player')).toBeUndefined();
  });

  it('isUnitAwaitingOrders returns false for dead or non-finite-HP units and canSpendUnitAction rejects non-finite movementPointsLeft', async () => {
    const { isUnitAwaitingOrders, canSpendUnitAction } = await import('@/domain/units/order-state.queries');
    const alive = createUnit('warrior', 'player', { q: 1, r: 1 }, mkC());
    const dead = { ...alive, health: 0 };
    const infHp = { ...alive, health: Number.POSITIVE_INFINITY };
    expect(isUnitAwaitingOrders(alive)).toBe(true);
    expect(isUnitAwaitingOrders(dead)).toBe(false);
    expect(isUnitAwaitingOrders(infHp)).toBe(false);
    expect(canSpendUnitAction({ hasActed: false, movementPointsLeft: Number.NaN }, 1)).toBe(false);
  });

  it('advanceJourney stops on non-finite movement or health and getTrainedMovementBonus returns 0 for eliminated civs', async () => {
    const { advanceJourney } = await import('@/domain/units/journey.commands');
    const { getTrainedMovementBonus } = await import('@/domain/units/movement-bonus.queries');
    const { EventBus } = await import('@/kernel/event-bus');
    const state = createNewGame(undefined, 'journey-and-bonus-guards', 'small');
    const scout = { ...createUnit('scout', 'player', { q: 1, r: 1 }, mkC()), id: 'u-j', movementPointsLeft: Number.NaN };
    state.units[scout.id] = scout;
    owned(state.civilizations, 'player').units.push(scout.id);

    const afterJourney = advanceJourney(state, scout.id, { q: 2, r: 1 }, 'player', [], new EventBus());
    expect(afterJourney.units[scout.id]?.position).toEqual({ q: 1, r: 1 });

    owned(state.civilizations, 'player').techState.completed = ['trade-winds'];
    expect(getTrainedMovementBonus(state, 'player', 'galley')).toBeGreaterThan(0);
    owned(state.civilizations, 'player').isEliminated = true;
    expect(getTrainedMovementBonus(state, 'player', 'galley')).toBe(0);
  });
});
