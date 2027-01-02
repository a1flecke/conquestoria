/**
 * The canonical board for AI and NPC unit tests (#2300): a `GameState` with no map generation. It has every slot a new
 * game has, a small uniform map and only what the test asks for, and it is checked against the game-state invariants so
 * a synthetic board cannot drift from a reachable one. Use `createNewGame` only to test game creation itself, or when
 * the point of a test is a generated world.
 */
import { autonomyForCivilizations } from '@/core/autonomy-state';
import { createDefaultSettings } from '@/engine/setup/game-state';
import { createNotificationLog } from '@/core/notification-log';
import { normalizeOpponentAIState } from '@/engine/ai/opponent-ai-state';
import { createEmptyPirateState } from '@/core/pirate-state';
import type {
  BarbarianCamp, Civilization, GameState, HexCoord, HexTile, MinorCivState, TerrainType, Unit, UnitType,
} from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import type { WorkingState } from '@/core/working-state';
import { rolling31Signed } from '@/kernel/deterministic-hash';
import { createInitialSimulationRngState } from '@/kernel/simulation-rng';
import { emptyIdCounters } from '@/kernel/id-counters';
import type { Draft } from '@/kernel/immutability';
import { CURRENT_SAVE_SCHEMA_VERSION } from '@/engine/persistence/save-schema-version';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { resolveCivDefinition } from '@/domain/civs/civ-registry.queries';
import { createCommercePermissionsState } from '@/domain/diplomacy/commerce-permissions.commands';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { withCivilizationContactsFromVisibility } from '@/domain/visibility/contact.commands';
import { createEmptyOpponentAIState } from '@/domain/civs/empty-opponent-ai-state.catalog';
import { initializeEspionage } from '@/systems/espionage-state';
import { createVisibilityMap, updateVisibility } from '@/domain/visibility/sight.commands';
import { tagLandmassRegions } from '@/domain/world/landmasses.commands';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { createMarketplaceState } from '@/domain/economy/marketplace.queries';
import { createDefaultMinorCivEconomyState } from '@/domain/minor-civs/minor-civ-economy.queries';
import { MINOR_CIV_DEFINITIONS } from '@/domain/civs';
import { createMinorCivLeagueState } from '@/domain/minor-civs/minor-civ-league.queries';
import { initializeMaterialState } from '@/domain/resources/civ-reserves.commands';
import { createTechState } from '@/domain/research/research.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { assertGameStateInvariants } from './game-state-invariants';

export interface MicroCiv {
  /** Defaults to `generic` for the human `player` and `rome` for every other civilization. */
  civType?: string;
  /** Where the starting settler and warrior stand. Ignored when `units` is given. */
  start?: HexCoord;
  /** Exactly these units instead of the starting settler and warrior; `[]` for none. */
  units?: ReadonlyArray<readonly [UnitType, HexCoord]>;
  cities?: readonly HexCoord[];
  techs?: readonly string[];
  /** War is recorded on both sides. */
  atWarWith?: readonly string[];
  gold?: number;
}

export interface MicroBoardOptions {
  seed?: string;
  width?: number;
  height?: number;
  wraps?: boolean;
  /** The terrain of every tile that `tiles` does not change. */
  terrain?: TerrainType;
  /** Changes to single tiles, keyed `q,r`: terrain, resource, river, road, owner and so on. */
  tiles?: Readonly<Record<string, Partial<Omit<HexTile, 'coord' | 'regionKey'>>>>;
  rivers?: ReadonlyArray<{ from: HexCoord; to: HexCoord }>;
  /** The civilizations in turn order, over the default `player` and `ai-1`. */
  civs?: Readonly<Record<string, MicroCiv>>;
  /** Units of owners outside `civs`: barbarians, pirates, beasts, rebels and crisis forces. */
  units?: ReadonlyArray<{ type: UnitType; owner: string; at: HexCoord; id?: string }>;
  camps?: ReadonlyArray<{ id?: string; at: HexCoord; strength?: number; spawnCooldown?: number }>;
  /** A city-state `mc-<definitionId>` with its city and one warrior garrison, as a new game places it. */
  minorCivs?: ReadonlyArray<{ definitionId: string; at: HexCoord }>;
  pirates?: GameState['pirates'];
  lairs?: NonNullable<GameState['beasts']>['lairs'];
  activeCrises?: GameState['activeCrises'];
  challenge?: OpponentChallenge;
  turn?: number;
  era?: number;
  /** On by default. Turn it off only for a test about a state the game must never hold. */
  verifyInvariants?: boolean;
}

/** Small on purpose: the invariant walk grows with the tile count. A test with farther positions sets its own size. */
const DEFAULT_SIZE = 10;
const PLAYER_COLOR = '#4a90d9';

/** The default starts, in quarters of the board: the first two begin out of sight of each other. */
const START_QUARTERS = [[1, 1], [3, 3], [3, 1], [1, 3], [2, 2], [2, 0], [0, 2], [0, 0]] as const;

function defaultStart(index: number, width: number, height: number): HexCoord {
  const quarter = START_QUARTERS[index];
  if (!quarter) throw new Error(`micro board: give civilization ${index + 1} a start of its own`);
  return { q: Math.floor((width * quarter[0]) / 4), r: Math.floor((height * quarter[1]) / 4) };
}

/** Landmass tagging costs more than the rest of a board, so each uniform map is tagged once and then copied. */
const uniformMaps = new Map<string, Record<string, HexTile>>();

function uniformTiles(width: number, height: number, wraps: boolean, terrain: TerrainType): Record<string, HexTile> {
  const shape = `${width}x${height} ${wraps} ${terrain}`;
  let tagged = uniformMaps.get(shape);
  if (!tagged) {
    const tiles: Record<string, HexTile> = {};
    for (let q = 0; q < width; q++) {
      for (let r = 0; r < height; r++) {
        tiles[`${q},${r}`] = {
          coord: { q, r }, terrain, elevation: 'lowland', resource: null,
          improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
        };
      }
    }
    tagged = tagLandmassRegions({ width, height, tiles, wrapsHorizontally: wraps, rivers: [] });
    uniformMaps.set(shape, tagged);
  }
  return tagged;
}

function createMap(options: MicroBoardOptions): WorkingState['map'] {
  const width = options.width ?? DEFAULT_SIZE;
  const height = options.height ?? DEFAULT_SIZE;
  const wraps = options.wraps ?? false;
  const tiles: Record<string, Draft<HexTile>> = {};
  for (const [key, tile] of Object.entries(uniformTiles(width, height, wraps, options.terrain ?? 'grassland'))) {
    tiles[key] = { ...(tile as Draft<HexTile>), coord: { ...tile.coord } };
  }
  const changes = Object.entries(options.tiles ?? {});
  for (const [key, change] of changes) {
    const tile = tiles[key];
    if (!tile) throw new Error(`micro board: tile ${key} is off the ${width}x${height} board`);
    Object.assign(tile, change);
  }
  const map = {
    width, height, tiles,
    wrapsHorizontally: wraps,
    rivers: (options.rivers ?? []).map(river => ({ from: { ...river.from }, to: { ...river.to } })),
  };
  // Only a change of terrain can move a landmass boundary.
  if (changes.some(([, change]) => change.terrain !== undefined)) {
    for (const tile of Object.values(tiles)) delete tile.regionKey;
    map.tiles = tagLandmassRegions(map);
  }
  return map;
}

export function createMicroBoard(options: MicroBoardOptions = {}): WorkingState {
  const seed = options.seed ?? 'micro-board';
  const idCounters = emptyIdCounters();
  const map = createMap(options);
  const requested: Readonly<Record<string, MicroCiv>> = { player: {}, 'ai-1': {}, ...options.civs };
  const civIds = Object.keys(requested);
  const settings = createDefaultSettings('small', { customCivilizations: undefined });
  const units: Record<string, Unit> = {};
  const cities: WorkingState['cities'] = {};
  const civilizations: Record<string, Draft<Civilization>> = {};

  const place = (type: UnitType, owner: string, at: HexCoord, id?: string): Unit => {
    const created = createUnit(type, owner, { ...at }, idCounters, resolveCivDefinition({ settings }, civilizations[owner]?.civType ?? '')?.bonusEffect);
    const unit = id === undefined ? created : { ...created, id };
    if (units[unit.id]) throw new Error(`micro board: two units are called ${unit.id}`);
    units[unit.id] = unit;
    return unit;
  };

  civIds.forEach((civId, index) => {
    const spec = requested[civId]!;
    const human = civId === 'player';
    const civType = spec.civType ?? (human ? 'generic' : 'rome');
    const definition = resolveCivDefinition({ settings }, civType);
    const civ: Draft<Civilization> = {
      id: civId,
      name: definition?.name ?? (human ? 'Player Civilization' : civId),
      color: definition?.color ?? PLAYER_COLOR,
      isHuman: human,
      civType,
      cities: [],
      units: [],
      techState: createTechState(),
      gold: spec.gold ?? 0,
      visibility: createVisibilityMap(),
      knownCivilizations: [],
      score: 0,
      diplomacy: createDiplomacyState(civIds, civId, 0),
    };
    civ.techState.completed = [...(spec.techs ?? [])];
    civilizations[civId] = civ;

    const start = spec.start ?? defaultStart(index, map.width, map.height);
    const roster = spec.units ?? [['settler', start], ['warrior', start]] as const;
    civ.units = roster.map(([type, at]) => place(type, civId, at).id);
    for (const at of spec.cities ?? []) {
      const city = foundCity(civId, { ...at }, map, idCounters);
      cities[city.id] = city;
      civ.cities.push(city.id);
    }
  });

  for (const [civId, spec] of Object.entries(requested)) {
    for (const enemyId of spec.atWarWith ?? []) {
      for (const [from, to] of [[civId, enemyId], [enemyId, civId]] as const) {
        const civ = civilizations[from];
        if (!civ) continue;
        if (!civ.diplomacy.atWarWith.includes(to)) civ.diplomacy.atWarWith.push(to);
        if (civilizations[to] && !civ.knownCivilizations!.includes(to)) civ.knownCivilizations!.push(to);
      }
    }
  }

  const barbarianCamps: Record<string, BarbarianCamp> = {};
  for (const camp of options.camps ?? []) {
    const id = camp.id ?? `camp-${idCounters.nextCampId++}`;
    barbarianCamps[id] = {
      id, position: { ...camp.at }, strength: camp.strength ?? 5, spawnCooldown: camp.spawnCooldown ?? 5,
    };
  }

  const state: WorkingState = {
    turn: options.turn ?? 1,
    era: options.era ?? 1,
    saveSchemaVersion: CURRENT_SAVE_SCHEMA_VERSION,
    commandSequence: 0,
    rngState: createInitialSimulationRngState(),
    dominationIntel: {},
    // The id a real game derives from this seed, so seeded draws match one made from it.
    gameId: `game-${Math.abs(rolling31Signed(seed)) || 1}`,
    playthroughId: `playthrough-micro-${seed}`,
    gameTitle: 'Micro board',
    opponentChallenge: options.challenge ?? 'standard',
    opponentAI: createEmptyOpponentAIState(),
    civilizations,
    autonomyByCiv: autonomyForCivilizations(civilizations),
    networkCivicPressureByCity: {},
    map,
    units,
    cities,
    barbarianCamps,
    barbarianCampPressure: {},
    crisisForces: {},
    stampedes: {},
    rogueElephantHosts: {},
    minorCivs: {},
    minorCivCoalitions: {},
    minorCivRegionalCooldowns: {},
    idCounters,
    marketplace: createMarketplaceState(),
    commercePermissions: createCommercePermissionsState(),
    tutorial: { active: true, currentStep: 'welcome', completedSteps: [] },
    currentPlayer: civIds[0]!,
    gameOver: false,
    winner: null,
    tribalVillages: {},
    beasts: { mode: 'wild', lairs: { ...options.lairs }, sightingsByCiv: {} },
    discoveredWonders: {},
    wonderDiscoverers: {},
    legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [], militaryFacts: [] },
    legendaryWonderTacticalEffects: { trainingGrantsByCiv: {}, interceptionClaimTurnByCiv: {} },
    legendaryWonderIntel: {},
    pirates: options.pirates ?? createEmptyPirateState(),
    notificationLog: createNotificationLog(),
    embargoes: [],
    defensiveLeagues: [],
    pendingDiplomacyRequests: [],
    borderConfrontations: [],
    settings,
    mapScript: 'procedural',
    startPlacementMode: 'balanced',
    religions: {},
    cityFaith: {},
    nationalProjectChoices: {},
    generatedGenerals: {},
    pirateFleets: {},
    pirateFleetCooldownByCivLandmass: {},
    resurgentCampCooldownByCivLandmass: {},
    ...(options.activeCrises ? { activeCrises: options.activeCrises } : {}),
  };

  const majorCivIds = [...civIds];
  for (const { definitionId, at } of options.minorCivs ?? []) {
    const id = `mc-${definitionId}`;
    const city = foundCity(id, { ...at }, map, idCounters);
    // As `placeMinorCivs` leaves it: three citizens, the building of its archetype and one warrior.
    const definition = MINOR_CIV_DEFINITIONS.find(candidate => candidate.id === definitionId);
    if (!definition) throw new Error(`micro board: no city-state called ${definitionId}`);
    city.population = 3;
    const building = { militaristic: 'barracks', mercantile: 'marketplace', cultural: 'library' }[definition.archetype];
    if (!city.buildings.includes(building)) city.buildings.push(building);
    cities[city.id] = city;
    const garrison = place('warrior', id, at);
    const record: MinorCivState = {
      id, definitionId, cityId: city.id, units: [garrison.id],
      diplomacy: createDiplomacyState(majorCivIds, id, 0),
      activeQuests: {}, chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      regionalGrievanceByCiv: {}, isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
      foundedTurn: state.turn, economy: createDefaultMinorCivEconomyState(state),
    };
    state.minorCivs[id] = record;
  }

  // Outsiders come last, so a civilization's ids do not move when a test adds a raider.
  for (const outsider of options.units ?? []) {
    const unit = place(outsider.type, outsider.owner, outsider.at, outsider.id);
    const roster = civilizations[outsider.owner];
    if (roster) roster.units.push(unit.id);
    const minor = state.minorCivs[outsider.owner];
    if (minor) state.minorCivs[outsider.owner] = { ...minor, units: [...minor.units, unit.id] };
  }
  state.minorCivLeagues = createMinorCivLeagueState(state);

  for (const civId of civIds) {
    const civ = civilizations[civId]!;
    civ.visibility = updateVisibility(
      civ.visibility,
      civ.units.map(id => units[id]!),
      map,
      civ.cities.map(id => cities[id]!.position),
    ).visibility as Draft<Civilization>['visibility'];
  }
  for (const civId of civIds) {
    const refreshed = refreshLastSeenPresentationsForCiv(state, civId).civilizations[civId];
    if (refreshed) state.civilizations[civId] = refreshed;
    state.civilizations = { ...withCivilizationContactsFromVisibility(state, civId).state.civilizations };
  }
  state.espionage = initializeEspionage(state);
  state.opponentAI = normalizeOpponentAIState(state).opponentAI;
  initializeMaterialState(state);

  if (options.verifyInvariants !== false) assertGameStateInvariants(state, `micro board ${seed}`);
  return state;
}

/**
 * A board the size of a small game, with a city-state of each archetype clear of both starts, for a test whose
 * positions need the room or that needs such a neighbour. Costs a few milliseconds rather than a fraction of one.
 */
export function createSmallGameBoard(options: MicroBoardOptions = {}): WorkingState {
  return createMicroBoard({
    width: 30,
    height: 30,
    minorCivs: [
      { definitionId: 'sparta', at: { q: 24, r: 8 } },
      { definitionId: 'carthage', at: { q: 8, r: 24 } },
      { definitionId: 'alexandria', at: { q: 24, r: 24 } },
    ],
    ...options,
  });
}
