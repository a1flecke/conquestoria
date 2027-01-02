import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { mapDistance } from '@/kernel/hex-utils';
import { draftOf } from '@/kernel/immutability';
import { describe, it, expect } from 'vitest';
import { placeMinorCivs, processMinorCivTurn as rawProcessMinorCivTurn, checkEraAdvancement, processMinorCivEraUpgrade, conquestMinorCiv, peacefullyAbsorbMinorCiv, processGuerrilla, processScuffles as rawProcessScuffles, applyDiplomaticReaction } from '@/domain/minor-civs/minor-civ.turn';
import { fallbackCombatCommandPort } from '@/systems/combat-command-fallback';
const processMinorCivTurn = (
  state: Parameters<typeof rawProcessMinorCivTurn>[0],
  bus: Parameters<typeof rawProcessMinorCivTurn>[1],
  movementPort?: Parameters<typeof rawProcessMinorCivTurn>[2],
  combatPort = fallbackCombatCommandPort,
) => rawProcessMinorCivTurn(state, bus, movementPort, combatPort);
const processScuffles = (
  state: Parameters<typeof rawProcessScuffles>[0],
  bus: Parameters<typeof rawProcessScuffles>[1],
  combatPort = fallbackCombatCommandPort,
) => rawProcessScuffles(state, bus, combatPort);
import { planPurposefulMinorCivTurn } from '@/domain/minor-civs/minor-civ-tactics.commands';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { EventBus } from '@/kernel/event-bus';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { normalizeLoadedState as normalizeLoadedStateForTest } from '@/engine/persistence/save-state-normalization';
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { getEffectiveTechCost } from '@/domain/research/tech.queries';
import { MINOR_CIV_DEFINITIONS } from '@/domain/civs';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { processMinorCivRegionalGrievanceTurn } from '@/domain/minor-civs/minor-civ-coalition.queries';
import { advancePlayerCivToEra as setTargetCivEra } from './helpers/minor-civ-scenario-fixtures';
import { createStartQualityIndex } from '@/domain/world/start-quality.queries';
import { getPolarRowBand } from '@/domain/world/geo-latitude.queries';
import { preloadGeoMapData } from '../helpers/geo-map-data';
import type { GameState, TerrainType } from '@/core/types';
import { owned, ownedDiplomacy, ownedFirst, ownedOpponentAI } from '../helpers/owned-state';
import { createMicroBoard } from '../helpers/micro-board';

/** One city-state of each archetype, well away from both starts (#2300). */
const CITY_STATES = [
  { definitionId: 'sparta', at: { q: 14, r: 5 } },
  { definitionId: 'carthage', at: { q: 5, r: 14 } },
  { definitionId: 'alexandria', at: { q: 10, r: 10 } },
];

function cityStateBoard(seed: string): WorkingState {
  return createMicroBoard({ seed, width: 20, height: 20, minorCivs: CITY_STATES });
}

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

const bus = new EventBus();

function setNearbyPressureEra(state: ReturnType<typeof createNewGame>, minorCivId: string, era: number): void {
  const city = state.cities[state.minorCivs[minorCivId]!.cityId];
  setTargetCivEra(state, era);
  state.cities['pressure-source'] = {
    id: 'pressure-source', owner: 'player', position: { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r },
  } as never;
  owned(state.civilizations, 'player').cities = ['pressure-source'];
}

// #1724: an allied free-unit gift uses the same city-placement rule as every other
// city-generated map unit, so it cannot stack on another owner's unit.
describe('allied free-unit city placement', () => {
  function alliedState(seed: string, blockNeighbours: boolean) {
    const state = cityStateBoard(seed);
    const def = MINOR_CIV_DEFINITIONS.find(candidate => candidate.allyBonus.type === 'free_unit');
    if (!def || def.allyBonus.type !== 'free_unit') throw new Error('no free-unit city-state definition');
    const allyBonus = def.allyBonus;
    const living = Object.values(state.minorCivs).find(candidate => !candidate.isDestroyed);
    if (!living) throw new Error('fixture has no free-unit city-state');
    const mc = owned(state.minorCivs, living.id);
    // Use a known free-unit ally bonus while keeping the placed city-state identity/city.
    mc.definitionId = def.id;
    const civId = state.currentPlayer;
    const land = Object.values(state.map.tiles).find(tile =>
      tile.terrain !== 'ocean' && tile.terrain !== 'coast');
    if (!land) throw new Error('fixture map has no land');
    const city = foundCity(civId, { ...land.coord }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, civId).cities = [city.id];
    mc.chainStatusByCiv[civId] = { status: 'allied' } as never;
    ownedDiplomacy(mc).relationships[civId] = 100;
    state.turn = allyBonus.everyNTurns;
    const foreignCivId = Object.keys(state.civilizations).find(id => id !== civId)!;
    const blocker = { ...createUnit('warrior', foreignCivId, city.position, state.idCounters), id: 'city-blocker' };
    state.units[blocker.id] = blocker;
    owned(state.civilizations, foreignCivId).units.push(blocker.id);
    const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
    const exit = mapNeighbors(state.map, city.position).find(coord =>
      Boolean(state.map.tiles[hexKey(coord)]) && !occupied.has(hexKey(coord)));
    for (const coord of mapNeighbors(state.map, city.position)) {
      const key = hexKey(coord);
      if (!state.map.tiles[key]) continue;
      owned(state, 'map').tiles[key] = draftOf(blockNeighbours
        ? { ...state.map.tiles[key], terrain: 'ocean', elevation: 'lowland' }
        : coord === exit
          ? { ...state.map.tiles[key], terrain: 'grassland', elevation: 'lowland' }
          : state.map.tiles[key]);
    }
    return { state, civId, allyBonus, city, exit };
  }

  it('grants the free unit on a legal neighbour when the city centre is blocked', () => {
    const { state, civId, allyBonus, city, exit } = alliedState('free-unit-fallback', false);
    const before = new Set(fixtureValue(state.civilizations[civId]).units);

    const after = processMinorCivTurn(state, new EventBus());

    const newUnits = fixtureValue(after.civilizations[civId]).units
      .filter(id => !before.has(id))
      .map(id => after.units[id]);
    expect(newUnits).toHaveLength(1);
    expect(newUnits[0]!.type).toBe(allyBonus.unitType);
    expect(newUnits[0]!.position).toEqual(exit);
    expect(newUnits[0]!.position).not.toEqual(city.position);
  });

  it('grants nothing this cadence when no legal city tile exists', () => {
    const { state, civId, allyBonus } = alliedState('free-unit-no-tile', true);
    const before = new Set(fixtureValue(state.civilizations[civId]).units);

    const after = processMinorCivTurn(state, new EventBus());

    const granted = fixtureValue(after.civilizations[civId]).units
      .filter(id => !before.has(id))
      .map(id => after.units[id])
      .filter(unit => unit?.type === allyBonus.unitType);
    expect(granted).toHaveLength(0);
  });
});

describe('minor-civ relationship notification history', () => {
  it('emits the first status notice for a non-viewing hot-seat civ after save/reload', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
      ],
    }, 'minor-civ-history-hot-seat');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.lastNotifiedStatusByCiv = { 'player-1': 'neutral' };
    ownedDiplomacy(minorCiv).relationships['player-2'] = 35;

    const parsed = parseSaveFile(serializeSaveFile(state));
    if (parsed.status !== 'success') throw new Error(parsed.message);
    const loaded = normalizeLoadedStateForTest(parsed.state);
    const events: Array<{ majorCivId: string; minorCivId: string; newStatus: string }> = [];
    const eventBus = new EventBus();
    eventBus.on('minor-civ:relationship-threshold', event => events.push(event));

    const next = processMinorCivTurn(loaded, eventBus);

    expect(next.minorCivs[minorCiv.id]!.lastNotifiedStatusByCiv).toMatchObject({
      'player-1': 'neutral',
      'player-2': 'friendly',
    });
    const playerTwoEvents = events.filter(
      event => event.majorCivId === 'player-2',
    );
    expect(playerTwoEvents).toHaveLength(1);
    expect(playerTwoEvents[0]).toMatchObject({
      majorCivId: 'player-2',
      minorCivId: minorCiv.id,
      newStatus: 'friendly',
    });
  });
});

const PATCH_TERRAIN: TerrainType[] = ['grassland', 'forest', 'hills', 'plains'];

/** Paints a radius-2 patch of mixed, workable land (non-wrapping offsets clipped to the map). */
function paintLandPatch(state: GameState, centre: { q: number; r: number }): void {
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    const dq = tile.coord.q - centre.q;
    const dr = tile.coord.r - centre.r;
    if ((Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2 <= 2) {
      tile.terrain = fixtureValue(PATCH_TERRAIN[(tile.coord.q * 7 + tile.coord.r * 13) % PATCH_TERRAIN.length]);
    }
  }
}

function oceanWorld(seed: string): WorkingState {
  const state = createNewGame(undefined, seed, 'small');
  owned(state, 'map').wrapsHorizontally = false;
  state.units = { settler: createUnit('settler', 'player', { q: 0, r: 5 }, state.idCounters) };
  state.cities = {};
  owned(state.civilizations, 'player').cities = [];
  state.barbarianCamps = {};
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    tile.terrain = 'ocean';
    tile.wonder = null;
    tile.resource = null;
  }
  return state;
}

describe('minor civ placement: start-quality floor (design 2026-11-25, B5)', () => {
  it('places a city-state on livable land, never on a one-tile island', () => {
    const state = oceanWorld('mc-floor-islet');
    paintLandPatch(state, { q: 15, r: 15 });
    fixtureValue(owned(state, 'map').tiles['25,25']).terrain = 'plains';
    const result = placeMinorCivs(state, 'small');
    const index = createStartQualityIndex(state.map);
    const cities = Object.values(result.minorCivs).map(mc => result.cities[mc.cityId]);
    expect(cities.length).toBeGreaterThan(0);
    for (const city of cities) {
      expect(hexKey(fixtureValue(city).position)).not.toBe('25,25');
      expect(index.floorFailures(fixtureValue(city).position, 'city-state')).toEqual([]);
    }
  });

  it('places no city-state rather than a stranded one when only islets exist', () => {
    const state = oceanWorld('mc-floor-none');
    fixtureValue(owned(state, 'map').tiles['15,15']).terrain = 'plains';
    fixtureValue(owned(state, 'map').tiles['25,25']).terrain = 'grassland';
    const result = placeMinorCivs(state, 'small');
    expect(Object.keys(result.minorCivs)).toEqual([]);
  });

  it('keeps Earth small True Start city-states off tiny landmasses', async () => {
    await preloadGeoMapData();
    const state = createNewGame({
      civType: 'rome', seed: 'matrix-0', mapSize: 'small', opponentCount: 2,
      mapScript: 'earth', startPlacementMode: 'historical', gameTitle: 't',
    });
    const index = createStartQualityIndex(state.map, { polarRows: getPolarRowBand('earth', state.map.height) });
    for (const city of Object.values(state.cities)) {
      expect(index.assess(city.position).landmassTiles).toBeGreaterThan(4);
      expect(index.floorFailures(city.position, 'city-state')).toEqual([]);
    }
  });
});

describe('minor civ placement', () => {
  it('stamps foundedTurn with the creation turn on every placed city-state (#497)', () => {
    const state = createNewGame(undefined, 'mc-founded-turn', 'small');
    const result = placeMinorCivs(state, 'small');
    const placed = Object.values(result.minorCivs);
    expect(placed.length).toBeGreaterThan(0);
    for (const minorCiv of placed) expect(minorCiv.foundedTurn).toBe(state.turn);
  });

  it('places correct number for small map', () => {
    const state = createNewGame(undefined, 'mc-place-test', 'small');
    const result = placeMinorCivs(state, 'small');
    expect(Object.keys(result.minorCivs).length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(result.minorCivs).length).toBeLessThanOrEqual(4);
  });

  it('places correct number for medium map', () => {
    const state = createNewGame(undefined, 'mc-place-med', 'medium');
    const result = placeMinorCivs(state, 'medium');
    expect(Object.keys(result.minorCivs).length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(result.minorCivs).length).toBeLessThanOrEqual(6);
  });

  it('respects distance from start positions', () => {
    const state = createNewGame(undefined, 'mc-dist-test', 'medium');
    const result = placeMinorCivs(state, 'medium');
    const startPositions = Object.values(state.units)
      .filter(u => u.type === 'settler')
      .map(u => u.position);
    for (const mc of Object.values(result.minorCivs)) {
      const city = result.cities[mc.cityId];
      for (const start of startPositions) {
        expect(hexDistance(fixtureValue(city).position, start)).toBeGreaterThanOrEqual(8);
      }
    }
  });

  it('does not reject a far-edge candidate on a non-wrapping map (issue #520 regression: findValidPosition previously called wrappedHexDistance unconditionally)', () => {
    const state = createNewGame(undefined, 'mc-nonwrap-edge', 'small');
    owned(state, 'map').wrapsHorizontally = false;
    const width = state.map.width;
    state.units = { settler: createUnit('settler', 'player', { q: 0, r: 5 }, state.idCounters) };
    state.cities = {};
    owned(state.civilizations, 'player').cities = [];
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'ocean';
      tile.wonder = null;
    }
    // A livable patch (the city-state floor, design 2026-11-25) around q=width-1, r=5.
    paintLandPatch(state, { q: width - 1, r: 5 });

    const result = placeMinorCivs(state, 'small');

    // The only passable candidate is at q=width-1, r=5 — raw distance from the
    // start at q=0 is width-1 (far), but the pre-fix code treated it as
    // wrapped-distance 1 (adjacent) regardless of wrapsHorizontally, rejecting
    // it and leaving 0 minor civs placed on a map that doesn't actually wrap.
    expect(Object.keys(result.minorCivs).length).toBeGreaterThan(0);
  });

  it('respects distance between minor civs', () => {
    const state = createNewGame(undefined, 'mc-inter-test', 'medium');
    const result = placeMinorCivs(state, 'medium');
    const mcCities = Object.values(result.minorCivs).map(mc => result.cities[mc.cityId]);
    for (let i = 0; i < mcCities.length; i++) {
      for (let j = i + 1; j < mcCities.length; j++) {
        expect(hexDistance(fixtureValue(mcCities[i]).position, fixtureValue(mcCities[j]).position)).toBeGreaterThanOrEqual(10);
      }
    }
  });

  it('creates city and garrison for each minor civ', () => {
    const state = createNewGame(undefined, 'mc-city-test', 'small');
    const result = placeMinorCivs(state, 'small');
    for (const mc of Object.values(result.minorCivs)) {
      expect(fixtureValue(result.cities[mc.cityId]).owner).toBe(`mc-${mc.definitionId}`);
      expect(fixtureValue(result.cities[mc.cityId]).population).toBe(3);
      expect(mc.units.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('keeps minor-civ city labels globally unique during placement', () => {
    const state = createNewGame(undefined, 'mc-unique-test', 'medium');
    const result = placeMinorCivs(state, 'medium');
    const names = Object.values(result.minorCivs).map(mc => fixtureValue(result.cities[mc.cityId]).name);

    expect(new Set(names).size).toBe(names.length);
  });

  it('does not place on impassable terrain', () => {
    const state = createNewGame(undefined, 'mc-terrain-test', 'small');
    const result = placeMinorCivs(state, 'small');
    const impassable = ['ocean', 'coast', 'mountain'];
    for (const mc of Object.values(result.minorCivs)) {
      const city = result.cities[mc.cityId];
      const tile = state.map.tiles[hexKey(fixtureValue(city).position)];
      expect(impassable).not.toContain(fixtureValue(tile).terrain);
    }
  });

  it('initializes diplomacy with major civs only', () => {
    const state = createNewGame(undefined, 'mc-diplo-test', 'small');
    const result = placeMinorCivs(state, 'small');
    for (const mc of Object.values(result.minorCivs)) {
      const relKeys = Object.keys(mc.diplomacy.relationships);
      expect(relKeys).toContain('player');
      expect(relKeys).toContain('ai-1');
      // Should NOT contain other minor civ IDs
      for (const key of relKeys) {
        expect(key.startsWith('mc-')).toBe(false);
      }
    }
  });
});

describe('minor civ turn processing', () => {
  it('a tech finished by an allied city-state\'s science is announced and its consequences applied, as research is', () => {
    const state = cityStateBoard('minor-ally-science-completes');
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    mc.definitionId = 'alexandria'; // +3 science per turn to an ally
    mc.chainStatusByCiv = { ...mc.chainStatusByCiv, player: { ...(mc.chainStatusByCiv.player ?? {}), status: 'allied' } as never };
    const techState = owned(owned(state.civilizations, 'player'), 'techState');
    const tech = TECH_TREE.find(candidate => candidate.id === 'gathering')!;
    techState.currentResearch = tech.id;
    techState.researchProgress = getEffectiveTechCost(tech, techState.completed) - 1;
    const bus = new EventBus();
    const completed: string[] = [];
    bus.on('tech:completed', ({ civId, techId }) => { if (civId === 'player') completed.push(techId); });

    const result = processMinorCivTurn(state, bus);

    expect(fixtureValue(result.civilizations.player).techState.completed).toContain('gathering');
    expect(completed).toEqual(['gathering']);
  });

  it('runs hidden economy before minor-civ planning so completed units cannot act same turn', () => {
    const state = cityStateBoard('minor-economy-turn-order');
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    setTargetCivEra(state, 2);
    const city = owned(state.cities, fixtureValue(mc).cityId);
    city.productionQueue = ['warrior'];
    city.productionProgress = 999;
    fixtureValue(mc).economy = { policy: 'defense', posture: 'mobilizing', lastProcessedTurn: 0 };
    const beforeIds = new Set(Object.keys(state.units));

    const result = processMinorCivTurn(state, new EventBus());
    const created = Object.values(result.units).find(unit => !beforeIds.has(unit.id))!;

    expect(created.owner).toBe(mcId);
    expect(created.hasActed).toBe(true);
    expect(result.opponentAI?.minorCivs[mcId]?.assignedUnitIds).toContain(created.id);
  });

  it('does not spawn both a production defender and an emergency levy in one minor-civ turn (#951)', () => {
    const state = cityStateBoard('minor-economy-no-double-spawn');
    state.era = 2;
    const mcId = Object.keys(state.minorCivs)[0]!;
    setTargetCivEra(state, 2);
    const mc = owned(state.minorCivs, mcId);
    const city = owned(state.cities, fixtureValue(mc).cityId);
    city.population = 4;
    city.productionQueue = ['warrior'];
    city.productionProgress = 999;
    fixtureValue(mc).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 90,
        status: 'coalition-talks',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };
    const beforeMinorUnits = fixtureValue(mc).units.filter(unitId => state.units[unitId]).length;

    const result = processMinorCivTurn(state, new EventBus());
    const afterMinorUnits = fixtureValue(result.minorCivs[mcId]).units.filter(unitId => result.units[unitId]).length;

    expect(afterMinorUnits - beforeMinorUnits).toBe(1);
  });

  it('production-backed defenders stay within local force projection', () => {
    const state = cityStateBoard('minor-economy-local-defense');
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    const city = owned(state.cities, fixtureValue(mc).cityId);
    const distant = createUnit('warrior', 'barbarian', { q: fixtureValue(city).position.q + 9, r: fixtureValue(city).position.r }, state.idCounters);
    distant.id = 'distant-raider';
    state.units[distant.id] = distant;
    fixtureValue(city).productionQueue = ['warrior'];
    fixtureValue(city).productionProgress = 999;
    fixtureValue(mc).economy = { policy: 'defense', posture: 'mobilizing', lastProcessedTurn: 0 };

    const result = processMinorCivTurn(state, new EventBus());

    expect(JSON.stringify(result.opponentAI?.minorCivs[mcId])).not.toContain('distant-raider');
  });

  it('purposefully intercepts always-hostile units inside its territory', () => {
    const state = cityStateBoard('mc-purposeful-defense');
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = state.minorCivs[mcId];
    const city = state.cities[fixtureValue(mc).cityId];
    const garrison = owned(state.units, fixtureValue(fixtureValue(mc).units[0]));
    const targetPosition = Object.values(state.map.tiles)
      .map(tile => tile.coord)
      .find(coord =>
        hexDistance(coord, fixtureValue(city).position) === 1
        && !['ocean', 'coast', 'mountain'].includes(fixtureValue(state.map.tiles[hexKey(coord)]).terrain))!;
    fixtureValue(garrison).position = { ...fixtureValue(city).position };
    const raider = createUnit('warrior', 'barbarian', targetPosition, state.idCounters);
    raider.id = 'local-raider';
    state.units[raider.id] = raider;
    const before = structuredClone(state);

    const result = processMinorCivTurn(
      state,
      new EventBus(),
    );

    expect(state).toEqual(before);
    expect(result.opponentAI?.minorCivs[mcId]).toMatchObject({
      objective: 'defend',
      target: { kind: 'unit', id: raider.id },
    });
    expect(result.units[fixtureValue(garrison).id]?.hasActed).toBe(true);
  });

  it('does not attack a peaceful major or target anything outside radius six', () => {
    const state = cityStateBoard('mc-purposeful-bounds');
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = state.minorCivs[mcId];
    const city = state.cities[fixtureValue(mc).cityId];
    const peaceful = owned(state.units, fixtureValue(fixtureValue(state.civilizations.player).units[0]));
    peaceful.position = { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r };
    const distant = createUnit(
      'warrior',
      'barbarian',
      { q: fixtureValue(city).position.q + 8, r: fixtureValue(city).position.r },
      state.idCounters,
    );
    distant.id = 'distant-raider';
    state.units[distant.id] = distant;

    const result = processMinorCivTurn(
      state,
      new EventBus(),
    );

    expect(fixtureValue(result.opponentAI?.minorCivs[mcId]).target).toMatchObject({
      kind: 'region',
    });
    expect(fixtureValue(result.units[peaceful.id]).health).toBe(peaceful.health);
    expect(JSON.stringify(result.opponentAI?.minorCivs[mcId])).not.toContain(distant.id);
  });

  it('returns a badly damaged unit toward its city without changing combat stats', () => {
    const state = cityStateBoard('mc-purposeful-retreat');
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = state.minorCivs[mcId];
    const city = state.cities[fixtureValue(mc).cityId];
    const garrison = owned(state.units, fixtureValue(fixtureValue(mc).units[0]));
    const start = Object.values(state.map.tiles)
      .map(tile => tile.coord)
      .find(coord =>
        hexDistance(coord, fixtureValue(city).position) === 4
        && !['ocean', 'coast', 'mountain'].includes(fixtureValue(state.map.tiles[hexKey(coord)]).terrain))!;
    fixtureValue(garrison).position = start;
    fixtureValue(garrison).health = 10;
    const strengthBefore = UNIT_DEFINITIONS[fixtureValue(garrison).type].strength;

    const result = processMinorCivTurn(
      state,
      new EventBus(),
    );

    expect(hexDistance(fixtureValue(result.units[fixtureValue(garrison).id]).position, fixtureValue(city).position))
      .toBeLessThan(hexDistance(start, fixtureValue(city).position));
    expect(UNIT_DEFINITIONS[fixtureValue(result.units[fixtureValue(garrison).id]).type].strength).toBe(strengthBefore);
  });

  it('never steps onto a tile a structure blocks, such as a camp or pirate stronghold (#1704)', () => {
    const state = cityStateBoard('mc-purposeful-retreat');
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = state.minorCivs[mcId];
    const city = state.cities[fixtureValue(mc).cityId];
    const garrison = owned(state.units, fixtureValue(fixtureValue(mc).units[0]));
    garrison.position = Object.values(state.map.tiles)
      .map(tile => tile.coord)
      .find(coord =>
        hexDistance(coord, fixtureValue(city).position) === 4
        && !['ocean', 'coast', 'mountain'].includes(fixtureValue(state.map.tiles[hexKey(coord)]).terrain))!;
    garrison.health = 10;

    // Block every step it would choose, one at a time, until it has nowhere legal to go.
    const blocked: string[] = [];
    for (let guard = 0; guard < 6; guard++) {
      const order = planPurposefulMinorCivTurn(state, mcId).moveOrders.find(entry => entry.unitId === garrison.id);
      if (!order) break;
      expect(blocked).not.toContain(hexKey(order.to));
      blocked.push(hexKey(order.to));
      state.barbarianCamps[`blocker-${guard}`] = {
        id: `blocker-${guard}`, position: order.to, strength: 10, spawnCooldown: 3,
      } as (typeof state.barbarianCamps)[string];
    }
    expect(blocked.length).toBeGreaterThan(0);
  });

  it('abandons a persisted retaliation target after peace', () => {
    const state = cityStateBoard('mc-purposeful-peace');
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = state.minorCivs[mcId];
    const city = state.cities[fixtureValue(mc).cityId];
    const playerUnit = owned(state.units, fixtureValue(fixtureValue(state.civilizations.player).units[0]));
    fixtureValue(playerUnit).position = { q: fixtureValue(city).position.q + 3, r: fixtureValue(city).position.r };
    ownedDiplomacy(fixtureValue(mc)).atWarWith.push('player');
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith.push(mcId);
    const wartime = planPurposefulMinorCivTurn(state, mcId);
    ownedOpponentAI(state).minorCivs[mcId] = draftOf(wartime.plan!);

    ownedDiplomacy(fixtureValue(mc)).atWarWith = [];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];
    const peacetime = planPurposefulMinorCivTurn(state, mcId);

    expect(peacetime.plan?.target).toMatchObject({ kind: 'region' });
    expect(peacetime.attackOrders).toEqual([]);
  });

  it('does not free-replace a lost garrison once the hidden economy manages the city-state', () => {
    const state = cityStateBoard('mc-garrison');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = owned(state.minorCivs, mcId);
    // Remove garrison unit
    for (const uid of fixtureValue(mc).units) {
      delete state.units[uid];
    }
    fixtureValue(mc).units = [];
    fixtureValue(mc).garrisonCooldown = 1;

    const result = processMinorCivTurn(state, bus);
    expect(fixtureValue(result.minorCivs[mcId]).garrisonCooldown).toBe(1);
    expect(fixtureValue(result.minorCivs[mcId]).units).toHaveLength(0);

    const result2 = processMinorCivTurn(result, bus);
    expect(fixtureValue(result2.minorCivs[mcId]).units).toHaveLength(0);
    expect(fixtureValue(result2.minorCivs[mcId]).economy?.lastProcessedTurn).toBe(state.turn);
  });

  it('skips garrison respawn when city hex is occupied by another unit', () => {
    const state = cityStateBoard('mc-garrison-blocked');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = owned(state.minorCivs, mcId);
    const city = state.cities[fixtureValue(mc).cityId];
    if (!city) throw new Error('fixture precondition failed: city');

    // Kill the garrison
    for (const uid of fixtureValue(mc).units) {
      delete state.units[uid];
    }
    fixtureValue(mc).units = [];
    fixtureValue(mc).garrisonCooldown = 0;

    // Place a player unit on the city hex
    const occupier = createUnit('warrior', 'player', city.position, mkC());
    state.units[occupier.id] = occupier;

    const result = processMinorCivTurn(state, bus);

    // Garrison must NOT have been spawned — hex is blocked
    expect(fixtureValue(result.minorCivs[mcId]).units.length).toBe(0);
  });

  it('does not free-respawn a garrison on an economy-managed city-state even when city hex is free', () => {
    const state = cityStateBoard('mc-garrison-free');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = owned(state.minorCivs, mcId);

    // Kill the garrison
    for (const uid of fixtureValue(mc).units) {
      delete state.units[uid];
    }
    fixtureValue(mc).units = [];
    fixtureValue(mc).garrisonCooldown = 0;

    const result = processMinorCivTurn(state, bus);

    expect(fixtureValue(result.minorCivs[mcId]).units).toHaveLength(0);
    expect(fixtureValue(result.minorCivs[mcId]).economy?.lastProcessedTurn).toBe(state.turn);
  });

  it('applies ally bonus to allied major civ', () => {
    const state = cityStateBoard('mc-ally');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = owned(state.minorCivs, mcId);
    mc.definitionId = 'carthage';
    ownedDiplomacy(mc).relationships.player = 65;
    mc.chainStatusByCiv.player = {
      chainId: 'trade-partnership', status: 'allied', statusTurn: state.turn, earnedTurn: state.turn,
    };
    const goldBefore = fixtureValue(state.civilizations.player).gold;

    const result = processMinorCivTurn(state, bus);
    expect(fixtureValue(result.civilizations.player).gold).toBe(goldBefore + 5);
  });

  it('does not apply an ally bonus from relationship score alone', () => {
    const state = cityStateBoard('mc-score-not-alliance');
    const mcId = Object.keys(state.minorCivs)[0];
    const mc = owned(state.minorCivs, fixtureValue(mcId));
    mc.definitionId = 'carthage';
    ownedDiplomacy(mc).relationships.player = 65;
    const goldBefore = fixtureValue(state.civilizations.player).gold;

    const result = processMinorCivTurn(state, bus);

    expect(fixtureValue(result.civilizations.player).gold).toBe(goldBefore);
  });

  it('does not mutate the input state while processing quests and garrisons', () => {
    const state = cityStateBoard('mc-turn-immutable');
    const mcId = Object.keys(state.minorCivs)[0];
    const city = state.cities[fixtureValue(state.minorCivs[fixtureValue(mcId)]).cityId];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(city).position)] = 'fog';
    const before = structuredClone(state);

    const result = processMinorCivTurn(state, new EventBus());

    expect(state).toEqual(before);
    expect(result).not.toBe(state);
  });

  it('skips destroyed minor civs', () => {
    const state = cityStateBoard('mc-destroyed');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    owned(state.minorCivs, mcId).isDestroyed = true;

    const result = processMinorCivTurn(state, bus);
    expect(fixtureValue(result.minorCivs[mcId]).isDestroyed).toBe(true);
  });

  it('does not issue a quest to a player who has not discovered the minor civ', () => {
    const state = cityStateBoard('mc-undiscovered-quest');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');

    let questIssued = false;
    const localBus = new EventBus();
    localBus.on('minor-civ:quest-issued', ({ majorCivId }: { majorCivId: string }) => {
      if (majorCivId === 'player') {
        questIssued = true;
      }
    });

    processMinorCivTurn(state, localBus);

    expect(fixtureValue(state.minorCivs[mcId]).activeQuests.player).toBeUndefined();
    expect(questIssued).toBe(false);
  });

  it('issues a quest after the player has discovered the city-state', () => {
    const state = cityStateBoard('mc-discovered-quest');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    owned(state.minorCivs, mcId).definitionId = 'carthage';
    owned(state.civilizations, 'player').gold = 500;
    const city = state.cities[fixtureValue(state.minorCivs[mcId]).cityId];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(city).position)] = 'fog';

    let questIssued = false;
    const localBus = new EventBus();
    localBus.on('minor-civ:quest-issued', ({ minorCivId, majorCivId }: { minorCivId: string; majorCivId: string }) => {
      if (minorCivId === mcId && majorCivId === 'player') {
        questIssued = true;
      }
    });

    const result = processMinorCivTurn(state, localBus);

    expect(Object.keys(fixtureValue(result.minorCivs[mcId]).activeQuests)).toContain('player');
    expect(fixtureValue(state.minorCivs[mcId]).activeQuests.player).toBeUndefined();
    expect(questIssued).toBe(true);
  });
});

describe('era advancement', () => {
  function advanceMajorityToEra(state: ReturnType<typeof createNewGame>, era: number): void {
    const activeCivIds = Object.values(state.civilizations)
      .filter(civ => !civ.isEliminated)
      .map(civ => civ.id)
      .sort();
    const required = Math.floor(activeCivIds.length / 2) + 1;
    const completed = Array.from({ length: Math.max(0, era - 1) }, (_, index) => index + 2)
      .flatMap(candidate => {
        const techs = getEraAdvancementTechs(candidate);
        return techs.slice(0, Math.ceil(techs.length * (candidate <= 3 ? 0.5 : candidate <= 8 ? 0.6 : 0.55))).map(tech => tech.id);
      });
    for (const civId of activeCivIds.slice(0, required)) {
      owned(owned(state.civilizations, civId), 'techState').completed = [...completed];
    }
  }

  it('advances World Age when a strict majority reaches the next personal era', () => {
    const state = cityStateBoard('era-test');
    state.era = 1;
    advanceMajorityToEra(state, 2);
    const newEra = checkEraAdvancement(state);
    expect(newEra).toBe(2);
  });

  it('does not advance World Age when only one civilization reaches an era', () => {
    const state = cityStateBoard('era-single-tech');
    state.era = 1;
    const era2Techs = getEraAdvancementTechs(2);
    owned(owned(state.civilizations, 'player'), 'techState').completed = era2Techs.slice(0, Math.ceil(era2Techs.length * 0.5)).map(tech => tech.id);
    const newEra = checkEraAdvancement(state);
    expect(newEra).toBe(1);
  });

  it('requires contiguous personal progress before a majority can advance World Age', () => {
    const state = cityStateBoard('era-five-advance');
    state.era = 1;
    advanceMajorityToEra(state, 5);
    const newEra = checkEraAdvancement(state);
    expect(newEra).toBe(5);
  });
});

describe('minor civ era upgrades', () => {
  it('does not rewrite the garrison unit type when local pressure era advances', () => {
    const state = cityStateBoard('mc-era-up');
    state.era = 2;
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = owned(state.minorCivs, mcId);
    mc.lastEraUpgrade = 1;
    setNearbyPressureEra(state, mcId, 2);

    const next = processMinorCivEraUpgrade(state, mc);
    const garrison = next.units[fixtureValue(mc.units[0])];
    expect(fixtureValue(garrison).type).toBe('warrior');
    expect(fixtureValue(next.minorCivs[mcId]).lastEraUpgrade).toBe(2);
  });

  it('grants no free population when local pressure era advances', () => {
    const state = cityStateBoard('mc-era-pop');
    state.era = 2;
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = owned(state.minorCivs, mcId);
    mc.lastEraUpgrade = 1;
    setNearbyPressureEra(state, mcId, 2);
    const popBefore = fixtureValue(state.cities[mc.cityId]).population;

    const next = processMinorCivEraUpgrade(state, mc);
    expect(fixtureValue(next.cities[mc.cityId]).population).toBe(popBefore);
  });

  it('does not rewrite the garrison even after many eras of world progression', () => {
    const state = cityStateBoard('mc-era-twelve');
    state.era = 12;
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    mc.lastEraUpgrade = 4;
    setNearbyPressureEra(state, mcId, 12);

    const next = processMinorCivEraUpgrade(state, mc);

    expect(fixtureValue(next.units[fixtureValue(mc.units[0])]).type).toBe('warrior');
    expect(fixtureValue(next.minorCivs[mcId]).lastEraUpgrade).toBe(12);
  });

  it('does not advance lastEraUpgrade beyond the nearby civilization pressure era', () => {
    const state = cityStateBoard('mc-local-era-cap');
    state.era = 12;
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    mc.lastEraUpgrade = 1;

    const next = processMinorCivEraUpgrade(state, mc);

    expect(fixtureValue(next.units[fixtureValue(mc.units[0])]).type).toBe('warrior');
    expect(fixtureValue(next.minorCivs[mcId]).lastEraUpgrade).toBe(1);
  });

  it('does not rewrite a production-backed unit the economy just trained', () => {
    const state = cityStateBoard('mc-era-no-duplicate-upgrade');
    state.era = 2;
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    const trainedUnit = createUnit('swordsman', mcId, fixtureValue(state.cities[fixtureValue(mc).cityId]).position, state.idCounters);
    state.units[trainedUnit.id] = trainedUnit;
    fixtureValue(mc).units = [...fixtureValue(mc).units, trainedUnit.id];
    fixtureValue(mc).lastEraUpgrade = 1;
    setNearbyPressureEra(state, mcId, 2);

    const next = processMinorCivEraUpgrade(state, fixtureValue(mc));

    expect(fixtureValue(next.units[trainedUnit.id]).type).toBe('swordsman');
    expect(fixtureValue(next.units[fixtureValue(fixtureValue(mc).units[0])]).type).toBe('warrior');
  });

  it('does not batch-rewrite multiple existing units at once', () => {
    const state = cityStateBoard('mc-era-no-batch-rewrite');
    state.era = 2;
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    const city = state.cities[fixtureValue(mc).cityId];
    const second = createUnit('scout', mcId, fixtureValue(city).position, state.idCounters);
    state.units[second.id] = second;
    fixtureValue(mc).units = [...fixtureValue(mc).units, second.id];
    const typesBefore = fixtureValue(mc).units.map(id => fixtureValue(state.units[id]).type);
    fixtureValue(mc).lastEraUpgrade = 1;
    setNearbyPressureEra(state, mcId, 2);

    const next = processMinorCivEraUpgrade(state, fixtureValue(mc));

    const typesAfter = fixtureValue(mc).units.map(id => fixtureValue(next.units[id]).type);
    expect(typesAfter).toEqual(typesBefore);
  });
});

describe('conquest mechanics', () => {
  // #999: every real caller of conquestMinorCiv (AI, both player UI paths) independently
  // verifies war status BEFORE calling it -- `conquestMinorCiv` itself has never checked this.
  // That is caller-discipline-only enforcement of a canonical rule, the exact shape #843/#845/
  // #965/#970 already showed is fragile for movement. This pins the executor itself refusing,
  // so a future caller cannot reintroduce the bypass by forgetting the check.
  it('refuses to conquer a minor civ the conqueror is not at war with', () => {
    const state = cityStateBoard('mc-conquer-no-war');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    expect(fixtureValue(state.civilizations.player).diplomacy.atWarWith).not.toContain(mcId);

    const result = conquestMinorCiv(state, mcId, 'player');

    expect(result.conquered).toBe(false);
    expect(fixtureValue(result.state.minorCivs[mcId]).isDestroyed).toBe(false);
    expect(fixtureValue(result.state.cities[fixtureValue(state.minorCivs[mcId]).cityId]).owner).toBe(mcId);
  });

  it.each(['conquest', 'absorption'])('retires only the departing city-state plan on %s', transition => {
    const state = cityStateBoard('mc-conquer');
    const ids = Object.keys(state.minorCivs);
    const id = fixtureValue(ids[0]);
    const plans = ownedOpponentAI(state).minorCivs;
    for (const key of ids) {
      const { plan } = planPurposefulMinorCivTurn(state, key);
      if (plan) plans[key] = draftOf(plan);
    }
    expect(Object.keys(plans)).toContain(id);
    const { [id]: removed, ...remaining } = plans;
    if (transition === 'conquest') ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [id];
    const result = transition === 'conquest' ? conquestMinorCiv(state, id, 'player') : peacefullyAbsorbMinorCiv(state, id, 'player');
    expect(result.state.opponentAI?.minorCivs).toEqual(remaining);
    expect(plans[id]).toBe(removed);
  });

  it('marks minor civ as destroyed on conquest', () => {
    const state = cityStateBoard('mc-conquer');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [mcId];

    const result = conquestMinorCiv(state, mcId, 'player');
    expect(fixtureValue(result.state.minorCivs[mcId]).isDestroyed).toBe(true);
    expect(fixtureValue(state.minorCivs[mcId]).isDestroyed).toBe(false);
  });

  it('transfers city to conqueror', () => {
    const state = cityStateBoard('mc-transfer');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = state.minorCivs[mcId];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [mcId];

    const result = conquestMinorCiv(state, mcId, 'player');
    expect(fixtureValue(result.state.cities[fixtureValue(mc).cityId]).owner).toBe('player');
    expect(fixtureValue(result.state.civilizations.player).cities).toContain(fixtureValue(mc).cityId);
  });

  it('ends the destroyed city-state’s wars for every opponent', () => {
    const state = cityStateBoard('mc-conquest-wars');
    const [mcId, otherMinorId] = Object.keys(state.minorCivs);
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [fixtureValue(mcId), fixtureValue(otherMinorId)];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = [fixtureValue(mcId)];
    ownedDiplomacy(fixtureValue(state.minorCivs[fixtureValue(mcId)])).atWarWith = ['player', 'ai-1'];
    ownedDiplomacy(fixtureValue(state.minorCivs[fixtureValue(otherMinorId)])).atWarWith = ['player'];

    const result = conquestMinorCiv(state, fixtureValue(mcId), 'player');

    expect(result.conquered).toBe(true);
    expect(fixtureValue(result.state.civilizations.player).diplomacy.atWarWith).toEqual([otherMinorId]);
    expect(fixtureValue(result.state.civilizations['ai-1']).diplomacy.atWarWith).toEqual([]);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(mcId)]).diplomacy.atWarWith).toEqual([]);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(otherMinorId)]).diplomacy.atWarWith).toEqual(['player']);
    expect(fixtureValue(state.civilizations['ai-1']).diplomacy.atWarWith).toEqual([mcId]);
  });

  it('clears stale wars with city-states destroyed in older saves', () => {
    const state = cityStateBoard('mc-destroyed-war');
    const mc = ownedFirst(state.minorCivs);
    mc.isDestroyed = true;
    ownedDiplomacy(mc).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [mc.id];

    const next = processMinorCivTurn(state, bus);

    expect(fixtureValue(next.civilizations.player).diplomacy.atWarWith).not.toContain(mc.id);
    expect(fixtureValue(next.minorCivs[mc.id]).diplomacy.atWarWith).toEqual([]);
  });

  it('records local regional grievance instead of penalizing every minor civ', () => {
    const state = cityStateBoard('mc-regional-grievance');
    state.era = 2;
    const mcIds = Object.keys(state.minorCivs);
    const conquered = state.minorCivs[fixtureValue(mcIds[0])];
    const nearby = state.minorCivs[fixtureValue(mcIds[1])];
    const distant = state.minorCivs[fixtureValue(mcIds[2])];
    owned(state.cities, fixtureValue(nearby).cityId).position = { ...fixtureValue(state.cities[fixtureValue(conquered).cityId]).position, q: fixtureValue(state.cities[fixtureValue(conquered).cityId]).position.q + 11 };
    owned(state.cities, fixtureValue(distant).cityId).position = { ...fixtureValue(state.cities[fixtureValue(conquered).cityId]).position, q: fixtureValue(state.cities[fixtureValue(conquered).cityId]).position.q + 20 };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [fixtureValue(conquered).id];

    const result = conquestMinorCiv(state, fixtureValue(conquered).id, 'player');

    expect(fixtureValue(result.state.minorCivs[fixtureValue(nearby).id]).regionalGrievanceByCiv?.player).toMatchObject({
      targetCivId: 'player',
      pressure: expect.any(Number),
      status: expect.stringMatching(/wary|mobilizing|coalition-talks/),
    });
    expect(fixtureValue(result.state.minorCivs[fixtureValue(nearby).id]).diplomacy.relationships.player).toBeLessThan(0);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(distant).id]).regionalGrievanceByCiv?.player).toBeUndefined();
    expect(fixtureValue(result.state.minorCivs[fixtureValue(distant).id]).diplomacy.relationships.player).toBe(0);
  });

  it('keeps Era 1 city-states wary without creating a formal coalition', () => {
    const state = cityStateBoard('mc-era-one-grievance');
    state.era = 1;
    const mcIds = Object.keys(state.minorCivs);
    const conquered = state.minorCivs[fixtureValue(mcIds[0])];
    const nearby = state.minorCivs[fixtureValue(mcIds[1])];
    owned(state.cities, fixtureValue(nearby).cityId).position = { ...fixtureValue(state.cities[fixtureValue(conquered).cityId]).position, q: fixtureValue(state.cities[fixtureValue(conquered).cityId]).position.q + 11 };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [fixtureValue(conquered).id];

    const result = conquestMinorCiv(state, fixtureValue(conquered).id, 'player');

    expect(fixtureValue(result.state.minorCivs[fixtureValue(nearby).id]).regionalGrievanceByCiv?.player?.status).toBe('wary');
    expect(result.state.minorCivCoalitions).toEqual({});
  });

  it('records regional grievance for AI conquest through the shared helper', () => {
    const state = cityStateBoard('mc-ai-regional-grievance');
    state.era = 2;
    const aiId = Object.keys(state.civilizations).find(civId => civId.startsWith('ai-'))!;
    const mcIds = Object.keys(state.minorCivs);
    const conquered = state.minorCivs[fixtureValue(mcIds[0])];
    const nearby = state.minorCivs[fixtureValue(mcIds[1])];
    owned(state.cities, fixtureValue(nearby).cityId).position = { ...fixtureValue(state.cities[fixtureValue(conquered).cityId]).position, q: fixtureValue(state.cities[fixtureValue(conquered).cityId]).position.q + 11 };
    ownedDiplomacy(owned(state.civilizations, aiId)).atWarWith = [fixtureValue(conquered).id];

    const result = conquestMinorCiv(state, fixtureValue(conquered).id, aiId);

    expect(fixtureValue(result.state.minorCivs[fixtureValue(nearby).id]).regionalGrievanceByCiv?.[aiId]?.pressure).toBeGreaterThan(0);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(nearby).id]).diplomacy.relationships[aiId]).toBeLessThan(0);
  });

  it('rejects eliminated civilizations in conquestMinorCiv and peacefullyAbsorbMinorCiv', () => {
    const state = cityStateBoard('mc-elim-conqueror');
    const mcId = Object.keys(state.minorCivs)[0]!;
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [mcId];
    owned(state.civilizations, 'player').isEliminated = true;

    expect(conquestMinorCiv(state, mcId, 'player').conquered).toBe(false);
    expect(peacefullyAbsorbMinorCiv(state, mcId, 'player').absorbed).toBe(false);
  });
});

describe('#593 MR6 — peacefullyAbsorbMinorCiv', () => {
  it('marks the minor civ destroyed, transfers the city, and TRANSFERS (does not delete) garrison units', () => {
    const state = cityStateBoard('mc-peaceful-absorb');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = state.minorCivs[mcId];
    const garrisonUnitIds = [...fixtureValue(mc).units];
    expect(garrisonUnitIds.length).toBeGreaterThan(0);

    const result = peacefullyAbsorbMinorCiv(state, mcId, 'player');

    expect(result.absorbed).toBe(true);
    expect(fixtureValue(result.state.minorCivs[mcId]).isDestroyed).toBe(true);
    expect(fixtureValue(result.state.cities[fixtureValue(mc).cityId]).owner).toBe('player');
    expect(fixtureValue(result.state.civilizations.player).cities).toContain(fixtureValue(mc).cityId);
    for (const unitId of garrisonUnitIds) {
      expect(fixtureValue(result.state.units[unitId]).owner).toBe('player');
      expect(fixtureValue(result.state.civilizations.player).units).toContain(unitId);
    }
    // Original state is untouched (immutable turn processing).
    expect(fixtureValue(state.minorCivs[mcId]).isDestroyed).toBe(false);
  });

  it('gives a transferred mounted garrison unit the new owner\'s movement bonus', () => {
    const state = cityStateBoard('mc-peaceful-absorb-bonus');
    const mcId = Object.keys(state.minorCivs)[0]!;
    owned(state.civilizations, 'player').civType = 'mongolia';
    const horseman = createUnit('horseman', mcId, fixtureValue(state.cities[fixtureValue(state.minorCivs[mcId]).cityId]).position, state.idCounters);
    state.units[horseman.id] = horseman;
    owned(state.minorCivs, mcId).units.push(horseman.id);

    const result = peacefullyAbsorbMinorCiv(state, mcId, 'player');

    expect(result.state.units[horseman.id]).toMatchObject({ owner: 'player', movementBonus: 1 });
  });

  it('reports an alliance-broken transition for any allied major civ', () => {
    const state = cityStateBoard('mc-peaceful-absorb-alliance');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    owned(state.minorCivs, mcId).chainStatusByCiv = {
      player: { status: 'allied', chainId: 'chain-1' } as any,
    };

    const result = peacefullyAbsorbMinorCiv(state, mcId, 'player');

    expect(result.transitions).toContainEqual({ type: 'alliance-broken', majorCivId: 'player', minorCivId: mcId, chainId: 'chain-1' });
  });

  it('does NOT apply a regional grievance to nearby minor civs (peaceful, not a conquest)', () => {
    const state = cityStateBoard('mc-peaceful-absorb-no-grievance');
    state.era = 2;
    const mcIds = Object.keys(state.minorCivs);
    const absorbed = state.minorCivs[fixtureValue(mcIds[0])];
    const nearby = state.minorCivs[fixtureValue(mcIds[1])];
    owned(state.cities, fixtureValue(nearby).cityId).position = { ...fixtureValue(state.cities[fixtureValue(absorbed).cityId]).position, q: fixtureValue(state.cities[fixtureValue(absorbed).cityId]).position.q + 11 };

    const result = peacefullyAbsorbMinorCiv(state, fixtureValue(absorbed).id, 'player');

    expect(fixtureValue(result.state.minorCivs[fixtureValue(nearby).id]).regionalGrievanceByCiv?.player).toBeUndefined();
    expect(fixtureValue(result.state.minorCivs[fixtureValue(nearby).id]).diplomacy.relationships.player).toBe(0);
  });

  it('is a no-op for an already-destroyed minor civ', () => {
    const state = cityStateBoard('mc-peaceful-absorb-destroyed');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    owned(state.minorCivs, mcId).isDestroyed = true;

    const result = peacefullyAbsorbMinorCiv(state, mcId, 'player');

    expect(result.absorbed).toBe(false);
    expect(result.state).toBe(state);
  });
});

describe('emergency levy (#951)', () => {
  it('never spawns a defender from regional grievance processing alone, even under severe pressure', () => {
    const state = cityStateBoard('mc-grievance-never-spawns');
    state.era = 4;
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    setTargetCivEra(state, 4);
    owned(state.cities, fixtureValue(mc).cityId).population = 4;
    fixtureValue(mc).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 95,
        status: 'coalition-talks',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };
    const beforeUnitCount = fixtureValue(mc).units.length;
    const beforePopulation = fixtureValue(state.cities[fixtureValue(mc).cityId]).population;

    const result = processMinorCivRegionalGrievanceTurn(state, mcId);

    expect(fixtureValue(result.minorCivs[mcId]).units).toHaveLength(beforeUnitCount);
    expect(fixtureValue(result.cities[fixtureValue(mc).cityId]).population).toBe(beforePopulation);
  });

  it('levies a weak defender through the live turn path under severe pressure', () => {
    const state = cityStateBoard('mc-levy-live');
    state.era = 4;
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    setTargetCivEra(state, 4);
    const city = owned(state.cities, fixtureValue(mc).cityId);
    fixtureValue(city).population = 3;
    fixtureValue(mc).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 85,
        status: 'coalition-talks',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };
    const beforeUnitIds = new Set(fixtureValue(mc).units);

    const result = processMinorCivTurn(state, bus);
    const current = fixtureValue(result.minorCivs[mcId]);
    const newUnitId = current.units.find(unitId => !beforeUnitIds.has(unitId));

    expect(fixtureValue(result.cities[fixtureValue(mc).cityId]).population).toBe(2);
    const newUnit = result.units[newUnitId!];
    expect(fixtureValue(newUnit).owner).toBe(mcId);
    expect(fixtureValue(newUnit).health).toBe(65);
    expect(fixtureValue(newUnit).hasActed).toBe(true);
    expect(fixtureValue(newUnit).hasMoved).toBe(true);
    expect(UNIT_DEFINITIONS[fixtureValue(newUnit).type].domain ?? 'land').toBe('land');
    expect(current.economy?.levyCooldownUntilTurn).toBeGreaterThan(state.turn);
    expect(current.economy?.localRecoveryUntilTurn).toBeGreaterThan(state.turn);
  });

  it('does not levy from city-states at or below the population floor', () => {
    const state = cityStateBoard('mc-levy-pop-floor');
    state.era = 3;
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    setTargetCivEra(state, 3);
    owned(state.cities, fixtureValue(mc).cityId).population = 2;
    fixtureValue(mc).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 85,
        status: 'coalition-talks',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };

    const result = processMinorCivTurn(state, bus);

    expect(fixtureValue(result.cities[fixtureValue(mc).cityId]).population).toBe(2);
    expect(fixtureValue(result.minorCivs[mcId]).units).toHaveLength(fixtureValue(mc).units.length);
    expect(fixtureValue(result.minorCivs[mcId]).economy?.levyCooldownUntilTurn).toBeUndefined();
  });

  it('does not levy against a merely nearby peaceful unit (early-game safety)', () => {
    const state = cityStateBoard('mc-levy-peaceful-nearby');
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = state.minorCivs[mcId];
    const city = state.cities[fixtureValue(mc).cityId];
    const peaceful = owned(state.units, fixtureValue(fixtureValue(state.civilizations.player).units[0]));
    fixtureValue(peaceful).position = { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r };
    const beforePopulation = fixtureValue(city).population;
    const beforeUnitCount = fixtureValue(mc).units.length;

    const result = processMinorCivTurn(state, bus);

    expect(fixtureValue(result.cities[fixtureValue(mc).cityId]).population).toBe(beforePopulation);
    expect(fixtureValue(result.minorCivs[mcId]).units).toHaveLength(beforeUnitCount);
    expect(fixtureValue(result.minorCivs[mcId]).economy?.levyCooldownUntilTurn).toBeUndefined();
  });

  it('does not levy a second time before the cooldown elapses', () => {
    const state = cityStateBoard('mc-levy-cooldown');
    state.era = 4;
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    setTargetCivEra(state, 4);
    owned(state.cities, fixtureValue(mc).cityId).population = 4;
    fixtureValue(mc).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 85,
        status: 'coalition-talks',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };

    const afterFirstLevy = processMinorCivTurn(state, bus);
    const populationAfterFirstLevy = fixtureValue(afterFirstLevy.cities[fixtureValue(mc).cityId]).population;
    expect(populationAfterFirstLevy).toBe(3);

    const afterSecondTurn = processMinorCivTurn(afterFirstLevy, bus);

    expect(fixtureValue(afterSecondTurn.cities[fixtureValue(mc).cityId]).population).toBe(populationAfterFirstLevy);
  });

  it('does not levy once the city-state already fields enough standing force', () => {
    const state = cityStateBoard('mc-levy-sufficient-force');
    state.era = 4;
    const mcId = Object.keys(state.minorCivs)[0]!;
    const mc = owned(state.minorCivs, mcId);
    setTargetCivEra(state, 4);
    const city = owned(state.cities, fixtureValue(mc).cityId);
    city.population = 4;
    const extraGarrison = createUnit('warrior', mcId, city.position, mkC());
    extraGarrison.id = 'extra-garrison';
    state.units[extraGarrison.id] = extraGarrison;
    fixtureValue(mc).units = [...fixtureValue(mc).units, extraGarrison.id];
    fixtureValue(mc).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 85,
        status: 'coalition-talks',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };
    const beforeUnitCount = fixtureValue(mc).units.length;

    const result = processMinorCivTurn(state, bus);

    expect(fixtureValue(result.cities[fixtureValue(mc).cityId]).population).toBe(4);
    expect(fixtureValue(result.minorCivs[mcId]).units).toHaveLength(beforeUnitCount);
  });

  it('lets regional pressure heal over time after the decay block expires', () => {
    const state = cityStateBoard('mc-pressure-decay');
    state.era = 2;
    state.turn = 20;
    const mcId = Object.keys(state.minorCivs)[0]!;
    setTargetCivEra(state, 2);
    owned(state.minorCivs, mcId).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 44,
        status: 'mobilizing',
        lastUpdatedTurn: 18,
        decayBlockedUntilTurn: 19,
        causes: [],
      } as any,
    };

    const result = processMinorCivTurn(state, bus);

    expect(fixtureValue(fixtureValue(result.minorCivs[mcId]).regionalGrievanceByCiv?.player).pressure).toBe(42);
    expect(fixtureValue(fixtureValue(result.minorCivs[mcId]).regionalGrievanceByCiv?.player).status).toBe('wary');
  });

  it('does not decay pressure during the post-aggression lockout', () => {
    const state = cityStateBoard('mc-pressure-lockout');
    state.era = 2;
    state.turn = 20;
    const mcId = Object.keys(state.minorCivs)[0]!;
    setTargetCivEra(state, 2);
    owned(state.minorCivs, mcId).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 44,
        status: 'mobilizing',
        lastUpdatedTurn: 18,
        decayBlockedUntilTurn: 22,
        causes: [],
      } as any,
    };

    const result = processMinorCivTurn(state, bus);

    expect(fixtureValue(fixtureValue(result.minorCivs[mcId]).regionalGrievanceByCiv?.player).pressure).toBe(44);
    expect(fixtureValue(fixtureValue(result.minorCivs[mcId]).regionalGrievanceByCiv?.player).status).toBe('wary');
  });

  it('starts coalition talks without declaring war immediately', () => {
    const state = cityStateBoard('mc-coalition-talks');
    state.era = 2;
    const [a, b] = Object.keys(state.minorCivs);
    setTargetCivEra(state, 2);
    for (const id of [a, b]) {
      owned(state.cities, fixtureValue(state.minorCivs[fixtureValue(id)]).cityId).population = 3;
      owned(state.minorCivs, fixtureValue(id)).regionalGrievanceByCiv = {
        player: {
          targetCivId: 'player',
          pressure: 75,
          status: 'coalition-talks',
          lastUpdatedTurn: state.turn,
          decayBlockedUntilTurn: state.turn + 5,
          causes: [],
        } as any,
      };
    }

    const result = processMinorCivTurn(state, bus);
    const coalition = Object.values(result.minorCivCoalitions ?? {})[0];

    // memberIds is always alphabetically sorted (minor-civ-coalition-system.ts),
    // independent of state.minorCivs' insertion order -- assert against that
    // sorted order rather than [a, b]'s incidental placement order.
    expect(coalition).toMatchObject({ targetCivId: 'player', memberIds: [a, b].sort(), status: 'forming' });
    expect(fixtureValue(result.civilizations.player).diplomacy.atWarWith).not.toContain(a);
    expect(fixtureValue(result.civilizations.player).diplomacy.atWarWith).not.toContain(b);
  });

  it('declares coalition war after the talks countdown through both diplomacy records', () => {
    const state = cityStateBoard('mc-coalition-war');
    state.era = 2;
    state.turn = 10;
    const [a, b] = Object.keys(state.minorCivs);
    for (const id of [a, b]) {
      owned(state.cities, fixtureValue(state.minorCivs[fixtureValue(id)]).cityId).population = 3;
      owned(state.minorCivs, fixtureValue(id)).regionalGrievanceByCiv = {
        player: {
          targetCivId: 'player',
          pressure: 75,
          status: 'coalition-talks',
          lastUpdatedTurn: state.turn - 4,
          decayBlockedUntilTurn: state.turn + 1,
          causes: [],
        } as any,
      };
    }
    state.minorCivCoalitions = {
      'coalition-player-6': {
        id: 'coalition-player-6',
        targetCivId: 'player',
        memberIds: [fixtureValue(a), fixtureValue(b)],
        status: 'forming',
        createdTurn: 6,
        updatedTurn: 6,
        cooldownUntilTurn: 10,
      },
    };

    const result = processMinorCivTurn(state, bus);

    expect(fixtureValue(result.minorCivCoalitions?.['coalition-player-6']).status).toBe('active');
    expect(fixtureValue(result.civilizations.player).diplomacy.atWarWith).toEqual(expect.arrayContaining([a, b]));
    expect(fixtureValue(result.minorCivs[fixtureValue(a)]).diplomacy.atWarWith).toContain('player');
    expect(fixtureValue(result.minorCivs[fixtureValue(b)]).diplomacy.atWarWith).toContain('player');
  });

  it('requires regional maturity before coalition talks can start', () => {
    const state = cityStateBoard('mc-coalition-immature');
    state.era = 2;
    const [a, b] = Object.keys(state.minorCivs);
    for (const id of [a, b]) {
      owned(state.cities, fixtureValue(state.minorCivs[fixtureValue(id)]).cityId).population = 2;
      for (const unitId of fixtureValue(state.minorCivs[fixtureValue(id)]).units) delete state.units[unitId];
      owned(state.minorCivs, fixtureValue(id)).units = [];
      owned(state.minorCivs, fixtureValue(id)).garrisonCooldown = 5;
      owned(state.minorCivs, fixtureValue(id)).regionalGrievanceByCiv = {
        player: {
          targetCivId: 'player',
          pressure: 75,
          status: 'coalition-talks',
          lastUpdatedTurn: state.turn,
          decayBlockedUntilTurn: state.turn + 5,
          causes: [],
        } as any,
      };
    }

    const result = processMinorCivTurn(state, bus);

    expect(result.minorCivCoalitions).toEqual({});
  });
});

describe('guerrilla behavior', () => {
  it('spawns guerrilla units when at war (max 2)', () => {
    let state = cityStateBoard('mc-guerrilla');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = fixtureValue(state.minorCivs[mcId]);
    ownedDiplomacy(mc).atWarWith.push('player');

    state = workingStateOf(processGuerrilla(state, mc, bus));
    expect(fixtureValue(state.minorCivs[mcId]).units.length).toBeLessThanOrEqual(3);
  });

  it('does not spawn guerrilla when not at war', () => {
    let state = cityStateBoard('mc-no-guerrilla');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = fixtureValue(state.minorCivs[mcId]);
    const unitsBefore = mc.units.length;

    state = workingStateOf(processGuerrilla(state, mc, bus));
    expect(fixtureValue(state.minorCivs[mcId]).units.length).toBe(unitsBefore);
  });
});

describe('scuffles between minor civs', () => {
  it('leaves the state alone when no city-state unit can reach another', () => {
    const state = cityStateBoard('mc-scuffle');
    expect(processScuffles(state, bus)).toBe(state);
  });

  it('does not resolve scuffle combat when minor-civ melee units are not adjacent', () => {
    const state = cityStateBoard('mc-scuffle-range');
    // #982: the trigger roll is now gameId-rooted, so a turn that clears the
    // 10% threshold for one fixture's gameId is not guaranteed to for
    // another's -- unlike the old turn-only formula, which was gameId-blind
    // and let every fixture in this file share turn 13. Without a turn that
    // actually clears the gate, this test would pass vacuously (0 scuffles
    // because the roll failed, never reaching the adjacency check its name
    // claims to cover). Turn 15 is the first hit for this fixture's own
    // 'mc-scuffle-range' gameId.
    state.turn = 15;
    state.minorCivs = {
      'mc-sparta': {
        id: 'mc-sparta',
        definitionId: 'sparta',
        cityId: 'city-sparta',
        units: ['sparta-warrior'],
        diplomacy: {} as any,
        activeQuests: {},
        chainStatusByCiv: {},
        questCooldownUntilByCiv: {},
        lastNotifiedStatusByCiv: {},
        isDestroyed: false,
        garrisonCooldown: 0,
        lastEraUpgrade: 1,
      },
      'mc-carthage': {
        id: 'mc-carthage',
        definitionId: 'carthage',
        cityId: 'city-carthage',
        units: ['carthage-warrior'],
        diplomacy: {} as any,
        activeQuests: {},
        chainStatusByCiv: {},
        questCooldownUntilByCiv: {},
        lastNotifiedStatusByCiv: {},
        isDestroyed: false,
        garrisonCooldown: 0,
        lastEraUpgrade: 1,
      },
    };
    state.cities = {
      'city-sparta': { id: 'city-sparta', name: 'Sparta', owner: 'mc-sparta', position: { q: 0, r: 0 }, population: 3, buildings: [], productionQueue: [], productionProgress: 0, food: 0, foodNeeded: 10, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost',  unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0 },
      'city-carthage': { id: 'city-carthage', name: 'Carthage', owner: 'mc-carthage', position: { q: 1, r: 0 }, population: 3, buildings: [], productionQueue: [], productionProgress: 0, food: 0, foodNeeded: 10, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost',  unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0 },
    };
    const attacker = createUnit('warrior', 'mc-sparta', { q: 0, r: 0 }, mkC());
    attacker.id = 'sparta-warrior';
    const defender = createUnit('warrior', 'mc-carthage', { q: 2, r: 0 }, mkC());
    defender.id = 'carthage-warrior';
    state.units = { [attacker.id]: attacker, [defender.id]: defender };
    const scuffles: unknown[] = [];
    const localBus = new EventBus();
    localBus.on('minor-civ:scuffle', payload => scuffles.push(payload));

    const next = processScuffles(state, localBus);

    expect(scuffles).toHaveLength(0);
    expect(fixtureValue(next.units['sparta-warrior']).health).toBe(100);
    expect(fixtureValue(next.units['carthage-warrior']).health).toBe(100);
  });

  it('resolves scuffle combat between cities that are only far apart by raw distance, adjacent across the wrap seam (issue #520)', () => {
    const state = cityStateBoard('mc-scuffle-wrap');
    owned(state, 'map').wrapsHorizontally = true;
    const width = state.map.width;
    // #982: minor-civ-scuffle-trigger's roll is now gameId-rooted (was
    // `turn*16807 + mc.id.charCodeAt(3)`, ignoring gameId entirely -- which is
    // why turn 13 previously worked for every gameId used in this file's
    // fixtures). Turn 18 is the first turn where mc-sparta's roll clears the
    // 10% trigger threshold for this fixture's own 'mc-scuffle-wrap' gameId.
    state.turn = 18;
    state.minorCivs = {
      'mc-sparta': {
        id: 'mc-sparta',
        definitionId: 'sparta',
        cityId: 'city-sparta',
        units: ['sparta-warrior'],
        diplomacy: {} as any,
        activeQuests: {},
        chainStatusByCiv: {},
        questCooldownUntilByCiv: {},
        lastNotifiedStatusByCiv: {},
        isDestroyed: false,
        garrisonCooldown: 0,
        lastEraUpgrade: 1,
      },
      'mc-carthage': {
        id: 'mc-carthage',
        definitionId: 'carthage',
        cityId: 'city-carthage',
        units: ['carthage-warrior'],
        diplomacy: {} as any,
        activeQuests: {},
        chainStatusByCiv: {},
        questCooldownUntilByCiv: {},
        lastNotifiedStatusByCiv: {},
        isDestroyed: false,
        garrisonCooldown: 0,
        lastEraUpgrade: 1,
      },
    };
    state.cities = {
      'city-sparta': { id: 'city-sparta', name: 'Sparta', owner: 'mc-sparta', position: { q: 0, r: 0 }, population: 3, buildings: [], productionQueue: [], productionProgress: 0, food: 0, foodNeeded: 10, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost', unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0 },
      'city-carthage': { id: 'city-carthage', name: 'Carthage', owner: 'mc-carthage', position: { q: width - 1, r: 0 }, population: 3, buildings: [], productionQueue: [], productionProgress: 0, food: 0, foodNeeded: 10, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'outpost', unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0 },
    };
    const attacker = createUnit('warrior', 'mc-sparta', { q: 0, r: 0 }, mkC());
    attacker.id = 'sparta-warrior';
    const defender = createUnit('warrior', 'mc-carthage', { q: width - 1, r: 0 }, mkC());
    defender.id = 'carthage-warrior';
    state.units = { [attacker.id]: attacker, [defender.id]: defender };
    const scuffles: unknown[] = [];
    const localBus = new EventBus();
    localBus.on('minor-civ:scuffle', payload => scuffles.push(payload));

    processScuffles(state, localBus);

    expect(scuffles).toHaveLength(1);
  });
});

describe('diplomatic agency', () => {
  it('improves relationship when nearby barbarian camp destroyed', () => {
    const state = cityStateBoard('mc-diplo-react');
    const mcId = Object.keys(state.minorCivs)[0];
    if (!mcId) throw new Error('fixture precondition failed: mcId');
    const mc = fixtureValue(state.minorCivs[mcId]);
    const relBefore = mc.diplomacy.relationships.player ?? 0;

    const next = applyDiplomaticReaction(state, 'camp_destroyed_nearby', 'player', mcId);
    expect(fixtureValue(next.minorCivs[mcId]).diplomacy.relationships.player).toBe(relBefore + 10);
    expect(mc.diplomacy.relationships.player ?? 0).toBe(relBefore);
  });

  it('militaristic minor civ respects strength on attacked_neighbor', () => {
    const state = cityStateBoard('mc-diplo-mil');

    const milEntry = Object.entries(state.minorCivs).find(([, mc]) => {
      const def = MINOR_CIV_DEFINITIONS.find(d => d.id === mc.definitionId);
      return def?.archetype === 'militaristic';
    });
    if (!milEntry) throw new Error('fixture precondition failed: milEntry');
    const [milMcId, milMc] = milEntry;
    const relBefore = milMc.diplomacy.relationships.player ?? 0;

    const next = applyDiplomaticReaction(state, 'attacked_neighbor', 'player', milMcId);
    expect(fixtureValue(next.minorCivs[milMcId]).diplomacy.relationships.player).toBe(relBefore + 5);
  });

  it('cultural minor civ condemns attacked_neighbor', () => {
    const state = cityStateBoard('mc-diplo-cult');

    const cultEntry = Object.entries(state.minorCivs).find(([, mc]) => {
      const def = MINOR_CIV_DEFINITIONS.find(d => d.id === mc.definitionId);
      return def?.archetype === 'cultural';
    });
    if (!cultEntry) throw new Error('fixture precondition failed: cultEntry');
    const [cultMcId, cultMc] = cultEntry;
    const relBefore = cultMc.diplomacy.relationships.player ?? 0;

    const next = applyDiplomaticReaction(state, 'attacked_neighbor', 'player', cultMcId);
    expect(fixtureValue(next.minorCivs[cultMcId]).diplomacy.relationships.player).toBe(relBefore - 15);
  });
});

// #1985: city-states grow in the minor-civ phase, after the round's territory pass. A city-state that grew there claimed
// its wider land only at the next round's pass, so a save made in between reloaded with different borders.
describe('a city-state that grows this round settles its borders this round', () => {
  it('ends the minor-civ phase at the borders a reload computes', async () => {
    const { minorCivsPhase } = await import('@/engine/turn/round-phases/minor-civs');
    const { createRoundPhaseContext } = await import('@/engine/turn/round-phases');
    const state = cityStateBoard('city-state-growth-borders');
    const minorCiv = Object.values(state.minorCivs).find(mc => state.cities[mc.cityId])!;
    const city = owned(state.cities, minorCiv.cityId);
    // One more citizen raises its border pressure (one per two citizens); a full granary makes it grow now.
    city.population = 3;
    city.food = city.foodNeeded * 10;
    const ownedBefore = Object.values(state.map.tiles).filter(tile => tile.owner === minorCiv.id).length;

    const next = minorCivsPhase.run(structuredClone(state), createRoundPhaseContext(state, new EventBus()));
    const { normalizeLoadedState } = await import('@/engine/persistence/save-state-normalization');
    const reloaded = normalizeLoadedState(JSON.parse(JSON.stringify(next))) as GameState;

    expect(next.cities[city.id]!.population).toBe(4);
    const owners = (s: GameState) => Object.fromEntries(Object.entries(s.map.tiles).map(([key, tile]) => [key, tile.owner ?? null]));
    expect(owners(next)).toEqual(owners(reloaded));
    expect(next.cities[city.id]!.ownedTiles).toEqual(reloaded.cities[city.id]!.ownedTiles);
    // Non-vacuous: the growth did widen its borders.
    expect(Object.values(next.map.tiles).filter(tile => tile.owner === minorCiv.id).length).toBeGreaterThan(ownedBefore);
  });
});

describe('a city-state unit goes round what stands in its way (#2302)', () => {
  it('walks home through the gap in a wall instead of stopping in front of it', () => {
    const wall = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(r => [`5,${r}`, { terrain: 'mountain' as const }]));
    const state = createMicroBoard({
      seed: 'city-state-wall', width: 12, height: 9, turn: 40, tiles: wall,
      civs: { player: { units: [] }, 'ai-1': { units: [] } },
      minorCivs: [{ definitionId: 'sparta', at: { q: 9, r: 2 } }],
    });
    const unitId = fixtureValue(fixtureValue(state.minorCivs['mc-sparta']).units[0]);
    owned(state.units, unitId).position = { q: 1, r: 2 };

    for (let turn = 0; turn < 20; turn++) {
      const order = planPurposefulMinorCivTurn(state, 'mc-sparta').moveOrders.find(move => move.unitId === unitId);
      if (order) owned(state.units, unitId).position = order.to;
    }

    expect(mapDistance(state.map, fixtureValue(state.units[unitId]).position, { q: 9, r: 2 })).toBeLessThanOrEqual(3);
  });
});

describe('a city-state answers the hostile it can march against (#2302)', () => {
  it('plans against the raider on its own shore, not the nearer one across a strait', () => {
    const strait = Object.fromEntries(Array.from({ length: 12 }, (_, r) => [`6,${r}`, { terrain: 'ocean' as const }]));
    const state = createMicroBoard({
      seed: 'city-state-strait', width: 14, height: 12, turn: 40, tiles: strait,
      civs: { player: { units: [] }, 'ai-1': { units: [] } },
      minorCivs: [{ definitionId: 'sparta', at: { q: 3, r: 3 } }],
      units: [
        { id: 'across', type: 'warrior', owner: 'barbarian', at: { q: 7, r: 3 } },
        { id: 'ashore', type: 'warrior', owner: 'barbarian', at: { q: 3, r: 8 } },
      ],
    });

    expect(planPurposefulMinorCivTurn(state, 'mc-sparta').plan?.target).toMatchObject({ kind: 'unit', id: 'ashore' });
  });

  it('skips dead or non-finite-movement minor civ units when planning orders', () => {
    const state = createMicroBoard({
      seed: 'city-state-dead-nan-unit', width: 10, height: 10, turn: 40,
      civs: { player: { units: [] }, 'ai-1': { units: [] } },
      minorCivs: [{ definitionId: 'sparta', at: { q: 5, r: 5 } }],
    });
    const unitId = fixtureValue(fixtureValue(state.minorCivs['mc-sparta']).units[0]);
    owned(state.units, unitId).position = { q: 1, r: 5 };
    owned(state.units, unitId).health = Number.NaN;
    expect(planPurposefulMinorCivTurn(state, 'mc-sparta').moveOrders).toEqual([]);

    owned(state.units, unitId).health = 100;
    owned(state.units, unitId).movementPointsLeft = Number.POSITIVE_INFINITY;
    expect(planPurposefulMinorCivTurn(state, 'mc-sparta').moveOrders).toEqual([]);
  });

  it('sanitizes non-finite major civ gold before applying a gold_per_turn minor-civ ally bonus', () => {
    const state = createMicroBoard({
      seed: 'mc-ally-nan-gold', width: 10, height: 10, turn: 10,
      civs: { player: { units: [] }, 'ai-1': { units: [] } },
      minorCivs: [{ definitionId: 'samarkand', at: { q: 5, r: 5 } }],
    });
    ownedDiplomacy(owned(state.minorCivs, 'mc-samarkand')).relationships.player = 80;
    owned(state.minorCivs, 'mc-samarkand').chainStatusByCiv.player = {
      chainId: 'festivals-and-exchange',
      status: 'allied',
      statusTurn: state.turn,
      earnedTurn: state.turn,
    };
    owned(state.civilizations, 'player').gold = Number.NaN;
    const next = processMinorCivTurn(state, bus);
    expect(Number.isFinite(fixtureValue(next.civilizations.player).gold)).toBe(true);
    expect(fixtureValue(next.civilizations.player).gold).toBeGreaterThan(0);
  });

  it('ignores dead units on the city tile in processGuerrilla', async () => {
    const { processGuerrilla } = await import('@/domain/minor-civs/minor-civ.turn');
    const state = createMicroBoard({
      seed: 'mc-guerrilla-dead-occ', width: 10, height: 10, turn: 10,
      civs: { player: { units: [] }, 'ai-1': { units: [] } },
      minorCivs: [{ definitionId: 'sparta', at: { q: 5, r: 5 } }],
    });
    const mc = fixtureValue(state.minorCivs['mc-sparta']);
    const city = fixtureValue(state.cities[mc.cityId]);
    ownedDiplomacy(owned(state.minorCivs, 'mc-sparta')).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['mc-sparta'];
    state.units = {
      'dead-blocker': {
        id: 'dead-blocker',
        type: 'warrior',
        owner: 'player',
        position: city.position,
        health: 0,
        movementPointsLeft: 0,
        experience: 0,
        hasMoved: false,
        hasActed: false,
        isResting: false,
      },
    };
    owned(state.minorCivs, 'mc-sparta').units = [];
    const next = processGuerrilla(state, fixtureValue(state.minorCivs['mc-sparta']), bus);
    expect(fixtureValue(next.minorCivs['mc-sparta']).units.length).toBe(1);
  });
});
