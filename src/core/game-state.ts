import type { Draft } from '@/core/types/immutability';
import { rolling31Signed } from '@/systems/deterministic-hash';
import type {
  GameState,
  Civilization,
  Unit,
  HotSeatConfig,
  GameSettings,
  SoloSetupConfig,
  MapScript,
  GameMap,
  HexCoord,
  StartPlacementMode,
  StartPreference,
  StartStyle,
  CustomCivDefinition,
} from './types';
import type { OpponentChallenge } from '@/core/types/ai';
import { getMaxCivilizationsForSetup } from '@/systems/geo-start-capacity';
import {
  generateMap,
  findStartPositions,
  StartPlacementError,
  guaranteeStartResources,
  normaliseFairStarts,
} from '@/systems/map-generator';
import { createRng } from '@/systems/deterministic-rng';
import { resolveStartStyleRules, type StartStyleRules } from '@/systems/start-style';
import { assignStartsByPreference } from '@/systems/start-preferences';
import { loadGeoMap } from '@/systems/geo-map-loader';
import { getLoadedGeoMapData, isGeographicMapScript, type GeographicMapScript } from '@/systems/geo-map-data';
import { getPolarRowBand } from '@/systems/geo-latitude';
import { assignHomelandRoom } from '@/systems/homeland-options';
import type { HomelandChoice, HomelandOption } from '@/core/types/homeland';
import { generateBalancedMap } from '@/systems/balanced-map-generator';
import { generateContinentMap } from '@/systems/continent-map-generator';
import { createUnit } from '@/systems/unit-lifecycle';
import { createTechState } from '@/systems/tech-system';
import { createVisibilityMap, updateVisibility } from '@/systems/fog-of-war';
import { syncCivilizationContactsFromVisibility } from '@/systems/discovery-system';
import { spawnBarbarianCamp } from '@/systems/barbarian-camp-placement';
import { emptyIdCounters } from '@/core/id-counters';
import { autonomyForCivilizations } from '@/core/autonomy-state';
import { createEmptyPirateState } from '@/core/pirate-state';
import { createNotificationLog } from '@/core/notification-log';
import { getPlayableCivDefinitions, resolveCivDefinition } from '@/systems/civ-registry';
import { createDiplomacyState } from '@/systems/diplomacy-state';
import { createMarketplaceState } from '@/systems/marketplace-system';
import { createCommercePermissionsState } from '@/systems/commerce-permissions';
import { placeWonders } from '@/systems/wonder-system';
import { placeVillages } from '@/systems/village-system';
import { placeBeastLairs } from '@/systems/beast-system';
import { placeMinorCivs } from '@/systems/minor-civ-system';
import { createMinorCivLeagueState } from '@/systems/minor-civ-league-system';
import { initializeEspionage } from '@/systems/espionage-system';
import { refreshLastSeenPresentationsForCiv } from '@/systems/last-seen-presentation';
import { initializeMaterialState } from '@/systems/resource-material-state';
import { createEmptyOpponentAIState } from '@/systems/empty-opponent-ai-state';
import { normalizeOpponentAIState } from './opponent-ai-state';
import { placeCivilizationStarts } from '@/systems/start-placement-system';
import { selectAIRoster } from '@/systems/ai-roster-selection';
import { placeLateResources } from '@/systems/late-resource-placement';
import { tagLandmassRegions } from '@/systems/landmass-tagger';
import { CURRENT_SAVE_SCHEMA_VERSION } from '@/storage/save-schema-version';

function hashSeed(s: string): number {
  return Math.abs(rolling31Signed(s)) || 1;
}

export const MAP_DIMENSIONS = {
  small: { width: 30, height: 30, maxPlayers: 3 },
  medium: { width: 50, height: 50, maxPlayers: 5 },
  large: { width: 80, height: 80, maxPlayers: 8 },
} as const;

/**
 * Bring a freshly-assembled state closer to the canonical shape the save/load
 * path produces, so a new game's first autosave (auto-save fires on game
 * creation) changes as little as possible (#1004).
 *
 * `normalizeOpponentAIState` runs on every load and fills in per-human AI
 * pressure ledgers that `createEmptyOpponentAIState` leaves empty; running it
 * here keeps `opponentAI` identical across that first save. Other, larger
 * load-path canonicalisations of minor-civ bookkeeping (territory,
 * notification-status maps) are deliberately NOT reproduced
 * here — untangling save-path normalization is #1023's scope; #1004's
 * save/reload contract runs both sides of the comparison through the real
 * load path so those one-time canonicalisations cancel out.
 */
function canonicalizeCreatedGameState(state: GameState): void {
  state.opponentAI = normalizeOpponentAIState(state).opponentAI;
  // #1506 MR09: current-schema reserve initialization (bounded native seed, no grants) and neutral
  // per-city occurrence bookkeeping. Both creation paths call this exactly once.
  initializeMaterialState(state);
}

export class GameCreationError extends Error {
  readonly code = 'start-placement-failed';

  constructor(
    readonly requested: number,
    readonly available: number,
  ) {
    super(
      `Could not find ${requested} starts at least 9 hexes apart (${available} fit). `
      + 'Reduce the roster or choose another map size.',
    );
    this.name = 'GameCreationError';
  }
}

/**
 * Placement mode for a new game. A real-world map that cannot hold this many separated, livable starts (measured
 * capacity, design 2026-11-25) uses True Start, the same rule the setup screens apply, so every entry point agrees.
 */
function resolveStartPlacementMode(
  mapScript: MapScript,
  requested: StartPlacementMode | undefined,
  mapSize: 'small' | 'medium' | 'large',
  civilizationCount: number,
): StartPlacementMode {
  const geographic = mapScript === 'earth' || mapScript === 'old-world' || mapScript === 'new-world';
  if (!geographic) return 'balanced';
  const mode = requested ?? 'balanced';
  if (mode === 'balanced' && getMaxCivilizationsForSetup(mapScript, mapSize, 'balanced') < civilizationCount) {
    return 'historical';
  }
  return mode;
}

/**
 * Builds a geographic map from the data the caller has already loaded (#1456). Throws
 * `GeoMapDataNotLoadedError` rather than substituting a different map when it has not been.
 */
function loadLoadedGeoMap(
  script: GeographicMapScript,
  size: 'small' | 'medium' | 'large',
  dims: { width: number; height: number },
  wrapsHorizontally: boolean,
): Draft<GameMap> {
  const data = getLoadedGeoMapData(script);
  const map = loadGeoMap(data.tiles[size], data.rivers[size], dims, wrapsHorizontally);
  map.tiles = tagLandmassRegions(map);
  return map;
}

/** What the start style changes at creation (design 2026-11-25, B3), resolved once per game. */
interface StartStyleInputs {
  rules: StartStyleRules;
  /** One entry per civilization, in roster order. */
  preferences: Array<StartPreference[] | undefined>;
}

function resolveStartStyleInputs(
  style: StartStyle | undefined,
  civTypeIds: string[],
  customCivilizations: readonly CustomCivDefinition[] | undefined,
): StartStyleInputs {
  return {
    rules: resolveStartStyleRules(style),
    preferences: civTypeIds.map(id => resolveCivDefinition({ settings: { customCivilizations } }, id)?.startPreferences),
  };
}

function placeStartsOrThrow(
  map: GameMap,
  civilizationTypeIds: string[],
  mapScript: MapScript,
  mapSize: 'small' | 'medium' | 'large',
  placementMode: StartPlacementMode,
  seed: string,
  style: StartStyleInputs,
): HexCoord[] {
  const result = placeCivilizationStarts({
    map,
    civilizationTypeIds,
    mapScript,
    mapSize,
    mode: placementMode,
    seed,
    style: style.rules,
    startPreferences: style.preferences,
  });
  if (!result.ok) {
    throw new GameCreationError(result.requested, result.available);
  }
  return result.positions;
}

interface HomelandReservation {
  /**
   * The start of every civilization, by roster index. The placed starts, except that a human with no room for a choice
   * may have traded starts with an AI civilization (`assignHomelandRoom`); always use these from here on.
   */
  starts: HexCoord[];
  /** Roster index -> the options a human chooses between (option 0 is the placed start). Empty when the picker is off. */
  options: Map<number, HomelandOption[]>;
  /** Every start-relative creation step sees these: the placed starts plus every human's alternates. */
  reservedStarts: HexCoord[];
}

/**
 * Homeland choice (design 2026-11-25, Phase C, C2): alternates are chosen at creation and reserved, so resource
 * guarantees, wonders, villages, lairs, camps and city-states are all placed with every option in view and any choice
 * leaves a legal, fair world. With the picker off the reserved list IS the placed starts, so nothing changes.
 */
function reserveHomelands(input: {
  enabled: boolean;
  map: GameMap;
  mapScript: MapScript;
  startPlacementMode: StartPlacementMode;
  starts: HexCoord[];
  humanIndices: number[];
  seed: string;
}): HomelandReservation {
  if (!input.enabled) return { starts: input.starts, options: new Map(), reservedStarts: input.starts };
  const { mapScript } = input;
  const geographic = isGeographicMapScript(mapScript);
  const { starts, options } = assignHomelandRoom({
    map: input.map,
    starts: input.starts,
    humanIndices: input.humanIndices,
    seed: input.seed,
    polarRows: isGeographicMapScript(mapScript) ? getPolarRowBand(mapScript, input.map.height) : undefined,
    // True Start homelands belong to their civilizations; every other start is any civilization's.
    canTradeStarts: !(geographic && input.startPlacementMode === 'historical'),
  });
  const alternates = [...options.values()].flatMap(list => list.slice(1).map(option => option.coord));
  return { starts, options, reservedStarts: [...starts, ...alternates] };
}

/** A choice exists only when there is more than the placed start to choose between. */
function homelandChoiceFor(options: HomelandOption[] | undefined): HomelandChoice | undefined {
  return options && options.length > 1 ? { options, selected: 0 } : undefined;
}

/** How many generated maps a campaign tries before giving up on placing every civilization. */
export const GENERATED_MAP_ATTEMPTS = 6;

/**
 * Generates a non-geographic map and its starts. A generated map occasionally cannot hold every civilization the
 * required distance apart (about 1 in 40 small single-continent maps with four civilizations). That used to escape
 * as an untyped error: the Start button did nothing, and because the setup screen keeps one seed, pressing it again
 * failed the same way (#1692). Now the next map in a deterministic sequence derived from the same seed is tried, so
 * a seed that worked before produces exactly the map it always did, and a seed that could not now can. Only if
 * every attempt fails does the player get the typed `GameCreationError` the setup screens already explain.
 */
function generateMapWithStarts(
  mapScript: MapScript,
  dims: { width: number; height: number },
  gameSeed: string,
  civTypeIds: string[],
  size: 'small' | 'medium' | 'large',
  style: StartStyleInputs,
): { map: Draft<GameMap>; startPositions: HexCoord[] } {
  const { band, pickNoise, preferEven, preferenceWeight } = style.rules;
  // The chosen sites stay as placed; preferences only decide which civilization gets which (design 2026-11-25, B3).
  const assigned = (map: Draft<GameMap>, starts: HexCoord[]) => ({
    map,
    startPositions: assignStartsByPreference({ map, sites: starts, preferences: style.preferences, weight: preferenceWeight })
      .flatMap(siteIndex => {
        const site = starts[siteIndex];
        return site ? [site] : [];
      }),
  });
  let lastFailure: StartPlacementError | undefined;
  for (let attempt = 0; attempt < GENERATED_MAP_ATTEMPTS; attempt += 1) {
    const mapSeed = attempt === 0 ? gameSeed : `${gameSeed}~map${attempt}`;
    try {
      if (mapScript === 'balanced') {
        const result = generateBalancedMap(dims.width, dims.height, mapSeed, civTypeIds.length, band, pickNoise, preferEven);
        return assigned(result.map, result.startPositions);
      }
      if (mapScript === 'single-continent') {
        const result = generateContinentMap(dims.width, dims.height, mapSeed);
        return assigned(
          result.map,
          findStartPositions(result.map, civTypeIds, 'single-continent', size, { seed: mapSeed, candidateHexes: result.continentHexes, band, pickNoise, preferEven }),
        );
      }
      const map = generateMap(dims.width, dims.height, mapSeed);
      // The balanced and single-continent generators tag landmass regions themselves; generateMap does not, so a
      // procedural map used to gain regionKeys only on its first load (normalizeLandmassKeys). Tag at creation so
      // a fresh game already matches its own save/reload (#1004).
      map.tiles = tagLandmassRegions(map);
      return assigned(map, findStartPositions(map, civTypeIds, 'procedural', size, { seed: mapSeed, band, pickNoise, preferEven }));
    } catch (error) {
      if (!(error instanceof StartPlacementError)) throw error;
      lastFailure = error;
    }
  }
  throw new GameCreationError(civTypeIds.length, lastFailure?.placed ?? 0);
}

function getInitialBarbarianCampCount(mapSize: 'small' | 'medium' | 'large'): number {
  return mapSize === 'large' ? 8 : mapSize === 'medium' ? 5 : 3;
}

export function createDefaultSettings(
  actualSize: 'small' | 'medium' | 'large',
  overrides: Partial<GameSettings> = {},
): GameSettings {
  return {
    mapSize: actualSize,
    soundEnabled: true,
    musicEnabled: true,
    musicVolume: 0.5,
    sfxVolume: 0.7,
    stingerVolume: 1.0,
    stingerEnabled: true,
    tutorialEnabled: true,
    beastsMode: 'wild',
    superweapons: 'on',
    advisorsEnabled: {
      builder: true,
      explorer: true,
      chancellor: true,
      warchief: true,
      treasurer: true,
      scholar: true,
      spymaster: true,
      artisan: true,
    },
    councilTalkLevel: 'normal',
    supplyWarningPreference: 'all',
    ...overrides,
  };
}

/**
 * Pure function of the seed string -- deliberately no Date.now(). `gameId` is
 * the base for every deterministic hash/RNG seed in the codebase
 * (deterministicCombatSeed and ~30 other call sites across combat, AI,
 * pirates, barbarians, and crisis systems all key off state.gameId), so it
 * must reproduce identically across separate createNewGame calls given the
 * same seed string -- that's the whole point of accepting an explicit seed.
 * Before this function stopped embedding Date.now(), two games created with
 * the identical seed at different wall-clock times diverged in every
 * "random" outcome, silently breaking the seed-reproducibility guarantee
 * CLAUDE.md's game-systems rule promises. See createPlaythroughId below for
 * the separate, intentionally wall-clock-salted identity save/autosave
 * bookkeeping needs.
 */
function createGameId(seed: string): string {
  return `game-${hashSeed(seed)}`;
}

/**
 * Unique per playthrough *instance*, even when two playthroughs share the
 * same seed string -- this is the field save-slot bookkeeping needs
 * (grouping saves into "epics", autosave key/pruning, cross-playthrough
 * notification-suppression cache keys), which is a genuinely different
 * requirement from gameId's determinism above and must not be conflated
 * with it again. Deliberately keeps the old createGameId's Date.now()-salted
 * shape for this identity purpose.
 */
function createPlaythroughId(seed: string): string {
  return `playthrough-${hashSeed(seed)}-${Date.now()}`;
}

function getDiplomacyStartBonus(settings: GameSettings, civType: string | undefined): number {
  const civDef = resolveCivDefinition({ settings }, civType ?? '');
  return civDef?.bonusEffect.type === 'diplomacy_start_bonus'
    ? (civDef.bonusEffect as { type: 'diplomacy_start_bonus'; bonus: number }).bonus
    : 0;
}

function normalizeSoloSetupConfig(
  arg1?: SoloSetupConfig | string,
  seed?: string,
  mapSize?: 'small' | 'medium' | 'large',
  gameTitle?: string,
): SoloSetupConfig {
  if (typeof arg1 === 'object' && arg1 !== null) {
    return {
      civType: arg1.civType,
      seed: arg1.seed,
      mapSize: arg1.mapSize,
      opponentCount: arg1.opponentCount,
      gameTitle: arg1.gameTitle,
      settingsOverrides: arg1.settingsOverrides,
      customCivilizations: arg1.customCivilizations,
      mapScript: arg1.mapScript,
      startPlacementMode: arg1.startPlacementMode,
      opponentChallenge: arg1.opponentChallenge,
    };
  }

  return {
    civType: arg1 ?? 'generic',
    seed,
    mapSize: mapSize ?? 'small',
    opponentCount: 1,
    gameTitle: gameTitle ?? 'Solo Campaign',
  };
}

// #1975: start placement returns one start per civilization (it throws StartPlacementError otherwise), so a missing
// entry is a placement bug; fail here rather than create a unit with no position.
function startPositionFor(startPositions: readonly HexCoord[], index: number): HexCoord {
  const position = startPositions[index];
  if (!position) throw new Error(`game creation: no start position for civilization ${index}`);
  return position;
}

function firstHotSeatPlayerId(config: HotSeatConfig): string {
  const first = config.players[0];
  if (!first) throw new Error('createHotSeatGame: the hot-seat config has no players');
  return first.slotId;
}

export function createNewGame(config: SoloSetupConfig): GameState;
export function createNewGame(civType?: string, seed?: string, mapSize?: 'small' | 'medium' | 'large', gameTitle?: string): GameState;
export function createNewGame(
  arg1?: SoloSetupConfig | string,
  seed?: string,
  mapSize?: 'small' | 'medium' | 'large',
  gameTitle?: string,
): GameState {
  const idCounters = emptyIdCounters();

  const config = normalizeSoloSetupConfig(arg1, seed, mapSize, gameTitle);
  const actualSize = config.mapSize ?? 'small';
  const dims = MAP_DIMENSIONS[actualSize];
  const boundedOpponentCount = Math.max(1, Math.min(config.opponentCount, dims.maxPlayers - 1));
  const gameSeed = config.seed ?? `game-${Date.now()}`;
  const resolvedGameTitle = config.gameTitle.trim() || 'Solo Campaign';
  const mapScript: MapScript = config.mapScript ?? 'procedural';
  const startPlacementMode = resolveStartPlacementMode(
    mapScript, config.startPlacementMode, actualSize, boundedOpponentCount + 1,
  );

  // Determine civ types before map generation so placement can use real civ IDs.
  const settings = createDefaultSettings(actualSize, {
    ...config.settingsOverrides,
    customCivilizations: config.customCivilizations,
  });
  const playerCivDef = resolveCivDefinition({ settings }, config.civType ?? '');
  const playableCivs = getPlayableCivDefinitions(settings);
  const aiSelection = selectAIRoster({
    definitions: playableCivs,
    humanCivilizationTypeIds: [config.civType ?? 'generic'],
    count: boundedOpponentCount,
    mapScript,
    mapSize: actualSize,
    placementMode: startPlacementMode,
    seed: gameSeed,
  });
  const aiCivDefs = aiSelection.civilizationTypeIds
    .map(id => playableCivs.find(definition => definition.id === id))
    .filter((definition): definition is NonNullable<typeof definition> => definition !== undefined);
  const allCivIds = ['player', ...aiCivDefs.map((_, index) => `ai-${index + 1}`)];
  const playerStartBonus = getDiplomacyStartBonus(settings, config.civType);

  const civTypeIds = [config.civType ?? 'generic', ...aiCivDefs.map(d => d.id)];
  const startStyle = resolveStartStyleInputs(settings.startStyle, civTypeIds, config.customCivilizations);

  // Generate map and start positions based on map script
  let map: Draft<GameMap>;
  let startPositions: HexCoord[];

  switch (mapScript) {
    case 'earth':
      map = loadLoadedGeoMap('earth', actualSize, dims, true);
      startPositions = placeStartsOrThrow(map, civTypeIds, 'earth', actualSize, startPlacementMode, gameSeed, startStyle);
      break;
    case 'old-world':
      map = loadLoadedGeoMap('old-world', actualSize, dims, false);
      startPositions = placeStartsOrThrow(map, civTypeIds, 'old-world', actualSize, startPlacementMode, gameSeed, startStyle);
      break;
    case 'new-world':
      map = loadLoadedGeoMap('new-world', actualSize, dims, false);
      startPositions = placeStartsOrThrow(map, civTypeIds, 'new-world', actualSize, startPlacementMode, gameSeed, startStyle);
      break;
    default: // 'balanced', 'single-continent', 'procedural' and old saves
      ({ map, startPositions } = generateMapWithStarts(mapScript, dims, gameSeed, civTypeIds, actualSize, startStyle));
      break;
  }

  // Reserve the human's homeland options (when the picker is on), then place everything start-relative around them.
  const homelands = reserveHomelands({
    enabled: settings.homelandPicker === 'on', map, mapScript, startPlacementMode, starts: startPositions, humanIndices: [0], seed: gameSeed,
  });
  startPositions = homelands.starts;
  const reservedStarts = homelands.reservedStarts;

  // Place wonders and villages
  guaranteeStartResources(map, reservedStarts, createRng(gameSeed + '-resource-guarantee'));
  if (startStyle.rules.topUpWeakStarts) {
    normaliseFairStarts(map, startPositions, reservedStarts, createRng(gameSeed + '-fair-start-top-up'));
  }
  placeWonders(map, reservedStarts, actualSize, gameSeed);
  placeLateResources(map.tiles, createRng(gameSeed + '-late-resources'), reservedStarts, civTypeIds.length);
  const tribalVillages = placeVillages(map, reservedStarts, actualSize, gameSeed);
  const beastsMode = settings.beastsMode ?? 'wild';
  const beastLairs = beastsMode === 'off'
    ? {}
    : placeBeastLairs(map, reservedStarts, actualSize, gameSeed);

  // Create player civilization
  const playerCiv: Civilization = {
    id: 'player',
    name: playerCivDef?.name ?? 'Player Civilization',
    color: playerCivDef?.color ?? '#4a90d9',
    isHuman: true,
    civType: config.civType ?? 'generic',
    cities: [],
    units: [],
    techState: createTechState(),
    gold: 0,
    visibility: createVisibilityMap(),
    knownCivilizations: [],
    score: 0,
    diplomacy: createDiplomacyState(allCivIds, 'player', playerStartBonus),
    // Solo has one human: the single challenge picker writes the same value to
    // both the civ (crisis/unrest knobs) and state.opponentChallenge (AI behavior).
    ...(config.opponentChallenge ? { challenge: config.opponentChallenge } : {}),
    ...(homelandChoiceFor(homelands.options.get(0)) ? { homelandChoice: homelandChoiceFor(homelands.options.get(0)) } : {}),
  };

  const civilizations: Record<string, Civilization> = {
    player: playerCiv,
  };

  const aiCivs: Array<{ civ: Civilization; def: (typeof aiCivDefs)[number] }> = [];
  for (const [index, aiCivDef] of aiCivDefs.entries()) {
    const civId = `ai-${index + 1}`;
    const aiCiv: Civilization = {
      id: civId,
      name: aiCivDef.name,
      color: aiCivDef.color,
      isHuman: false,
      civType: aiCivDef.id,
      cities: [],
      units: [],
      techState: createTechState(),
      gold: 0,
      visibility: createVisibilityMap(),
      knownCivilizations: [],
      score: 0,
      diplomacy: createDiplomacyState(allCivIds, civId, getDiplomacyStartBonus(settings, aiCivDef.id)),
    };
    civilizations[civId] = aiCiv;
    aiCivs.push({ civ: aiCiv, def: aiCivDef });
  }

  // Create starting units
  const units: Record<string, Unit> = {};

  const playerSettler = createUnit('settler', 'player', startPositionFor(startPositions, 0), idCounters, playerCivDef?.bonusEffect);
  const playerWarrior = createUnit('warrior', 'player', startPositionFor(startPositions, 0), idCounters, playerCivDef?.bonusEffect);
  units[playerSettler.id] = playerSettler;
  units[playerWarrior.id] = playerWarrior;
  playerCiv.units = [playerSettler.id, playerWarrior.id];

  for (const [index, { civ: aiCiv, def: aiCivDef }] of aiCivs.entries()) {
    const aiSettler = createUnit('settler', aiCiv.id, startPositionFor(startPositions, index + 1), idCounters, aiCivDef.bonusEffect);
    const aiWarrior = createUnit('warrior', aiCiv.id, startPositionFor(startPositions, index + 1), idCounters, aiCivDef.bonusEffect);
    units[aiSettler.id] = aiSettler;
    units[aiWarrior.id] = aiWarrior;
    aiCiv.units = [aiSettler.id, aiWarrior.id];
  }

  // Initial visibility
  playerCiv.visibility = updateVisibility(playerCiv.visibility, [playerSettler, playerWarrior], map).visibility;
  for (const { civ: aiCiv } of aiCivs) {
    const aiUnits = aiCiv.units.flatMap(unitId => {
      const unit = units[unitId];
      return unit ? [unit] : [];
    });
    aiCiv.visibility = updateVisibility(aiCiv.visibility, aiUnits, map).visibility;
  }

  // Spawn initial barbarian camps scaled by map size (shared with Hot Seat, #1830)
  const barbarianCamps: Record<string, any> = {};
  const cityPositions = reservedStarts;
  const campCount = getInitialBarbarianCampCount(actualSize);
  const barbSeedBase = hashSeed(gameSeed);
  for (let i = 0; i < campCount; i++) {
    const camp = spawnBarbarianCamp(map, cityPositions, Object.values(barbarianCamps), barbSeedBase + i, idCounters);
    if (camp) barbarianCamps[camp.id] = camp;
  }

  let state: GameState = {
    turn: 1,
    era: 1,
    saveSchemaVersion: CURRENT_SAVE_SCHEMA_VERSION,
    dominationIntel: {},
    gameId: createGameId(gameSeed),
    playthroughId: createPlaythroughId(gameSeed),
    gameTitle: resolvedGameTitle,
    opponentChallenge: config.opponentChallenge ?? 'standard',
    opponentAI: createEmptyOpponentAIState(),
    civilizations,
    autonomyByCiv: autonomyForCivilizations(civilizations),
    networkCivicPressureByCity: {},
    map,
    units,
    cities: {},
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
    currentPlayer: 'player',
    gameOver: false,
    winner: null,
    tribalVillages,
    beasts: { mode: beastsMode, lairs: beastLairs, sightingsByCiv: {} },
    discoveredWonders: {},
    wonderDiscoverers: {},
    legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [], militaryFacts: [] },
    legendaryWonderTacticalEffects: { trainingGrantsByCiv: {}, interceptionClaimTurnByCiv: {} },
    legendaryWonderIntel: {},
    pirates: createEmptyPirateState(),
    notificationLog: createNotificationLog(),
    embargoes: [],
    defensiveLeagues: [],
    pendingDiplomacyRequests: [],
    borderConfrontations: [],
    settings,
    mapScript,
    startPlacementMode,
    religions: {},
    cityFaith: {},
    // #1098: normalizeLoadedState's circular-manufacturing-choices compatibility
    // normalizer unconditionally materializes this as {} on every load (it must, to
    // repair a stale choice for a since-lost project). Leaving it absent here made a
    // fresh game's first autosave-then-reload a real state change -- see "Game
    // creation must produce load-canonical state" in save-compatibility.md.
    nationalProjectChoices: {},
    // Same class of bug, found immediately after fixing the above: normalizeGeneratedGenerals
    // also unconditionally materializes {} when this is undefined.
    generatedGenerals: {},
    // Same class of bug again: normalizeThreatPressureDefaults unconditionally
    // materializes all three of these as {} whenever any of them is undefined.
    pirateFleets: {},
    pirateFleetCooldownByCivLandmass: {},
    resurgentCampCooldownByCivLandmass: {},
  };

  // Place minor civilizations
  const mcResult = placeMinorCivs(state, actualSize);
  state.minorCivs = mcResult.minorCivs;
  Object.assign(state.cities, mcResult.cities);
  Object.assign(state.units, mcResult.units);
  state.minorCivLeagues = createMinorCivLeagueState(state);

  for (const civId of Object.keys(state.civilizations)) {
    const refreshed = refreshLastSeenPresentationsForCiv(state, civId).civilizations[civId];
    if (refreshed) state = { ...state, civilizations: { ...state.civilizations, [civId]: refreshed } };
    syncCivilizationContactsFromVisibility(state, civId);
  }

  // Initialize espionage state for all civs
  state.espionage = initializeEspionage(state);

  canonicalizeCreatedGameState(state);

  return state;
}

export function createHotSeatGame(
  config: HotSeatConfig,
  seed?: string,
  gameTitle?: string,
  opponentChallenge: OpponentChallenge = 'standard',
): GameState {
  const idCounters = emptyIdCounters();

  const gameSeed = seed ?? `hotseat-${Date.now()}`;
  const resolvedGameTitle = gameTitle?.trim() || 'Hot Seat Campaign';
  const dims = MAP_DIMENSIONS[config.mapSize];
  const mapScript: MapScript = config.mapScript ?? 'procedural';
  const startPlacementMode = resolveStartPlacementMode(
    mapScript, config.startPlacementMode, config.mapSize, config.players.length,
  );
  const civTypeIds = config.players.map(p => p.civType);
  const startStyle = resolveStartStyleInputs(config.settingsOverrides?.startStyle, civTypeIds, config.customCivilizations);

  let map: Draft<GameMap>;
  let startPositions: HexCoord[];

  switch (mapScript) {
    case 'earth':
      map = loadLoadedGeoMap('earth', config.mapSize, dims, true);
      startPositions = placeStartsOrThrow(map, civTypeIds, 'earth', config.mapSize, startPlacementMode, gameSeed, startStyle);
      break;
    case 'old-world':
      map = loadLoadedGeoMap('old-world', config.mapSize, dims, false);
      startPositions = placeStartsOrThrow(map, civTypeIds, 'old-world', config.mapSize, startPlacementMode, gameSeed, startStyle);
      break;
    case 'new-world':
      map = loadLoadedGeoMap('new-world', config.mapSize, dims, false);
      startPositions = placeStartsOrThrow(map, civTypeIds, 'new-world', config.mapSize, startPlacementMode, gameSeed, startStyle);
      break;
    default: // 'balanced', 'single-continent', 'procedural' and old saves
      ({ map, startPositions } = generateMapWithStarts(mapScript, dims, gameSeed, civTypeIds, config.mapSize, startStyle));
      break;
  }

  // Place wonders and villages
  // Reserve each human's homeland options (when the picker is on) before placing anything start-relative.
  const homelands = reserveHomelands({
    enabled: config.settingsOverrides?.homelandPicker === 'on',
    map,
    mapScript,
    startPlacementMode,
    starts: startPositions,
    humanIndices: config.players.flatMap((player, index) => (player.isHuman ? [index] : [])),
    seed: gameSeed,
  });
  startPositions = homelands.starts;
  const reservedStarts = homelands.reservedStarts;
  guaranteeStartResources(map, reservedStarts, createRng(gameSeed + '-resource-guarantee'));
  if (startStyle.rules.topUpWeakStarts) {
    normaliseFairStarts(map, startPositions, reservedStarts, createRng(gameSeed + '-fair-start-top-up'));
  }
  placeWonders(map, reservedStarts, config.mapSize, gameSeed);
  placeLateResources(map.tiles, createRng(gameSeed + '-late-resources'), reservedStarts, civTypeIds.length);
  const tribalVillages = placeVillages(map, reservedStarts, config.mapSize, gameSeed);
  const settings = createDefaultSettings(config.mapSize, {
    tutorialEnabled: false,
    ...config.settingsOverrides,
    customCivilizations: config.customCivilizations,
  });
  const beastsModeHotSeat = settings.beastsMode ?? 'wild';
  const beastLairsHotSeat = beastsModeHotSeat === 'off'
    ? {}
    : placeBeastLairs(map, reservedStarts, config.mapSize, gameSeed);

  const allSlotIds = config.players.map(p => p.slotId);

  const civilizations: Record<string, Civilization> = {};
  const units: Record<string, Unit> = {};

  for (const [i, player] of config.players.entries()) {
    const civDef = resolveCivDefinition({ settings }, player.civType);
    const startBonus = civDef?.bonusEffect.type === 'diplomacy_start_bonus'
      ? (civDef.bonusEffect as { type: 'diplomacy_start_bonus'; bonus: number }).bonus
      : 0;

    const civ: Civilization = {
      id: player.slotId,
      name: player.isHuman ? player.name : (civDef?.name ?? player.name),
      color: civDef?.color ?? '#888888',
      isHuman: player.isHuman,
      civType: player.civType,
      cities: [],
      units: [],
      techState: createTechState(),
      gold: 0,
      visibility: createVisibilityMap(),
      knownCivilizations: [],
      score: 0,
      diplomacy: createDiplomacyState(allSlotIds, player.slotId, startBonus),
      ...(player.isHuman && player.challenge ? { challenge: player.challenge } : {}),
      ...(homelandChoiceFor(homelands.options.get(i)) ? { homelandChoice: homelandChoiceFor(homelands.options.get(i)) } : {}),
    };

    const settler = createUnit('settler', player.slotId, startPositionFor(startPositions, i), idCounters, civDef?.bonusEffect);
    const warrior = createUnit('warrior', player.slotId, startPositionFor(startPositions, i), idCounters, civDef?.bonusEffect);
    units[settler.id] = settler;
    units[warrior.id] = warrior;
    civ.units = [settler.id, warrior.id];
    civ.visibility = updateVisibility(civ.visibility, [settler, warrior], map).visibility;
    civilizations[player.slotId] = civ;
  }

  const barbarianCamps: Record<string, any> = {};
  const campCount = getInitialBarbarianCampCount(config.mapSize);
  const hotSeatBarbSeed = hashSeed(gameSeed);
  for (let i = 0; i < campCount; i++) {
    const camp = spawnBarbarianCamp(map, reservedStarts, Object.values(barbarianCamps), hotSeatBarbSeed + i, idCounters);
    if (camp) barbarianCamps[camp.id] = camp;
  }

  let state: GameState = {
    turn: 1,
    era: 1,
    saveSchemaVersion: CURRENT_SAVE_SCHEMA_VERSION,
    dominationIntel: {},
    gameId: createGameId(gameSeed),
    playthroughId: createPlaythroughId(gameSeed),
    gameTitle: resolvedGameTitle,
    opponentChallenge,
    opponentAI: createEmptyOpponentAIState(),
    civilizations,
    autonomyByCiv: autonomyForCivilizations(civilizations),
    networkCivicPressureByCity: {},
    map,
    units,
    cities: {},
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
    tutorial: { active: false, currentStep: 'welcome', completedSteps: [] },
    currentPlayer: firstHotSeatPlayerId(config),
    gameOver: false,
    winner: null,
    hotSeat: config,
    pendingEvents: {},
    tribalVillages,
    beasts: { mode: beastsModeHotSeat, lairs: beastLairsHotSeat, sightingsByCiv: {} },
    discoveredWonders: {},
    wonderDiscoverers: {},
    legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [], militaryFacts: [] },
    legendaryWonderTacticalEffects: { trainingGrantsByCiv: {}, interceptionClaimTurnByCiv: {} },
    legendaryWonderIntel: {},
    pirates: createEmptyPirateState(),
    notificationLog: createNotificationLog(),
    embargoes: [],
    defensiveLeagues: [],
    pendingDiplomacyRequests: [],
    borderConfrontations: [],
    settings,
    mapScript,
    startPlacementMode,
    religions: {},
    cityFaith: {},
    // #1098: normalizeLoadedState's circular-manufacturing-choices compatibility
    // normalizer unconditionally materializes this as {} on every load (it must, to
    // repair a stale choice for a since-lost project). Leaving it absent here made a
    // fresh game's first autosave-then-reload a real state change -- see "Game
    // creation must produce load-canonical state" in save-compatibility.md.
    nationalProjectChoices: {},
    // Same class of bug, found immediately after fixing the above: normalizeGeneratedGenerals
    // also unconditionally materializes {} when this is undefined.
    generatedGenerals: {},
    // Same class of bug again: normalizeThreatPressureDefaults unconditionally
    // materializes all three of these as {} whenever any of them is undefined.
    pirateFleets: {},
    pirateFleetCooldownByCivLandmass: {},
    resurgentCampCooldownByCivLandmass: {},
  };

  // Place minor civilizations
  const mcResult = placeMinorCivs(state, config.mapSize);
  state.minorCivs = mcResult.minorCivs;
  Object.assign(state.cities, mcResult.cities);
  Object.assign(state.units, mcResult.units);
  state.minorCivLeagues = createMinorCivLeagueState(state);

  for (const civId of Object.keys(state.civilizations)) {
    const refreshed = refreshLastSeenPresentationsForCiv(state, civId).civilizations[civId];
    if (refreshed) state = { ...state, civilizations: { ...state.civilizations, [civId]: refreshed } };
    syncCivilizationContactsFromVisibility(state, civId);
  }

  // Initialize espionage state for all civs
  state.espionage = initializeEspionage(state);

  canonicalizeCreatedGameState(state);

  return state;
}
