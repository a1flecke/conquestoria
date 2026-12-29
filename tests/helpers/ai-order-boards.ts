import { EXPANSION_SEARCH_RADIUS } from '@/engine/ai/ai-expansion-sites';
import { refreshMajorCivIntel } from '@/engine/ai/ai-perception';
import type { AIForceDemand } from '@/engine/ai/ai-unit-assignment';
import type { HexCoord, UnitType } from '@/core/types';
import type { DemandSource, StandingDemandId } from '@/core/types/ai';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { cityDistance } from '@/domain/cities/city-coords.queries';
import { isCityCenterTerrain, MIN_CITY_CENTER_DISTANCE } from '@/domain/world/city-sites.queries';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { createEspionageCivState, createSpyFromUnit } from '@/systems/espionage-system';
import { hexKey, mapDistance, mapHexesInRange } from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { findPath } from '@/domain/units/pathfinding.queries';
import { canUnitFulfillAIStrategicRole } from '@/domain/units/strategic-roles.queries';
import { giveUnit } from './ai-order-fulfilment';
import { createSmallGameBoard } from './micro-board';
import { fixtureValue } from './fixture-value';
import { owned, ownedDiplomacy } from './owned-state';

/** Found `count` extra cities for `civId` on real, legally spaced land tiles. */
export function addSpacedCities(state: WorkingState, civId: string, count: number): void {
  const civ = owned(state.civilizations, civId);
  const taken = Object.values(state.cities).map(city => city.position);
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    if (civ.cities.length >= count + 1) break;
    if (!isCityCenterTerrain(tile.terrain)) continue;
    if (taken.some(position => cityDistance(tile.coord, position, state.map) < MIN_CITY_CENTER_DISTANCE)) continue;
    const city = foundCity(civId, tile.coord, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities.push(city.id);
    taken.push(tile.coord);
    // The real game founds cities through foundCityInState, which updates visibility
    // around the new city. This raw `foundCity` helper does not -- without revealing a
    // radius here, `buildKnownPathMap`'s fog-bounded map would have no known tiles
    // anywhere near a city founded far from the civ's original starting position, and
    // any expand-candidate site search anchored on it would legitimately find nothing.
    for (const coord of mapHexesInRange(state.map, city.position, EXPANSION_SEARCH_RADIUS)) {
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    }
  }
}

export function spyProcurementGame() {
  const state = createSmallGameBoard({ seed: 'prepared-spy-procurement', civs: { player: { civType: 'rome' }, 'ai-1': {} } });
  const civ = owned(state.civilizations, 'ai-1');
  civ.civType = 'egypt';
  owned(civ, 'techState').completed = ['espionage-scouting', 'espionage-informants'];
  civ.gold = 0;
  addSpacedCities(state, civ.id, 2);
  // #1874: the home guard now reaches the scheduler. A garrison in every city (plus the starting
  // warrior roaming) meets it, so the cities stay free and the test is about spy farming alone.
  for (const cityId of civ.cities) {
    const guard = createUnit('warrior', civ.id, state.cities[cityId]!.position, state.idCounters);
    state.units[guard.id] = guard;
    civ.units.push(guard.id);
  }
  // #1866: a civ with unexplored land asks for a scout, which outranks a first spy; owning one keeps that out.
  const scout = createUnit('scout', civ.id, state.cities[civ.cities[0]!]!.position, state.idCounters);
  state.units[scout.id] = scout;
  civ.units.push(scout.id);
  state.espionage = { ...state.espionage, [civ.id]: { ...createEspionageCivState(), maxSpies: 2 } };
  return { state, civ };
}

// A hunt crisis ends only when its foe dies; before this the AI never went after one, and a beast hunt
// (beasts are off-limits to the AI unless aiContestsBeasts is on) could never end at all.
export function stageHunt(state: WorkingState, flavorId: string, huntEntityId: string): void {
  state.activeCrises = {
    hunt: {
      id: 'hunt', flavorId, archetype: 'hunt', targetCivId: 'ai-1', cityIds: [], tileKeys: [],
      startedTurn: state.turn, stage: 'menacing', turnsInStage: 1, huntEntityId,
    },
  };
}

// #1876: a pirate ship can neither capture nor bombard a city (its profile targets units; pirates never attack
// cities), yet it counted as a city threat. That raised an emergency land defense (priority 500+) at an undefended
// port, and a warrior outbid the galley that could actually answer it. The fixture is the one above, without the
// land garrison.
export function undefendedPiratePort(options: { landRaider?: boolean } = {}) {
  const state = createSmallGameBoard({ seed: 'prepared-pirate-dispatch-port' });
  state.settings = { ...state.settings, aiPressure: 'pirates' };
  const civ = owned(state.civilizations, 'ai-1');
  owned(civ, 'techState').completed = ['galleys'];
  civ.gold = 0;
  const [portPosition, connectedCoast, piratePosition, raiderPosition] =
    [{ q: 8, r: 2 }, { q: 9, r: 2 }, { q: 10, r: 2 }, { q: 8, r: 3 }];
  Object.assign(state.map.tiles[hexKey(portPosition)]!, { terrain: 'plains', resource: null });
  Object.assign(state.map.tiles[hexKey(raiderPosition)]!, { terrain: 'plains', resource: null });
  for (const position of [connectedCoast, piratePosition]) {
    Object.assign(state.map.tiles[hexKey(position)]!, { terrain: 'coast', resource: null });
  }
  for (const unitId of [...civ.units]) delete state.units[unitId];
  civ.units = [];
  const port = foundCity(civ.id, portPosition, state.map, state.idCounters);
  state.cities[port.id] = port;
  civ.cities = [port.id];
  // A worker keeps worker demand quiet; there is no land combat unit at all.
  const worker = createUnit('worker', civ.id, port.position, state.idCounters);
  state.units[worker.id] = worker;
  civ.units.push(worker.id);
  owned(civ, 'visibility').tiles = Object.fromEntries(
    [portPosition, connectedCoast, piratePosition, raiderPosition].map(position => [hexKey(position), 'visible']),
  );
  state.units['pirate-ship'] = { ...createUnit('pirate_frigate', 'pirate-1', piratePosition, state.idCounters), id: 'pirate-ship' };
  state.pirates = {
    ...state.pirates!,
    factions: {
      'pirate-1': {
        id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'blockading',
        maritimeStage: 3, notoriety: 5, shipIds: ['pirate-ship'],
        headquarters: { kind: 'coastal-enclave', position: piratePosition, integrity: 100, maxIntegrity: 100 },
        tributeByCiv: {}, demandByCiv: {}, contract: null,
        intent: { kind: 'blockade', targetCivId: civ.id, targetCityId: port.id, plannedRound: state.turn },
        transitionGuards: { emittedEventKeys: [] },
      },
    },
  };
  if (options.landRaider) {
    state.units['raider'] = { ...createUnit('warrior', 'barbarian', raiderPosition, state.idCounters), id: 'raider' };
  }
  return { state, civ, port };
}

/** One city whose active head needs `iron` the civ cannot get, plus trade partners. */
export function tradeNeedFixture(
  seed: string,
  options: { head?: string | null; partners?: readonly string[] } = {},
): WorkingState {
  const state = createSmallGameBoard({ seed: seed });
  const civ = owned(state.civilizations, 'ai-1');
  addSpacedCities(state, fixtureValue(civ).id, 0);       // exactly one AI city
  addSpacedCities(state, 'player', 0);     // a partner that holds territory
  if (!fixtureValue(civ).techState.completed.includes('trade-routes')) {
    owned(fixtureValue(civ), 'techState').completed = [...fixtureValue(civ).techState.completed, 'trade-routes'];
  }
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    if (tile.resource === 'iron') tile.resource = null;
  }
  const head = options.head === undefined ? 'steel_mill' : options.head;
  if (head) owned(state.cities, fixtureValue(civ).cities[0]!).productionQueue = [head];
  const partners = options.partners ?? ['player'];
  for (const partner of partners) {
    const treaty = {
      type: 'trade_agreement' as const,
      civA: partner,
      civB: fixtureValue(civ).id,
      turnsRemaining: -1,
    };
    ownedDiplomacy(owned(state.civilizations, partner)).treaties.push(treaty);
    ownedDiplomacy(fixtureValue(civ)).treaties.push({ ...treaty });
  }
  return state;
}

/**
 * A peaceful Greek ai-1 with one port: the sea east of its city is open ocean, and only the tiles within three of the
 * city are explored. Greece is neither warlike nor expansionist, so the older port scouting never looked; a civ on
 * its own island then never met anyone (lh-standard-medium).
 */
export function islandPort(seed = 'sea-recon') {
  const state = createSmallGameBoard({ seed: seed });
  state.turn = 40;
  const civ = owned(state.civilizations, 'ai-1');
  civ.civType = 'greece';
  civ.knownCivilizations = [];
  owned(civ, 'techState').completed = ['triremes'];
  const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    const distance = mapDistance(state.map, tile.coord, anchor);
    const east = tile.coord.q > anchor.q || (tile.coord.q === anchor.q && tile.coord.r < anchor.r);
    if (distance >= 1 && distance <= 10 && east) {
      tile.terrain = 'ocean';
      tile.resource = null;
      tile.improvement = 'none';
      tile.wonder = null;
    }
  }
  for (const unitId of [...civ.units]) {
    const unit = state.units[unitId]!;
    if (state.map.tiles[hexKey(unit.position)]!.terrain === 'ocean') {
      delete state.units[unitId];
      civ.units = civ.units.filter(id => id !== unitId);
    }
  }
  const city = foundCity(civ.id, anchor, state.map, state.idCounters);
  state.cities[city.id] = city;
  civ.cities = [city.id];
  owned(civ, 'visibility').tiles = {};
  for (const coord of mapHexesInRange(state.map, anchor, 3)) owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
  const sea = mapHexesInRange(state.map, anchor, 1)
    .find(coord => state.map.tiles[hexKey(coord)]?.terrain === 'ocean')!;
  return { state, civ, city, sea };
}

/** ai-1 with one city at its start and only the tiles within two of it explored, so its own landmass has a frontier. */
export function civWithFrontier(seed = 'land-recon-demand') {
  const state = createSmallGameBoard({ seed: seed });
  state.turn = 10;
  const civ = owned(state.civilizations, 'ai-1');
  const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
  const city = foundCity(civ.id, anchor, state.map, state.idCounters);
  state.cities[city.id] = city;
  civ.cities = [city.id];
  for (const unitId of [...civ.units]) {
    if (state.units[unitId]!.type === 'scout') {
      delete state.units[unitId];
      civ.units = civ.units.filter(id => id !== unitId);
    }
  }
  owned(civ, 'visibility').tiles = {};
  for (const coord of mapHexesInRange(state.map, anchor, 2)) owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
  return { state, civ, city };
}

/** Five cities, each beside a raider: more threatened cities than the civ may hold defense plans for. */
export function overflowGame(spareWarriors = 0) {
  const state = createSmallGameBoard({ seed: 'prepared-overflow-reserve' });
  const civ = owned(state.civilizations, 'ai-1');
  const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
  const land = Object.values(state.map.tiles)
    .filter(tile => ['grassland', 'plains'].includes(tile.terrain))
    .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)));
  const sites = [settler.position];
  for (const tile of land) {
    if (sites.length >= 5) break;
    if (sites.every(site => hexDistance(site, tile.coord) >= 6)) sites.push(tile.coord);
  }
  expect(sites).toHaveLength(5);
  sites.forEach((site, index) => {
    const city = foundCity(civ.id, site, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities.push(city.id);
    owned(civ, 'visibility').tiles[hexKey(site)] = 'visible';
    const threatTile = Object.values(state.map.tiles)
      .filter(tile => hexDistance(site, tile.coord) === 1)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
    const raider = createUnit('warrior', 'barbarian', fixtureValue(threatTile).coord, state.idCounters);
    raider.id = `overflow-raider-${index}`;
    state.units[raider.id] = raider;
    owned(civ, 'visibility').tiles[hexKey(fixtureValue(threatTile).coord)] = 'visible';
  });
  for (let index = 0; index < spareWarriors; index++) {
    const warrior = createUnit('warrior', civ.id, fixtureValue(sites[index % sites.length]), state.idCounters);
    state.units[warrior.id] = warrior;
    civ.units.push(warrior.id);
  }
  return { state, civ };
}

/** Every source of an order but a plan. One that names a city or a contender is its prefix. */
export type OrderBoardSource = StandingDemandId | `${Exclude<DemandSource['kind'], 'plan' | 'standing'>}:`;

/** #1934: one position per standing order source, in which that source orders a unit. The ordering civ is `ai-1`. */
export interface OrderBoard {
  source: OrderBoardSource;
  /** Units the order may take before it must stop: its own cap, plus what a source sharing its role may absorb. */
  maxFills: number;
  build(): WorkingState;
  fill(state: WorkingState, order: AIForceDemand): void;
}

const orderingCiv = (state: WorkingState) => owned(state.civilizations, 'ai-1');

const homePosition = (state: WorkingState): HexCoord => {
  const civ = orderingCiv(state);
  return state.cities[civ.cities[0] ?? '']?.position ?? state.units[civ.units[0]!]!.position;
};

const give = (type: UnitType) => (state: WorkingState): void => {
  giveUnit(state, 'ai-1', type, homePosition(state));
};

const giveRole = (state: WorkingState, order: AIForceDemand): void => {
  const type = (Object.keys(UNIT_DEFINITIONS) as UnitType[])
    .find(candidate => canUnitFulfillAIStrategicRole(candidate, order.role))!;
  giveUnit(state, 'ai-1', type, homePosition(state));
};

function removeUnits(state: WorkingState, matches: (type: UnitType) => boolean): void {
  const civ = orderingCiv(state);
  for (const id of [...civ.units]) {
    if (!matches(state.units[id]!.type)) continue;
    delete state.units[id];
    civ.units = civ.units.filter(unitId => unitId !== id);
  }
}

const isSoldier = (type: UnitType): boolean => (UNIT_DEFINITIONS[type].strength ?? 0) > 0;

function homeCity(state: WorkingState): void {
  const city = foundCity('ai-1', homePosition(state), state.map, state.idCounters);
  state.cities[city.id] = city;
  orderingCiv(state).cities.push(city.id);
}

function unclaimedIron(): WorkingState {
  const state = createSmallGameBoard({ seed: 'prepared-objective-demand' });
  const civ = orderingCiv(state);
  const anchor = homePosition(state);
  const tile = Object.values(owned(state, 'map').tiles)
    .filter(candidate => hexDistance(anchor, candidate.coord) === 1)
    .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!;
  tile.resource = 'iron';
  tile.owner = null;
  owned(civ, 'visibility').tiles[hexKey(tile.coord)] = 'visible';
  owned(civ, 'techState').completed.push('bronze-working');
  return state;
}

function unguardedCity(): WorkingState {
  const state = createSmallGameBoard({ seed: 'prepared-home-guard' });
  homeCity(state);
  removeUnits(state, isSoldier);
  return state;
}

/** #2221: a hunt camp no unit can reach, and nobody to send: one soldier answers the order, and no more may follow. */
function unreachableHunt(): WorkingState {
  // One island, ringed by water, for the camp no unit can walk to.
  const moat = mapHexesInRange(createSmallGameBoard().map, { q: 15, r: 15 }, 1).filter(coord => hexKey(coord) !== '15,15');
  const state = createSmallGameBoard({
    seed: 'prepared-camp-hunt',
    tiles: Object.fromEntries(moat.map(coord => [hexKey(coord), { terrain: 'ocean' as const }])),
  });
  state.settings = { ...state.settings, aiPressure: 'full' };
  const civ = orderingCiv(state);
  const anchor = civ.units.map(id => state.units[id]!).find(unit => unit.type === 'warrior')!.position;
  const camp = Object.values(state.map.tiles)
    .filter(tile => !['ocean', 'coast', 'lake'].includes(tile.terrain))
    .sort((left, right) => hexDistance(anchor, left.coord) - hexDistance(anchor, right.coord)
      || hexKey(left.coord).localeCompare(hexKey(right.coord)))
    .find(tile => findPath(anchor, tile.coord, state.map, 'land') === null)!.coord;
  state.barbarianCamps['hunt-camp'] = { id: 'hunt-camp', position: camp, strength: 3, spawnCooldown: 5 };
  owned(civ, 'visibility').tiles[hexKey(camp)] = 'visible';
  stageHunt(state, 'bandit-uprising', 'hunt-camp');
  removeUnits(state, isSoldier);
  return state;
}

function noWorker(): WorkingState {
  const state = createSmallGameBoard({ seed: 'demand-worker-none' });
  addSpacedCities(state, 'ai-1', 0);
  removeUnits(state, type => type === 'worker');
  return state;
}

/** `count` enemy units of `type` in sight, or, when `remembered`, seen once and now under fog. */
function hostileSighting(type: UnitType, count: number, remembered: boolean): WorkingState {
  let state = createSmallGameBoard({ seed: `order-sighting-${type}` });
  state.opponentChallenge = 'standard';
  const civ = orderingCiv(state);
  civ.knownCivilizations = ['player'];
  ownedDiplomacy(civ).atWarWith = ['player'];
  const tiles = Object.values(state.map.tiles).filter(tile => tile.terrain !== 'mountain').slice(0, count);
  for (const tile of tiles) {
    giveUnit(state, 'player', type, tile.coord);
    owned(civ, 'visibility').tiles[hexKey(tile.coord)] = 'visible';
  }
  if (!remembered) return state;
  state = workingStateOf(refreshMajorCivIntel(state, 'ai-1'));
  for (const tile of tiles) owned(orderingCiv(state), 'visibility').tiles[hexKey(tile.coord)] = 'fog';
  return state;
}

/** #2596: enemy bombers known to a civ whose airfield has room for a fighter. */
export function bombersKnown(count: number, remembered = false): WorkingState {
  const state = hostileSighting('bomber', count, remembered);
  homeCity(state);
  const home = state.cities[orderingCiv(state).cities[0]!]!;
  state.cities[home.id] = { ...home, buildings: [...home.buildings, 'airfield'] };
  owned(orderingCiv(state), 'techState').completed = ['aviation', 'air-superiority', 'jet-aviation'];
  return state;
}

/** #2309: an enemy trireme in sight of a port that can build one. */
function enemyShipOffPort(): WorkingState {
  const { state, civ, sea } = islandPort('order-enemy-ship');
  civ.knownCivilizations = ['player'];
  ownedDiplomacy(civ).atWarWith = ['player'];
  // Early hulls keep to the coast.
  for (const tile of Object.values(owned(state, 'map').tiles)) if (tile.terrain === 'ocean') tile.terrain = 'coast';
  giveUnit(state, 'player', 'trireme', sea);
  return state;
}

function dominationThreat(): WorkingState {
  const state = createSmallGameBoard({
    seed: 'prepared-domination-counterplay',
    civs: { player: { civType: 'rome' }, 'ai-1': {}, 'ai-2': {}, 'ai-3': {}, 'ai-4': {} },
  });
  homeCity(state);
  removeUnits(state, isSoldier);
  state.dominationIntel = {
    'ai-1': {
      defeatsByCivId: {},
      reportsByContenderId: {
        'ai-2': {
          contenderId: 'ai-2', observedTurn: state.turn, contenderRole: 'independent',
          directVassalIds: ['ai-3', 'ai-4'], defeatedCivIds: ['player'],
        },
      },
    },
  };
  return state;
}

/** A spy leaves the map for the roster when it is trained, so the roster is what fills this order. */
export function giveSpy(state: WorkingState, civId: string): void {
  const roster = state.espionage![civId]!;
  const id = `ordered-spy-${Object.keys(roster.spies).length}`;
  const created = createSpyFromUnit(roster, id, civId, 'spy_informant', id);
  created.spy.status = 'stationed';
  state.espionage![civId] = created.state;
}

/** A trained ship starts in its port. Only one from a city the order allows can sail to the pirates. */
export function giveEligibleShip(state: WorkingState, civId: string, order: AIForceDemand): void {
  const [cityId, types] = Object.entries(order.eligibleUnitTypesByCity!).find(([, eligible]) => eligible.length > 0)!;
  giveUnit(state, civId, types[0]!, state.cities[cityId]!.position);
}

/** A source with no board yet names the issue that will bring one. */
type BoardEntry = Omit<OrderBoard, 'source'> | { deferred: `#${number}` };

/** A `Record`, so a new source with neither a board nor an issue does not compile (#2299). */
const BOARD_BY_SOURCE: Readonly<Record<OrderBoardSource, BoardEntry>> = {
  'objective-readiness': { maxFills: 1, build: unclaimedIron, fill: giveRole },
  'home-guard': { maxFills: 2, build: unguardedCity, fill: give('warrior') },
  'crisis-response-readiness': { maxFills: 1, build: unreachableHunt, fill: give('warrior') },
  'worker-infrastructure': { maxFills: 1, build: noWorker, fill: give('worker') },
  'trade-procurement': { maxFills: 1, build: () => tradeNeedFixture('trade-demand-need'), fill: give('merchant_wagon') },
  'espionage-procurement': {
    maxFills: 2, build: () => spyProcurementGame().state,
    fill: state => giveSpy(state, 'ai-1'),
  },
  'naval-reconnaissance': {
    maxFills: 1, build: () => islandPort().state,
    fill: state => {
      const sea = mapHexesInRange(state.map, homePosition(state), 1)
        .find(coord => state.map.tiles[hexKey(coord)]?.terrain === 'ocean')!;
      giveUnit(state, 'ai-1', 'trireme', sea);
    },
  },
  'land-reconnaissance': { maxFills: 1, build: () => civWithFrontier().state, fill: give('scout') },
  'naval-crisis-readiness': {
    maxFills: 1, build: () => undefendedPiratePort().state,
    fill: (state, order) => giveEligibleShip(state, 'ai-1', order),
  },
  'observed-fleet': {
    maxFills: 1, build: enemyShipOffPort,
    fill: (state, order) => giveEligibleShip(state, 'ai-1', order),
  },
  'observed-armor': { maxFills: 2, build: () => hostileSighting('tank', 3, false), fill: giveRole },
  'remembered-armor': { maxFills: 1, build: () => hostileSighting('tank', 3, true), fill: giveRole },
  'observed-air': { maxFills: 1, build: () => hostileSighting('biplane', 1, false), fill: giveRole },
  'remembered-air': { maxFills: 1, build: () => hostileSighting('biplane', 1, true), fill: giveRole },
  'air-cover': { maxFills: 2, build: () => bombersKnown(2), fill: give('jet_fighter') },
  'defense-overflow:': {
    maxFills: 15, build: () => overflowGame().state,
    fill: state => {
      const civ = orderingCiv(state);
      giveUnit(state, 'ai-1', 'warrior', state.cities[civ.cities[civ.units.length % civ.cities.length]!]!.position);
    },
  },
  'domination-threat:': { maxFills: 2, build: dominationThreat, fill: give('warrior') },
  // No position makes it order anything: a site a settler can walk to either has a settler, or already raises
  // `objective-readiness`, which turns this source off; at the city soft cap it is off as well.
  'concurrent-expansion': { deferred: '#1956' },
};

export const ORDER_BOARDS: readonly OrderBoard[] = (Object.entries(BOARD_BY_SOURCE) as Array<[OrderBoardSource, BoardEntry]>)
  .flatMap(([source, entry]) => 'deferred' in entry ? [] : [{ source, ...entry }]);
