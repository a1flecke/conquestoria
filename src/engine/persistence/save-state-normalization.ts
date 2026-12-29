import type { IdCounters } from '@/kernel/ids';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import {
  QUEST_TYPES,
  type City,
  type CityFocus,
  type CityMaturity,
  type Civilization,
  type GameState,
  type QuestTarget,
  type SaveSlotMeta,
  type TechState,
} from '@/core/types';
import { createEmptyOpponentAIState, isMinorCivAtWar, isOpponentChallenge, resolveCivDefinition } from '@/domain/civs';

export type { GameState, SaveSlotMeta };
import { drawNextCityName } from '@/systems/city-name-system';
import { isCityCoastal } from '@/systems/city-system';
import { BUILDINGS, TRAINABLE_UNITS } from '@/domain/production';
import { INITIAL_CITY_FOCUS, INITIAL_CITY_MATURITY } from '@/systems/city-maturity-system';
import { canonicalizeCityCoord, normalizeCityWorkClaims, recalculateTerritory } from '@/systems/city-territory-system';
import { MINOR_CIV_DEFINITIONS } from '@/systems/minor-civ-definitions';
import { getQuestChain, getQuestChainForArchetype } from '@/systems/quest-chain-definitions';
import { normalizeMinorCivCoalitionState } from '@/systems/minor-civ-coalition-system';
import { normalizeMinorCivEconomyState } from '@/systems/minor-civ-economy-system';
import { normalizeMinorCivLeagueState } from '@/engine/persistence/minor-civ-league-normalization';
import { ID_COUNTER_SPECS, scanIdCounters, type IdCounterKey } from '@/kernel/id-counters';
import { CURRENT_SAVE_SCHEMA_VERSION, migrateSaveToCurrent } from '@/engine/persistence/save-migrations';
import { stableLegacyGameId } from '@/engine/persistence/migrations/steps/tech-identity';
import type { CanonicalGameState } from '@/engine/persistence/validate-canonical-state';
import { reconstructLastSeenFromMap, withCivilizationContactsFromVisibility } from '@/domain/visibility';
import { clearStaleSoloPendingEvents } from '@/engine/turn/hotseat-events';
import type { CombatNotificationFact, NotificationEntry, NotificationLog } from '@/core/notification-log';
import { tagLandmassRegions } from '@/domain/world';
import { normalizeOpponentAIState } from '@/engine/ai/opponent-ai-state';
import type { OpponentChallenge } from '@/core/types/ai';
import { draftOf, type Draft } from '@/kernel/immutability';
import { getCrisisFlavor } from '@/systems/crisis-flavor-definitions';
import { createTechState } from '@/domain/research';
import { normalizeNationalProjects } from '@/systems/national-project-lapse';
import { ensureFuelStartupAllowance } from '@/domain/resources';
import {
  migrateLegacyPirateFleets,
  normalizePirateState,
} from './pirate-state-normalization';
import { isFiniteCoord, isRecord } from '@/kernel/guards';

export type NormalizedGameState = CanonicalGameState;

function ensureGameIdentity(state: GameState): GameState {
  const gameId = typeof state.gameId === 'string' && state.gameId.length > 0
    ? state.gameId
    : stableLegacyGameId(state);
  const playthroughId = typeof state.playthroughId === 'string' && state.playthroughId.length > 0
    ? state.playthroughId
    : gameId;
  const civType = state.hotSeat ? 'Hot Seat' : (state.civilizations[state.currentPlayer]?.civType ?? 'Unknown');
  const gameTitle = typeof state.gameTitle === 'string' && state.gameTitle.length > 0
    ? state.gameTitle
    : `Recovered ${civType} Campaign`;
  if (gameId === state.gameId && playthroughId === state.playthroughId && gameTitle === state.gameTitle) {
    return state;
  }
  return { ...state, gameId, playthroughId, gameTitle };
}

function migrateLegacyPlanningState(state: GameState): GameState {
  const savedGame: Partial<GameState> = state;
  const cities = Object.fromEntries(Object.entries(savedGame.cities ?? {}).map(([cityId, city]) => {
    const saved: Partial<City> = city;
    return [cityId, { ...city, productionQueue: (saved.productionQueue ?? []).slice(0, 4) }];
  }));

  const civilizations = Object.fromEntries(Object.entries(savedGame.civilizations ?? {}).map(([civId, civ]) => {
    const { techState = createTechState() }: Partial<Civilization> = civ;
    const saved: Partial<TechState> = techState;
    return [civId, { ...civ, techState: { ...techState, researchQueue: saved.researchQueue ?? [] } }];
  }));

  return { ...state, cities, civilizations };
}

function migrateStripCityGrid(state: GameState): GameState {
  const cities = Object.fromEntries(
    Object.entries(state.cities ?? {}).map(([id, city]) => {
      const { grid: _grid, gridSize: _gridSize, ...rest } = city as any;
      return [id, rest];
    }),
  );
  return { ...state, cities };
}

function normalizeLegacyCitySimState(state: GameState): GameState {
  const cities: Record<string, City> = {};
  for (const [cityId, city] of Object.entries(state.cities ?? {})) {
    const canonicalizeLoadedCoord = (coord: { q: number; r: number }) => (
      state.map ? canonicalizeCityCoord(coord, state.map) : { ...coord }
    );
    cities[cityId] = {
      ...city,
      ownedTiles: (city.ownedTiles ?? []).map(canonicalizeLoadedCoord),
      workedTiles: (city.workedTiles ?? []).map(canonicalizeLoadedCoord),
      focus: (city.focus ?? INITIAL_CITY_FOCUS) as CityFocus,
      maturity: (city.maturity ?? INITIAL_CITY_MATURITY) as CityMaturity,
    };
  }
  return { ...state, cities };
}

function allowedQuestTypesForStep(chainId: string, stepIndex: number): Set<string> | null {
  const chain = getQuestChain(chainId);
  if (!chain || !Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex > 2) return null;
  const types = new Set<string>();
  for (const variant of Object.values(chain.steps[stepIndex as 0 | 1 | 2].eraVariants)) {
    types.add(variant.preferred.type);
    for (const fallback of variant.fallbacks) types.add(fallback.type);
  }
  return types;
}

function normalizeNotificationTarget(value: unknown): NotificationEntry['target'] | undefined {
  if (!isRecord(value) || value.kind !== 'map' || !isFiniteCoord(value.coord) || typeof value.label !== 'string') return undefined;
  return { kind: 'map', coord: { ...(value.coord as { q: number; r: number }) }, label: value.label };
}

function normalizeCombatNotificationDetails(value: unknown): NotificationEntry['combatDetails'] | undefined {
  if (!isRecord(value) || !Array.isArray(value.facts)) return undefined;
  const facts = value.facts.flatMap(fact => {
    if (!isRecord(fact)
      || typeof fact.label !== 'string'
      || (fact.operation !== 'flat' && fact.operation !== 'multiplier')
      || !Number.isFinite(fact.value)
      || !['applied', 'ignored', 'capped', 'superseded'].includes(String(fact.outcome))
      || typeof fact.redacted !== 'boolean') return [];
    return [{
      label: fact.label,
      operation: fact.operation,
      value: Number(fact.value),
      outcome: fact.outcome as CombatNotificationFact['outcome'],
      redacted: fact.redacted,
    }] as const;
  });
  return facts.length > 0 ? { facts } : undefined;
}

function normalizeNotificationLog(value: unknown, state?: Pick<GameState, 'cities'>): NotificationLog {
  if (!isRecord(value)) return {};
  const allEntries = Object.values(value).flatMap(entries => Array.isArray(entries) ? entries : []);
  let nextId = allEntries.reduce((max, entry) => {
    if (!isRecord(entry) || typeof entry.id !== 'string') return max;
    const match = /^notification-(\d+)$/.exec(entry.id);
    return match ? Math.max(max, Number(match[1]) + 1) : max;
  }, 1);
  const usedIds = new Set<string>();
  const log: Record<string, readonly NotificationEntry[]> = {};
  for (const [civId, rawEntries] of Object.entries(value)) {
    if (!Array.isArray(rawEntries)) continue;
    const entries: NotificationEntry[] = [];
    for (const rawEntry of rawEntries.slice(-50)) {
      if (!isRecord(rawEntry) || typeof rawEntry.message !== 'string' || !Number.isFinite(rawEntry.turn)) continue;
      if (rawEntry.type !== 'info' && rawEntry.type !== 'success' && rawEntry.type !== 'warning') continue;
      let id = typeof rawEntry.id === 'string' && /^notification-\d+$/.test(rawEntry.id) ? rawEntry.id : '';
      if (!id || usedIds.has(id)) id = `notification-${nextId++}`;
      usedIds.add(id);
      const review = isRecord(rawEntry.review)
        && ((rawEntry.review.kind === 'pirate-faction' && typeof rawEntry.review.factionId === 'string')
          || (rawEntry.review.kind === 'pirate-history' && typeof rawEntry.review.historyId === 'string'))
        ? structuredClone(rawEntry.review) as NotificationEntry['review']
        : undefined;
      const cityActions = Array.isArray(rawEntry.cityActions)
        // shortlist-cut: capacity: a saved notification holds at most two actions; an invalid one is dropped, not replaced
        ? rawEntry.cityActions.slice(0, 2).flatMap(action =>
          isRecord(action)
          && typeof action.cityId === 'string'
          && typeof action.wonderId === 'string'
          && typeof action.label === 'string'
          && (!state || state.cities[action.cityId]?.owner === civId)
            ? [{ cityId: action.cityId, wonderId: action.wonderId, label: action.label }]
            : [],
        )
        : [];
      const combatDetails = normalizeCombatNotificationDetails(rawEntry.combatDetails);
      entries.push({
        id,
        message: rawEntry.message,
        type: rawEntry.type,
        turn: Number(rawEntry.turn),
        read: rawEntry.read === true,
        ...(normalizeNotificationTarget(rawEntry.target) ? { target: normalizeNotificationTarget(rawEntry.target) } : {}),
        ...(typeof rawEntry.linkedCityId === 'string' ? { linkedCityId: rawEntry.linkedCityId } : {}),
        ...(cityActions.length > 0 ? { cityActions } : {}),
        ...(review ? { review } : {}),
        ...(combatDetails ? { combatDetails } : {}),
      });
    }
    log[civId] = entries;
  }
  return log;
}

function normalizeLegendaryWonderAvailability(value: unknown): GameState['legendaryWonderAvailability'] {
  if (!isRecord(value)) return undefined;
  const validStatuses = new Set([
    'questing', 'blocked', 'buildable', 'building', 'scrapped', 'lost_race', 'completed',
  ]);
  const normalized: NonNullable<WorkingState['legendaryWonderAvailability']> = {};
  for (const [key, record] of Object.entries(value)) {
    if (!/^[^:]+:[^:]+$/.test(key) || !isRecord(record) || typeof record.status !== 'string' || !validStatuses.has(record.status)) continue;
    normalized[key] = { status: record.status as NonNullable<GameState['legendaryWonderAvailability']>[string]['status'] };
  }
  return normalized;
}

function normalizeIdCounters(state: GameState): Draft<IdCounters> {
  const scanned = scanIdCounters(state);
  const current = (isRecord(state.idCounters) ? state.idCounters : {}) as Partial<GameState['idCounters']>;
  const positive = (value: unknown): number | null => Number.isInteger(value) && Number(value) > 0 ? Number(value) : null;
  // Iterate the satisfies-checked ID_COUNTER_SPECS table (#1082) so a new
  // counter is merged (max of persisted vs. scanned) without a third manual list.
  const out = {} as Record<IdCounterKey, number>;
  for (const key of Object.keys(ID_COUNTER_SPECS) as IdCounterKey[]) {
    out[key] = Math.max(positive(current[key]) ?? ID_COUNTER_SPECS[key].initial, scanned[key] ?? ID_COUNTER_SPECS[key].initial);
  }
  return out;
}

function isValidQuestTarget(target: QuestTarget, minorCivId: string): boolean {
  switch (target.type) {
    case 'destroy_camp':
      return typeof target.campId === 'string' && isFiniteCoord(target.position);
    case 'gift_gold':
      return Number.isFinite(target.amount) && target.amount > 0;
    case 'defeat_units':
      return Number.isInteger(target.count) && target.count > 0
        && Number.isFinite(target.radius) && target.radius > 0
        && isFiniteCoord(target.nearPosition);
    case 'trade_route':
      return target.minorCivId === minorCivId;
    case 'sponsor_festival':
      return Number.isFinite(target.amount) && target.amount > 0 && target.requiresLuxury === true;
  }
}

function normalizeMinorCivQuestState(state: GameState): GameState {
  const nextState = workingStateOf(state);
  const saved: Partial<GameState> = nextState;
  for (const [minorCivId, savedMinorCiv] of Object.entries(saved.minorCivs ?? {})) {
    const minorCiv = draftOf(savedMinorCiv);
    nextState.minorCivs[minorCivId] = minorCiv;
    minorCiv.activeQuests ??= {};
    minorCiv.chainStatusByCiv ??= {};
    minorCiv.questCooldownUntilByCiv ??= {};

    const definition = MINOR_CIV_DEFINITIONS.find(candidate => candidate.id === minorCiv.definitionId);
    const expectedChainId = definition ? getQuestChainForArchetype(definition.archetype).id : null;

    for (const [majorCivId, savedQuest] of Object.entries(minorCiv.activeQuests)) {
      let quest = savedQuest;
      if (!quest || typeof quest !== 'object' || !quest.target || typeof quest.target !== 'object') {
        delete minorCiv.activeQuests[majorCivId];
        minorCiv.questCooldownUntilByCiv[majorCivId] = nextState.turn + 3;
        continue;
      }
      if (quest.target.type === 'destroy_camp' && !quest.target.position) {
        const camp = nextState.barbarianCamps?.[quest.target.campId];
        if (camp) {
          quest = { ...quest, target: { ...quest.target, position: { ...camp.position } } };
          minorCiv.activeQuests[majorCivId] = quest;
        }
      }
      const knownQuestType = QUEST_TYPES.includes(quest.type);
      const validReward = Number.isFinite(quest.reward?.relationshipBonus)
        && (quest.reward.gold === undefined || Number.isFinite(quest.reward.gold))
        && (quest.reward.science === undefined || Number.isFinite(quest.reward.science));
      const validLifecycle = typeof quest.id === 'string'
        && quest.status === 'active'
        && Number.isFinite(quest.progress)
        && quest.progress >= 0
        && Number.isFinite(quest.turnIssued)
        && (quest.expiresOnTurn === null || Number.isFinite(quest.expiresOnTurn));
      if (!knownQuestType || quest.target.type !== quest.type || !isValidQuestTarget(quest.target, minorCivId)
        || !validReward || !validLifecycle) {
        delete minorCiv.activeQuests[majorCivId];
        minorCiv.questCooldownUntilByCiv[majorCivId] = nextState.turn + 3;
        continue;
      }
      const hasChainId = typeof quest.chainId === 'string';
      const hasStepIndex = Number.isInteger(quest.stepIndex);
      if (!hasChainId && !hasStepIndex) continue;
      const allowedTypes = hasChainId && hasStepIndex
        ? allowedQuestTypesForStep(quest.chainId!, quest.stepIndex!)
        : null;
      if (!allowedTypes?.has(quest.type) || quest.chainId !== expectedChainId) {
        delete minorCiv.activeQuests[majorCivId];
        minorCiv.questCooldownUntilByCiv[majorCivId] = nextState.turn + 3;
      }
    }

    for (const [majorCivId, status] of Object.entries(minorCiv.chainStatusByCiv)) {
      if (!status || typeof status !== 'object') {
        delete minorCiv.chainStatusByCiv[majorCivId];
        continue;
      }
      const knownChain = Boolean(getQuestChain(status.chainId)) && status.chainId === expectedChainId;
      const validPending = status.status === 'pending'
        && Number.isFinite(status.statusTurn)
        && Number.isInteger(status.pendingStepIndex)
        && status.pendingStepIndex >= 0
        && status.pendingStepIndex <= 2
        && Number.isFinite(status.pendingExpiresOnTurn)
        && !('earnedTurn' in status);
      const validSettled = (status.status === 'allied' || status.status === 'broken')
        && Number.isFinite(status.statusTurn)
        && Number.isFinite(status.earnedTurn)
        && !('pendingStepIndex' in status)
        && !('pendingExpiresOnTurn' in status);
      if (!knownChain || (!validPending && !validSettled)) delete minorCiv.chainStatusByCiv[majorCivId];
    }

    for (const [majorCivId, status] of Object.entries(minorCiv.chainStatusByCiv)) {
      if (status.status === 'allied' && isMinorCivAtWar(nextState, majorCivId, minorCivId)) {
        minorCiv.chainStatusByCiv[majorCivId] = {
          chainId: status.chainId,
          status: 'broken',
          statusTurn: nextState.turn,
          earnedTurn: status.earnedTurn,
        };
      }
    }

    for (const [majorCivId, cooldown] of Object.entries(minorCiv.questCooldownUntilByCiv)) {
      if (!Number.isFinite(cooldown)) delete minorCiv.questCooldownUntilByCiv[majorCivId];
    }

    minorCiv.lastNotifiedStatusByCiv ??= {};
    const validStatuses = new Set(['at-war', 'hostile', 'neutral', 'friendly', 'allied']);
    for (const [majorCivId, status] of Object.entries(minorCiv.lastNotifiedStatusByCiv)) {
      const civilization = nextState.civilizations[majorCivId];
      if (!civilization || civilization.isEliminated || !validStatuses.has(status)) {
        delete minorCiv.lastNotifiedStatusByCiv[majorCivId];
      }
    }
  }
  return nextState;
}

function normalizeLandmassKeys(state: GameState): GameState {
  if (!state.map?.tiles) return state;
  const anyLandMissingKey = Object.values(state.map.tiles).some(
    t => t.terrain !== 'ocean' && t.terrain !== 'coast' && !t.regionKey
  );
  if (!anyLandMissingKey) return state;
  const taggedTiles = tagLandmassRegions(state.map);
  return { ...state, map: { ...state.map, tiles: taggedTiles } };
}

function normalizeThreatPressureDefaults(state: GameState): GameState {
  if (
    state.pirateFleets !== undefined
    && state.pirateFleetCooldownByCivLandmass !== undefined
    && state.resurgentCampCooldownByCivLandmass !== undefined
  ) {
    return state;
  }
  return {
    ...state,
    pirateFleets: state.pirateFleets ?? {},
    pirateFleetCooldownByCivLandmass: state.pirateFleetCooldownByCivLandmass ?? {},
    resurgentCampCooldownByCivLandmass: state.resurgentCampCooldownByCivLandmass ?? {},
  };
}

export function migrateLegacyCoastalData(state: GameState): GameState {
  if (!state.map) return state;
  const cities = { ...state.cities };
  let changed = false;
  for (const [id, city] of Object.entries(cities)) {
    if (isCityCoastal(city, state.map)) continue;
    const cleanQueue = city.productionQueue.filter(item => {
      if (BUILDINGS[item]?.coastalRequired) return false;
      const unit = TRAINABLE_UNITS.find(u => u.type === item);
      return !unit?.coastalRequired;
    });
    const cleanBuildings = city.buildings.filter(bId => !BUILDINGS[bId]?.coastalRequired);
    if (
      cleanQueue.length !== city.productionQueue.length ||
      cleanBuildings.length !== city.buildings.length
    ) {
      cities[id] = { ...city, productionQueue: cleanQueue, buildings: cleanBuildings };
      changed = true;
    }
  }
  return changed ? { ...state, cities } : state;
}

export function normalizeLoadedState(state: GameState): NormalizedGameState {
  // The startup allowance is a migration for saves written before MR15. A current-schema save or a
  // fresh game must not gain a marker/ledger merely by being loaded.
  const sourceSchemaVersion = state.saveSchemaVersion ?? 0;
  const migrated = { ...migrateSaveToCurrent(state) };
  // Only surviving hunts can claim a fleet. Dropping crises later makes
  // fleet migration depend on how many times the save has been loaded.
  if (migrated.activeCrises !== undefined) {
    const sanitizedCrises: NonNullable<WorkingState['activeCrises']> = {};
    for (const [id, crisis] of Object.entries(migrated.activeCrises ?? {})) {
      if (!isRecord(crisis)) continue;
      if (typeof crisis.flavorId === 'string' && getCrisisFlavor(crisis.flavorId)) {
        sanitizedCrises[id] = crisis;
      } else {
        console.warn('[save] dropping crisis with unknown flavor', crisis.flavorId);
      }
    }
    migrated.activeCrises = sanitizedCrises;
  }
  const normalizedCityState = workingStateOf(normalizeNationalProjects(migrateLegacyPirateFleets(normalizeMinorCivLeagueState(normalizeMinorCivEconomyState(normalizeMinorCivCoalitionState(normalizeMinorCivQuestState(
    migrateLegacyCoastalData(normalizeThreatPressureDefaults(normalizeLandmassKeys(normalizeLegacyCitySimState(migrateStripCityGrid(migrateLegacyPlanningState(migrateLegacyNamingState(ensureGameIdentity(migrated)))))))),
  )))))));
  normalizedCityState.pirates = normalizePirateState(normalizedCityState);
  normalizedCityState.notificationLog = normalizeNotificationLog(normalizedCityState.notificationLog, normalizedCityState);
  normalizedCityState.legendaryWonderAvailability = normalizeLegendaryWonderAvailability(normalizedCityState.legendaryWonderAvailability);
  normalizedCityState.idCounters = normalizeIdCounters(normalizedCityState);
  const usesGeographicMap = normalizedCityState.mapScript === 'earth'
    || normalizedCityState.mapScript === 'old-world'
    || normalizedCityState.mapScript === 'new-world';
  normalizedCityState.startPlacementMode ??= usesGeographicMap ? 'historical' : 'balanced';
  if (
    normalizedCityState.gameOver
    && normalizedCityState.winner
    && !normalizedCityState.gameOverReason
  ) {
    normalizedCityState.gameOverReason = 'domination';
  }
  if (!isOpponentChallenge(normalizedCityState.opponentChallenge)) {
    delete normalizedCityState.opponentChallenge;
  }
  if (!isOpponentChallenge(normalizedCityState.pendingOpponentChallenge)) {
    delete normalizedCityState.pendingOpponentChallenge;
  }
  if (!normalizedCityState.map?.tiles) {
    normalizedCityState.pendingDiplomacyRequests ??= [];
    return normalizeOpponentAIState(normalizedCityState) as NormalizedGameState;
  }
  const territoryNormalized = recalculateTerritory(normalizedCityState, {
    reason: 'load',
    preserveForeignHolders: true,
    preserveCurrentHolderOnTie: true,
  }).state;
  const normalized = workingStateOf(normalizeCityWorkClaims(territoryNormalized).state);
  normalized.pendingDiplomacyRequests ??= [];
  normalized.era ??= 1;
  // Clear stale disguise on spy_scouts — they have no tier-1+ options
  if (normalized.espionage) {
    for (const [civId, espState] of Object.entries(normalized.espionage)) {
      normalized.espionage[civId] = {
        ...espState,
        spies: Object.fromEntries(Object.entries(espState.spies).map(([unitId, spyRecord]) => [
          unitId,
          normalized.units[unitId]?.type === 'spy_scout' && spyRecord.disguiseAs != null
            ? { ...spyRecord, disguiseAs: null }
            : spyRecord,
        ])),
      };
    }
  }
  // #787 phase 1: derived rebuilds relocated from main.ts's migrateLegacySave().
  // These are NOT versioned migrations -- they recompute state from the map and
  // civ roster, so they must run on every load, not once at a version boundary:
  // a save written by a build with a since-fixed visibility bug still needs its
  // lastSeen rebuilt. Order matches main.ts:5233-5241 -- known-civ refresh first,
  // then lastSeen reconstruction, which reads visibility.
  clearStaleSoloPendingEvents(normalized);
  let rebuilt: GameState = normalized;
  for (const civId of Object.keys(rebuilt.civilizations)) {
    rebuilt = withCivilizationContactsFromVisibility(rebuilt, civId).state;
  }
  for (const civId of Object.keys(rebuilt.civilizations)) {
    rebuilt = reconstructLastSeenFromMap(rebuilt, civId);
  }

  return normalizeOpponentAIState(
    sourceSchemaVersion < CURRENT_SAVE_SCHEMA_VERSION
      ? ensureFuelStartupAllowance(rebuilt)
      : rebuilt,
  ) as NormalizedGameState;
}

function getCityNamingInfo(state: GameState, ownerId: string): { civType: string; civName: string; namingPool?: string[] } {
  const majorCiv = state.civilizations[ownerId];
  if (majorCiv) {
    const definition = resolveCivDefinition(state, majorCiv.civType ?? '');
    return {
      civType: majorCiv.civType ?? ownerId,
      civName: definition?.name ?? majorCiv.name,
      namingPool: definition?.cityNames,
    };
  }

  if (ownerId.startsWith('mc-')) {
    const minorDefinitionId = ownerId.slice(3);
    const minorDefinition = MINOR_CIV_DEFINITIONS.find(def => def.id === minorDefinitionId);
    if (minorDefinition) {
      return {
        civType: minorDefinition.id,
        civName: minorDefinition.name,
        namingPool: [minorDefinition.name],
      };
    }
  }

  return { civType: ownerId, civName: 'City' };
}

function getLegacyCitySequence(cityId: string): number | null {
  const match = /^city-(\d+)$/.exec(cityId);
  return match ? Number(match[1]) : null;
}

function compareLegacyCityIds(leftId: string, rightId: string): number {
  const leftSequence = getLegacyCitySequence(leftId);
  const rightSequence = getLegacyCitySequence(rightId);
  if (leftSequence !== null && rightSequence !== null && leftSequence !== rightSequence) {
    return leftSequence - rightSequence;
  }
  return leftId.localeCompare(rightId);
}

export function migrateLegacyNamingState(state: GameState): GameState {
  if (!state.cities || !state.civilizations) {
    return state;
  }

  const sortedCities = Object.entries(state.cities).sort(([leftId], [rightId]) => compareLegacyCityIds(leftId, rightId));
  const usedNames = new Set<string>();
  const cities = { ...state.cities };

  for (const [cityId, city] of sortedCities) {
    const nameIsUnique = !usedNames.has(city.name);

    // A city's name belongs to its founding culture, not necessarily its
    // current owner. Capturing Rome must not make a later load rename it to a
    // Mongolian city solely because its former-owner name is outside Mongolia's
    // founding pool. The legacy corruption this repair can establish is a
    // duplicate name; a unique off-pool name is valid live state.
    if (nameIsUnique) {
      usedNames.add(city.name);
      continue;
    }

    const namingInfo = getCityNamingInfo(state, city.owner);
    const name = drawNextCityName(namingInfo.civType, usedNames, {
      namingPool: namingInfo.namingPool,
      civName: namingInfo.civName,
    });
    cities[cityId] = { ...city, name };
    usedNames.add(name);
  }

  return { ...state, cities };
}

export function initializeLegacyOpponentChallenge(
  state: NormalizedGameState,
  challenge: OpponentChallenge,
): NormalizedGameState {
  const { pendingOpponentChallenge: _pending, ...rest } = state;
  return {
    ...rest,
    opponentChallenge: challenge,
    opponentAI: { ...createEmptyOpponentAIState(), migrationGraceRoundsRemaining: 2 },
  };
}
