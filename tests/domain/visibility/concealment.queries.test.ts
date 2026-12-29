import type { WorkingState } from '@/core/working-state';
import type { Draft } from '@/kernel/immutability';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/systems/unit-lifecycle';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { hexKey } from '@/kernel/hex-utils';
import {
  getSubmarineRevealState,
  isBeastConcealedFrom,
  isSubmarineConcealedFrom,
  isUnitConcealedFrom,
} from '@/domain/visibility/concealment.queries';
import type { City, GameState, HexCoord, Unit, UnitType } from '@/core/types';

function setup(seed?: string): WorkingState {
  return createNewGame({ civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'concealment-test', seed });
}

function setTerrain(state: GameState, position: HexCoord, terrain: 'ocean' | 'plains' | 'forest'): void {
  fixtureValue(owned(state, 'map').tiles[hexKey(position)]).terrain = terrain;
}

function placeUnit(state: WorkingState, civId: string, type: UnitType, position: HexCoord): Draft<Unit> {
  const unit = createUnit(type, civId, position, state.idCounters);
  state.units[unit.id] = unit;
  owned(state.civilizations, civId).units.push(unit.id);
  return unit;
}

function placeCity(state: WorkingState, civId: string, position: HexCoord, buildings: string[]): City {
  const id = `city-${state.idCounters.nextCityId++}`;
  const city: City = {
    id,
    name: id,
    owner: civId,
    position,
    population: 4,
    food: 0,
    foodNeeded: 20,
    buildings,
    productionQueue: [],
    productionProgress: 0,
    ownedTiles: [],
    workedTiles: [],
    focus: 'balanced',
    maturity: 'outpost',
    unrestLevel: 0,
    unrestTurns: 0,
    spyUnrestBonus: 0,
  };
  state.cities[id] = city;
  owned(state.civilizations, civId).cities.push(id);
  return city;
}

function forestDetectorFixture() {
  const state = setup('forest-detectors');
  // Place every possible detector explicitly. Starting units can be adjacent on generated maps.
  state.units = {};
  state.cities = {};
  for (const civId of Object.keys(state.civilizations)) {
    const civ = owned(state.civilizations, civId);
    civ.units = [];
    civ.cities = [];
  }
  owned(state.civilizations, 'ai-1').civType = 'lothlorien';
  const forest = { q: 5, r: 5 };
  const adjacent = { q: 6, r: 5 };
  setTerrain(state, forest, 'forest');
  setTerrain(state, adjacent, 'plains');
  const ranger = placeUnit(state, 'ai-1', 'warrior', forest);
  return { state, ranger, adjacent };
}

describe('isSubmarineConcealedFrom', () => {
  it('conceals an enemy submarine with no detector nearby', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(true);
  });

  it('reveals an enemy submarine adjacent to a viewer naval unit', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'galley', { q: 1, r: 0 });
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(false);
  });

  it('does NOT reveal an enemy submarine adjacent to a viewer air unit merely by existing (#582 correction: aircraft only detect via an active Patrol mission, not by being parked nearby)', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'biplane', { q: 1, r: 0 });
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(true);
  });

  it('still reveals an enemy submarine adjacent to a viewer NAVAL unit (regression -- only the air-domain default changed)', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'galley', { q: 1, r: 0 });
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(false);
  });

  it('does NOT reveal an enemy submarine adjacent to a viewer land unit', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'plains');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'warrior', { q: 1, r: 0 });
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(true);
  });

  it('does not conceal a submarine from its own owner', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'player', 'submarine', { q: 0, r: 0 });
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(false);
  });

  it('is unaffected by an ordinary detector two hexes away (no capability, ordinary range 1)', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    setTerrain(state, { q: 2, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'galley', { q: 2, r: 0 });
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(true);
  });

  it('returns false (not concealed) for a non-submarine unit type', () => {
    const state = setup();
    const warrior = placeUnit(state, 'ai-1', 'warrior', { q: 0, r: 0 });
    expect(isSubmarineConcealedFrom(state, warrior, 'player')).toBe(false);
  });

  it('treats revealedThisTurn as an override that defeats concealment', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    sub.revealedThisTurn = true;
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(false);
  });
});

describe('isUnitConcealedFrom', () => {
  it('conceals a submarine with no detector (submarine branch)', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    expect(isUnitConcealedFrom(state, sub, 'player')).toBe(true);
  });

  it('reveals a submarine once a viewer naval unit is adjacent', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'galley', { q: 1, r: 0 });
    expect(isUnitConcealedFrom(state, sub, 'player')).toBe(false);
  });

  it('always shows the owner their own submarine', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'player', 'submarine', { q: 0, r: 0 });
    expect(isUnitConcealedFrom(state, sub, 'player')).toBe(false);
  });

  it('never conceals an ordinary enemy land unit', () => {
    const state = setup();
    // Pin the tile: setup() is unseeded, so an ambient forest here combined
    // with a forest-guardian opponent (lothlorien) legitimately conceals —
    // a ~0.15% flake (proven 3/2000 across seeds) unrelated to this assertion.
    setTerrain(state, { q: 5, r: 5 }, 'plains');
    const warrior = placeUnit(state, 'ai-1', 'warrior', { q: 5, r: 5 });
    expect(isUnitConcealedFrom(state, warrior, 'player')).toBe(false);
  });

  it('keeps a forest-guardian unit concealed from adjacent dead or embarked viewer units', () => {
    const { state, ranger, adjacent } = forestDetectorFixture();
    const deadViewer = placeUnit(state, 'player', 'warrior', adjacent);
    deadViewer.health = 0;
    const embarkedViewer = placeUnit(state, 'player', 'warrior', adjacent);
    embarkedViewer.transportId = 'ship-1';

    expect(isUnitConcealedFrom(state, ranger, 'player')).toBe(true);
  });

  it('uses the adjacent unit’s live owner when both civilization rosters are stale', () => {
    const { state, ranger, adjacent } = forestDetectorFixture();
    const detector = placeUnit(state, 'ai-1', 'warrior', adjacent);
    const viewer = owned(state.civilizations, 'player');
    viewer.units = [detector.id];

    expect.soft(isUnitConcealedFrom(state, ranger, 'player')).toBe(true);

    viewer.units = [];
    detector.owner = 'player';
    expect(isUnitConcealedFrom(state, ranger, 'player')).toBe(false);
  });

  it('uses the adjacent city’s live owner when both civilization rosters are stale', () => {
    const { state, ranger, adjacent } = forestDetectorFixture();
    const city = placeCity(state, 'ai-1', adjacent, []);
    const viewer = owned(state.civilizations, 'player');
    viewer.cities = [city.id];

    expect.soft(isUnitConcealedFrom(state, ranger, 'player')).toBe(true);

    viewer.cities = [];
    owned(state.cities, city.id).owner = 'player';
    expect(isUnitConcealedFrom(state, ranger, 'player')).toBe(false);
  });

  it('reveals the forest-guardian unit to an adjacent rosterless world actor', () => {
    const { state, ranger, adjacent } = forestDetectorFixture();
    const detector = createUnit('warrior', 'barbarian', adjacent, state.idCounters);
    state.units[detector.id] = detector;

    expect(isUnitConcealedFrom(state, ranger, 'barbarian')).toBe(false);
  });
});

describe('destroyer and autonomous_frigate detection range', () => {
  it('destroyer detects a submarine at range 2', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    setTerrain(state, { q: 2, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'destroyer', { q: 2, r: 0 });
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(false);
  });

  it('destroyer does not detect a submarine at range 3', () => {
    const state = setup();
    for (let q = 0; q <= 3; q++) setTerrain(state, { q, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'destroyer', { q: 3, r: 0 });
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(true);
  });

  it('autonomous_frigate detects a submarine at range 3', () => {
    const state = setup();
    for (let q = 0; q <= 3; q++) setTerrain(state, { q, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'autonomous_frigate', { q: 3, r: 0 });
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(false);
  });
});

describe('city detection', () => {
  it('a city with no coastal_battery never detects', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'plains');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeCity(state, 'player', { q: 1, r: 0 }, []);
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(true);
  });

  it('a city with coastal_battery detects at range 1', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'plains');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeCity(state, 'player', { q: 1, r: 0 }, ['coastal_battery']);
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(false);
  });

  it('a city with coastal_battery + radar_station detects at range 2', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    setTerrain(state, { q: 2, r: 0 }, 'plains');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeCity(state, 'player', { q: 2, r: 0 }, ['coastal_battery', 'radar_station']);
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(false);
  });

  it('a city with only radar_station (no coastal_battery) does not detect', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'plains');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeCity(state, 'player', { q: 1, r: 0 }, ['radar_station']);
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(true);
  });
});

describe('getSubmarineRevealState', () => {
  it('returns null for a concealed submarine', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    expect(getSubmarineRevealState(state, sub, 'player')).toBeNull();
  });

  it('returns "tracked" when an active detector is in range', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'galley', { q: 1, r: 0 });
    expect(getSubmarineRevealState(state, sub, 'player')).toBe('tracked');
  });

  it('returns "spotted-momentarily" when visible only via revealedThisTurn', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    sub.revealedThisTurn = true;
    expect(getSubmarineRevealState(state, sub, 'player')).toBe('spotted-momentarily');
  });

  it('prefers "tracked" when both an active detector AND revealedThisTurn are true', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    sub.revealedThisTurn = true;
    placeUnit(state, 'player', 'galley', { q: 1, r: 0 });
    expect(getSubmarineRevealState(state, sub, 'player')).toBe('tracked');
  });

  it('returns null for the owner\'s own submarine', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'player', 'submarine', { q: 0, r: 0 });
    expect(getSubmarineRevealState(state, sub, 'player')).toBeNull();
  });
});

describe('submarine/destroyer content honesty', () => {
  it('destroyer detection range matches its description', () => {
    expect(UNIT_DEFINITIONS.destroyer.detection?.concealedNavalRange).toBe(2);
  });

  it('autonomous_frigate detection range matches its description', () => {
    expect(UNIT_DEFINITIONS.autonomous_frigate.detection?.concealedNavalRange).toBe(3);
  });

  it('radar_station combined with coastal_battery actually extends city range to 2', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    setTerrain(state, { q: 2, r: 0 }, 'plains');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeCity(state, 'player', { q: 2, r: 0 }, ['coastal_battery', 'radar_station']);
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(false);
  });

  it('BUILDINGS still has an entry for coastal_battery and radar_station (sanity)', () => {
    expect(Object.keys(BUILDINGS)).toEqual(expect.arrayContaining(['coastal_battery', 'radar_station']));
  });
});

describe('patrolReveals detection (#582)', () => {
  it('reveals a submarine within an active patrol radius for the flying civ, for that turn only', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    state.patrolReveals = [{ ownerCivId: 'player', center: { q: 0, r: 0 }, range: 6, expiresAtTurn: state.turn }];
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(false);
  });

  it('does not reveal to a different civ (viewer-scoped)', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    state.patrolReveals = [{ ownerCivId: 'someone-else', center: { q: 0, r: 0 }, range: 6, expiresAtTurn: state.turn }];
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(true);
  });

  it('does not reveal once the reveal has expired (previous turn)', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    state.patrolReveals = [{ ownerCivId: 'player', center: { q: 0, r: 0 }, range: 6, expiresAtTurn: state.turn - 1 }];
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(true);
  });

  it('does not reveal a submarine outside the patrol radius', () => {
    const state = setup();
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    state.patrolReveals = [{ ownerCivId: 'player', center: { q: 10, r: 10 }, range: 2, expiresAtTurn: state.turn }];
    expect(isSubmarineConcealedFrom(state, sub, 'player')).toBe(true);
  });
});

function makeUnit(overrides: Partial<Unit> = {}): Unit {
  return {
    id: 'u1', type: 'warrior', owner: 'player', position: { q: 12, r: 10 },
    movementPointsLeft: 2, health: 100, experience: 0,
    hasMoved: false, hasActed: false, isResting: false, ...overrides,
  } as Unit;
}

function tinyMap(terrainAt: Record<string, string>) {
  const tiles: Record<string, any> = {};
  for (const [key, terrain] of Object.entries(terrainAt)) {
    const [q, r] = key.split(',').map(Number);
    tiles[key] = { coord: { q, r }, terrain, elevation: 'flat', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null };
  }
  return { width: 40, height: 30, tiles, rivers: [], wrapsHorizontally: false } as any;
}

describe('isBeastConcealedFrom', () => {
  const jungleMap = tinyMap({ '5,5': 'jungle', '6,5': 'grassland', '7,5': 'grassland' });
  const basilisk = makeUnit({ id: 'beast-bas', type: 'beast_basilisk', owner: 'beasts', position: { q: 5, r: 5 } });

  it('conceals a basilisk on jungle when no viewer unit is adjacent', () => {
    const farViewer = makeUnit({ id: 'v1', position: { q: 7, r: 5 } });
    expect(isBeastConcealedFrom(basilisk, jungleMap, [farViewer])).toBe(true);
  });

  it('reveals a basilisk when a viewer unit is adjacent', () => {
    const nearViewer = makeUnit({ id: 'v1', position: { q: 6, r: 5 } });
    expect(isBeastConcealedFrom(basilisk, jungleMap, [nearViewer])).toBe(false);
  });

  it('never conceals a basilisk off its habitat terrain', () => {
    const offHabitat = { ...basilisk, position: { q: 6, r: 5 } };
    expect(isBeastConcealedFrom(offHabitat, jungleMap, [])).toBe(false);
  });

  it('never conceals non-stealth beasts (boar) or non-beasts', () => {
    const boar = makeUnit({ id: 'beast-boar', type: 'beast_boar', owner: 'beasts', position: { q: 5, r: 5 } });
    expect(isBeastConcealedFrom(boar, jungleMap, [])).toBe(false);
    const warrior = makeUnit({ id: 'w1', position: { q: 5, r: 5 } });
    expect(isBeastConcealedFrom(warrior, jungleMap, [])).toBe(false);
  });
});
