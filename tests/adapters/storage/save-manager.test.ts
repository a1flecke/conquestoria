import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { fc } from '@fast-check/vitest';
import { assertSimulationEquivalent } from '../../helpers/deterministic-state';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { City, GameMap, GameState } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { deterministicCombatSeed } from '@/systems/combat-system';
import { migrateLegacyCoastalData } from '@/engine/persistence/save-state-normalization';
import { CURRENT_SAVE_SCHEMA_VERSION } from '@/engine/persistence/save-migrations';
import { createInitialSimulationRngState } from '@/kernel/simulation-rng';
import {
  CURRENT_SAVE_ENVELOPE_VERSION,
  decodeSaveEnvelopeText,
  SaveEnvelopeError,
  unwrapSaveEnvelope,
  wrapSaveEnvelope,
} from '@/engine/persistence/save-envelope';
import { owned, ownedPirates } from '../../helpers/owned-state';

const dbState = new Map<string, unknown>();

vi.mock('@/adapters/storage/db', () => ({
  dbGet: vi.fn(async (key: string) => dbState.get(key)),
  dbPut: vi.fn(async (key: string, value: unknown) => { dbState.set(key, value); }),
  dbDelete: vi.fn(async (key: string) => { dbState.delete(key); }),
  dbGetAllKeys: vi.fn(async () => Array.from(dbState.keys())),
  dbBatch: vi.fn(async (ops: Array<{ type: string; key: string; value?: unknown }>) => {
    for (const op of ops) { if (op.type === 'put') dbState.set(op.key, op.value); else dbState.delete(op.key); }
  }),
}));

import { createDefaultSettings, createNewGame } from '@/engine/setup/game-state';
import { normalizeLoadedState as normalizeLoadedStateForTest } from '@/engine/persistence/save-state-normalization';
import { autoSave, listSaveEpics, listSaves, loadGame, loadMostRecentAutoSave, loadMostRecentAutoSaveEntry, loadSaveEntry, rewriteLoadedSaveEntry, saveGame } from '../../helpers/saves';
import { clearInvariantJournal, deleteSaveEntry, hasAutoSave, loadSettings, INVARIANT_JOURNAL_LIMIT, LOCALSTORAGE_BACKUP_MAX_CHARS, readInvariantJournal, recordAutosaveInvariantViolations, saveSettings } from '@/adapters/storage/save-manager';
import { withNotification } from '@/core/notification-log';
import type { CustomCivDefinition } from '@/core/types';
import { canSpendUnitAction } from '@/domain/units/order-state.queries';
import { getUnitMovementBudget } from '@/domain/units/movement-legality.queries';
import { makeAutoExploreFixture } from '../../systems/helpers/auto-explore-fixture';
import { dbGet } from '@/adapters/storage/db';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { foundCityInState } from '@/systems/city-founding-system';
import { EventBus } from '@/kernel/event-bus';
import { isUnitConcealedFrom } from '@/domain/visibility/concealment.queries';

const customCiv: CustomCivDefinition = {
  id: 'custom-sunfolk',
  name: 'Sunfolk',
  color: '#d9a441',
  leaderName: 'Aurelia',
  cityNames: ['Solara', 'Embergate', 'Sunspire', 'Goldmere', 'Dawnwatch', 'Auric'],
  primaryTrait: 'scholarly',
  temperamentTraits: ['diplomatic', 'trader'],
};

function makeMinimalSave(overrides: {
  turn: number;
  gameId?: string;
  playthroughId?: string;
  gameTitle?: string;
  civType?: string;
  hotSeat?: GameState['hotSeat'];
  commandSequence?: number;
}): GameState {
  const civType = overrides.civType ?? 'egypt';
  return {
    turn: overrides.turn,
    era: 1,
    saveSchemaVersion: CURRENT_SAVE_SCHEMA_VERSION,
    commandSequence: overrides.commandSequence ?? 0,
    rngState: createInitialSimulationRngState(),
    ...(overrides.gameId ? { gameId: overrides.gameId } : {}),
    ...(overrides.playthroughId ? { playthroughId: overrides.playthroughId } : {}),
    ...(overrides.gameTitle ? { gameTitle: overrides.gameTitle } : {}),
    currentPlayer: 'player',
    civilizations: {
      player: {
        id: 'player',
        name: civType,
        color: '#c09040',
        isHuman: true,
        civType,
        cities: [],
        units: [],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [] },
        gold: 0,
        visibility: { tiles: {} },
        knownCivilizations: [],
        score: 0,
        diplomacy: { relationships: {}, atWarWith: [], treaties: [], vassalage: { overlordId: null, vassalIds: [], peakCities: 0, peakMilitary: 0 } },
      },
    },
    cities: {},
    units: {},
    map: {
      width: 1,
      height: 1,
      wrapsHorizontally: false,
      tiles: {
        '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland' },
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1 },
    marketplace: { tradeRoutes: [] },
    tutorial: { active: false, currentStep: 'welcome', completedSteps: [] },
    gameOver: false,
    winner: null,
    hotSeat: overrides.hotSeat,
  } as unknown as GameState;
}

function makeLocalStorageMock() {
  const store: Record<string, string> = {};
  return {
    get length() {
      return Object.keys(store).length;
    },
    key: (index: number) => Object.keys(store)[index] ?? null,
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = value; },
    removeItem: (key: string) => { delete store[key]; },
    clear: () => { for (const k in store) delete store[k]; },
  };
}

function snapshotLeagueUnaffectedState(state: GameState) {
  return {
    units: state.units,
    cities: Object.fromEntries(Object.entries(state.cities).map(([cityId, city]) => [cityId, {
      owner: city.owner,
      population: city.population,
      buildings: city.buildings,
      productionQueue: city.productionQueue,
      productionProgress: city.productionProgress,
    }])),
    minorCivs: Object.fromEntries(Object.entries(state.minorCivs).map(([minorCivId, minorCiv]) => [minorCivId, {
      definitionId: minorCiv.definitionId,
      cityId: minorCiv.cityId,
      units: minorCiv.units,
      isDestroyed: minorCiv.isDestroyed,
      activeQuests: minorCiv.activeQuests,
      chainStatusByCiv: minorCiv.chainStatusByCiv,
      regionalGrievanceByCiv: minorCiv.regionalGrievanceByCiv,
    }])),
    coalitions: state.minorCivCoalitions,
    regionalCooldowns: state.minorCivRegionalCooldowns,
    defensiveLeagues: state.defensiveLeagues,
    pendingEvents: state.pendingEvents,
  };
}

describe('save-manager setup and outcome migration', () => {
  it('discards malformed fleet lists before sorting (#1986)', () => {
    const save = createNewGame(undefined, 'fleet-list-1986', 'small');
    Object.assign(save, { pirateFleets: [false, false] });
    expect(normalizeLoadedStateForTest(save).pirateFleets).toEqual({});
  });

  it('reaches a fixed point on partial, malformed and legacy saves (#1986)', () => {
    const base = createNewGame(undefined, 'property-load', 'small');
    const damaged = fc.oneof(fc.constant(null), fc.string({ maxLength: 8 }), fc.nat(), fc.array(fc.boolean(), { maxLength: 3 }));
    fc.assert(fc.property(fc.constantFrom(undefined, 1, 27, CURRENT_SAVE_SCHEMA_VERSION),
      fc.subarray(['gameId', 'idCounters', 'opponentAI', 'settings', 'pirateFleets', 'minorCivLeagues']),
      damaged, damaged, (schema, missing, leagues, fleets) => {
        const save = structuredClone(base);
        Object.assign(save, { saveSchemaVersion: schema, minorCivLeagues: leagues, pirateFleets: fleets });
        for (const field of missing) Reflect.deleteProperty(save, field);
        const first = normalizeLoadedStateForTest(save);
        expect(first.saveSchemaVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
        const second = normalizeLoadedStateForTest(JSON.parse(JSON.stringify(first)));
        expect(second.saveSchemaVersion).toBe(first.saveSchemaVersion);
        assertSimulationEquivalent(first, second, 'generated load fixed point');
      }), { seed: 1986, numRuns: 16 });
  });

  it('adds only an empty, grace-gated league state when loading a schema 27 save (#496)', () => {
    const legacy = createNewGame(undefined, 'minor-civ-league-legacy-load', 'small');
    delete legacy.minorCivLeagues;
    legacy.saveSchemaVersion = 27;
    const before = structuredClone(legacy);

    const normalized = normalizeLoadedStateForTest(legacy);

    expect(normalized.saveSchemaVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
    expect(normalized.minorCivLeagues).toEqual({
      leagues: {},
      nextId: 1,
      nextCheckTurn: 20,
      lastProcessedTurn: -1,
      eligibleAfterTurnByMinorCiv: Object.fromEntries(
        Object.keys(legacy.minorCivs).sort().map(minorCivId => [minorCivId, legacy.turn + 10]),
      ),
    });
    expect(snapshotLeagueUnaffectedState(normalized)).toEqual(snapshotLeagueUnaffectedState(before));
    expect(legacy).toEqual(before);
  });

  it('repairs a malformed league container in an already-current save (#496)', () => {
    const current = createNewGame(undefined, 'minor-civ-league-current-repair', 'small');
    current.saveSchemaVersion = CURRENT_SAVE_SCHEMA_VERSION;
    current.minorCivLeagues = [] as unknown as NonNullable<GameState['minorCivLeagues']>;

    const normalized = normalizeLoadedStateForTest(JSON.parse(JSON.stringify(current)) as GameState);

    expect(normalized.minorCivLeagues?.leagues).toEqual({});
    expect(normalized.minorCivLeagues?.nextId).toBe(1);
    expect(Object.keys(normalized.minorCivLeagues?.eligibleAfterTurnByMinorCiv ?? {}).sort())
      .toEqual(Object.keys(current.minorCivs).sort());
  });

  it('runs the ordered save schema migration before legacy normalization', () => {
    const legacy = createNewGame(undefined, 'schema-load-boundary', 'small');
    delete legacy.saveSchemaVersion;
    delete legacy.gameId;

    const normalized = normalizeLoadedStateForTest(legacy);

    expect(normalized.saveSchemaVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
    expect(normalized.gameId).toMatch(/^legacy-/);

    const first = deterministicCombatSeed(normalized.gameId, normalized.turn, 'unit-1', 'unit-2');
    const reloaded = normalizeLoadedStateForTest(structuredClone(legacy));

    expect(deterministicCombatSeed(reloaded.gameId, reloaded.turn, 'unit-1', 'unit-2')).toBe(first);
  });

  it('labels legacy geographic games historical without moving units or cities', () => {
    const legacy = createNewGame(undefined, 'legacy-geographic-placement', 'small');
    legacy.mapScript = 'earth';
    delete legacy.startPlacementMode;
    const unitPositions = Object.fromEntries(
      Object.entries(legacy.units).map(([id, unit]) => [id, structuredClone(unit.position)]),
    );
    const cityPositions = Object.fromEntries(
      Object.entries(legacy.cities).map(([id, city]) => [id, structuredClone(city.position)]),
    );

    const normalized = normalizeLoadedStateForTest(legacy);

    expect(normalized.startPlacementMode).toBe('historical');
    expect(Object.fromEntries(
      Object.entries(normalized.units).map(([id, unit]) => [id, unit.position]),
    )).toEqual(unitPositions);
    expect(Object.fromEntries(
      Object.entries(normalized.cities).map(([id, city]) => [id, city.position]),
    )).toEqual(cityPositions);
  });

  it('labels legacy generated games balanced', () => {
    const legacy = createNewGame(undefined, 'legacy-generated-placement', 'small');
    legacy.mapScript = 'single-continent';
    delete legacy.startPlacementMode;

    expect(normalizeLoadedStateForTest(legacy).startPlacementMode).toBe('balanced');
  });

  it('infers domination for legacy terminal saves with a winner', () => {
    const legacy = createNewGame(undefined, 'legacy-terminal-outcome', 'small');
    legacy.gameOver = true;
    legacy.winner = 'player';
    delete legacy.gameOverReason;

    expect(normalizeLoadedStateForTest(legacy).gameOverReason).toBe('domination');
  });
});

describe('save-manager autosave listing', () => {
  beforeEach(() => {
    dbState.clear();
    (globalThis as typeof globalThis & { localStorage?: ReturnType<typeof makeLocalStorageMock> }).localStorage = makeLocalStorageMock();
  });

  it('round-trips pirate state, viewer notifications, and repaired counters through a manual save', async () => {
    const setup = createNewGame(undefined, 'pirate-save-round-trip', 'small');
    ownedPirates(setup).activatedTurn = 20;
    ownedPirates(setup).nextSpawnCheckTurn = 24;
    const { state } = withNotification(setup, 'player', {
      message: 'Pirates sighted',
      type: 'warning',
      turn: 20,
      review: { kind: 'pirate-faction', factionId: 'pirate-2' },
    });

    await saveGame('pirate-slot', 'Pirate Save', state);
    const loaded = await loadGame('pirate-slot');

    expect(loaded?.pirates).toEqual(state.pirates);
    expect(loaded?.notificationLog).toEqual(state.notificationLog);
    expect(loaded?.idCounters.nextNotificationId).toBe(2);

    await autoSave(state);
    const autoLoaded = await loadMostRecentAutoSave();
    expect(autoLoaded?.pirates).toEqual(state.pirates);
    expect(autoLoaded?.notificationLog).toEqual(state.notificationLog);
  });

  it('preserves a ship-only pirate sighting (no observed headquarters) across two save/reload cycles (#1099)', async () => {
    // refreshPirateIntel (pirate-presentation.ts) legitimately creates a 'sighted'
    // intel entry with no lastKnownHeadquarters whenever a civ has only ever seen a
    // faction's ships, never its headquarters directly. normalizePirateIntel used to
    // require lastKnownHeadquarters unconditionally for any non-'rumor' entry, which
    // silently dropped this entire (valid) entry on load. The drop was invisible on
    // the first save/reload of a fresh game (this entry does not exist there) and
    // only showed up as a real state divergence on a SECOND save/reload of a
    // long-running campaign that had since created one -- see #1099.
    const state = createNewGame(undefined, 'pirate-ship-only-sighting', 'small');
    ownedPirates(state).factions['pirate-1'] = {
      id: 'pirate-1', name: 'The Ghost Fleet', spawnedRound: 10, behavior: 'patrolling',
      blockadeStreakByCity: {},
      maritimeStage: 1, notoriety: 0, shipIds: ['pirate-ship-1'],
      headquarters: { kind: 'coastal-enclave', position: { q: 0, r: 0 }, integrity: 100, maxIntegrity: 100 },
      tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null,
      transitionGuards: { emittedEventKeys: [] },
    };
    ownedPirates(state).intelByCiv['ai-1'] = {
      'pirate-1': {
        factionId: 'pirate-1', level: 'sighted', discoveredRound: 12, lastUpdatedRound: 15,
        observedUnitIds: ['pirate-ship-1'],
      },
    };

    await saveGame('pirate-ship-only-slot', 'Pirate Ship Only Save', state);
    const loadedOnce = await loadGame('pirate-ship-only-slot');
    expect(loadedOnce?.pirates?.factions['pirate-1']?.blockadeStreakByCity).toEqual({});
    expect(loadedOnce?.pirates?.intelByCiv['ai-1']?.['pirate-1']).toEqual(
      fixtureValue(state.pirates!.intelByCiv['ai-1'])['pirate-1'],
    );

    await saveGame('pirate-ship-only-slot', 'Pirate Ship Only Save', loadedOnce!);
    const loadedTwice = await loadGame('pirate-ship-only-slot');
    expect(loadedTwice?.pirates?.factions['pirate-1']?.blockadeStreakByCity).toEqual({});
    expect(loadedTwice?.pirates?.intelByCiv['ai-1']?.['pirate-1']).toEqual(
      fixtureValue(state.pirates!.intelByCiv['ai-1'])['pirate-1'],
    );
  });

  it('preserves correct derived submarine concealment across save/reload (#542)', async () => {
    const state = createNewGame(undefined, 'submarine-concealment-round-trip', 'small');
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 0, r: 0 })]).terrain = 'ocean';
    const idCounters = state.idCounters;
    const sub = { ...createUnit('submarine', 'ai-1', { q: 0, r: 0 }, idCounters), id: 'sub-1' };
    state.units[sub.id] = sub;
    owned(state.civilizations, 'ai-1').units.push(sub.id);
    expect(isUnitConcealedFrom(state, sub, 'player')).toBe(true);

    await saveGame('submarine-slot', 'Submarine Save', state);
    const loaded = await loadGame('submarine-slot');

    const loadedSub = loaded?.units[sub.id];
    expect(loadedSub).toBeDefined();
    expect(isUnitConcealedFrom(loaded!, loadedSub!, 'player')).toBe(true);
  });

  it('round-trips revealedThisTurn (or leaves it absent, equivalent to false)', async () => {
    const state = createNewGame(undefined, 'reveal-round-trip', 'small');
    const idCounters = state.idCounters;
    const sub = { ...createUnit('submarine', 'ai-1', { q: 0, r: 0 }, idCounters), id: 'sub-1', revealedThisTurn: true };
    state.units[sub.id] = sub;
    owned(state.civilizations, 'ai-1').units.push(sub.id);

    await saveGame('reveal-slot', 'Reveal Save', state);
    const loaded = await loadGame('reveal-slot');

    expect(loaded?.units[sub.id]?.revealedThisTurn).toBe(true);
  });

  it('loads and rewrites an exact manual source without changing metadata', async () => {
    const state = createNewGame(undefined, 'source-aware-manual', 'small');
    delete state.opponentChallenge;
    await saveGame('slot-legacy', 'Old Campaign', state);
    const source = { id: 'slot-legacy', kind: 'manual' } as const;
    const beforeMeta = structuredClone(dbState.get('meta:slot-legacy'));

    const loaded = await loadSaveEntry(source);
    expect(loaded?.source).toEqual(source);
    expect(loaded?.state.opponentChallenge).toBeUndefined();

    await rewriteLoadedSaveEntry(source, {
      ...loaded!.state,
      opponentChallenge: 'explorer',
    });

    expect(dbState.get('meta:slot-legacy')).toEqual(beforeMeta);
    expect((await loadSaveEntry(source))?.state.opponentChallenge).toBe('explorer');
  });

  it('rejects rewriting a normal source that disappeared after loading', async () => {
    const state = createNewGame(undefined, 'source-disappears', 'small');
    await saveGame('gone', 'Gone', state);
    const source = { id: 'gone', kind: 'manual' } as const;
    const loaded = await loadSaveEntry(source);
    dbState.delete('save:gone');

    await expect(rewriteLoadedSaveEntry(source, loaded!.state))
      .rejects.toThrow('Save entry no longer exists');
    expect(dbState.has('save:gone')).toBe(false);
  });

  it('returns the concrete newest autosave source for Continue', async () => {
    const state = createNewGame(undefined, 'source-aware-auto', 'small');
    // autoSave's entry id is keyed by playthroughId (not gameId, which is now
    // a pure seed hash and no longer identity-purpose) -- see GameState field
    // docs in core/types.ts.
    state.playthroughId = 'game-source-aware';
    state.turn = 7;
    await autoSave(state);

    const loaded = await loadMostRecentAutoSaveEntry();

    expect(loaded?.source).toEqual({
      id: 'autosave:game-source-aware:7',
      kind: 'autosave',
    });
  });

  it('loads the concrete Continue payload before retiring the legacy fallback', async () => {
    const concrete = createNewGame(undefined, 'concurrent-concrete', 'small');
    concrete.playthroughId = 'concurrent';
    concrete.turn = 7;
    await autoSave(concrete);
    const legacy = createNewGame(undefined, 'concurrent-legacy', 'small');
    dbState.set('autosave', legacy);
    localStorage.setItem('conquestoria-autosave', JSON.stringify(legacy));

    const originalDbGet = vi.mocked(dbGet).getMockImplementation()!;
    vi.mocked(dbGet).mockImplementation(async key => {
      const value = dbState.get(key);
      if (key === 'autosave-gen:concurrent:A') {
        // Simulate concurrent deletion right after the concrete payload is loaded,
        // before retireLegacyAutosaveIfRealAutosavesExist() runs.
        dbState.delete('autosave:concurrent:7');
        dbState.delete('autosave-gen:concurrent:A');
        dbState.delete('autosave-head:concurrent');
      }
      return value;
    });

    try {
      const loaded = await loadMostRecentAutoSaveEntry();

      expect(loaded?.source).toEqual({
        id: 'autosave:concurrent:7',
        kind: 'autosave',
      });
      expect(loaded?.state.playthroughId).toBe('concurrent');
      expect(dbState.has('autosave')).toBe(true);
    } finally {
      vi.mocked(dbGet).mockImplementation(originalDbGet);
    }
  });

  it('two games sharing the same explicit seed autosave to distinct entries, not colliding on gameId (#544 gameId/playthroughId split)', async () => {
    const stateA = createNewGame(undefined, 'shared-seed-collision-check', 'small');
    const stateB = createNewGame(undefined, 'shared-seed-collision-check', 'small');
    expect(stateA.gameId).toBe(stateB.gameId); // same seed -- correctly identical now
    stateA.turn = 5;
    stateB.turn = 5;

    await autoSave(stateA);
    await autoSave(stateB);

    const epics = await listSaveEpics();
    const matchingEpics = epics.filter(epic => epic.saves.some(save =>
      save.id === `autosave:${stateA.playthroughId}:5` || save.id === `autosave:${stateB.playthroughId}:5`));
    expect(matchingEpics).toHaveLength(2);
  });

  it('rewrites the legacy autosave payload and localStorage backup', async () => {
    const state = createNewGame(undefined, 'source-aware-legacy', 'small');
    delete state.opponentChallenge;
    dbState.set('autosave', state);
    localStorage.setItem('conquestoria-autosave', JSON.stringify(state));

    const loaded = await loadMostRecentAutoSaveEntry();
    expect(loaded?.source).toEqual({ id: 'autosave', kind: 'autosave' });

    await rewriteLoadedSaveEntry(loaded!.source, {
      ...loaded!.state,
      opponentChallenge: 'standard',
    });

    const idbUnwrapped = unwrapSaveEnvelope(dbState.get('autosave'));
    expect(idbUnwrapped.ok).toBe(true);
    if (idbUnwrapped.ok) {
      expect(idbUnwrapped.legacyBareState).toBe(false);
      expect(idbUnwrapped.payload.opponentChallenge).toBe('standard');
    }
    const localDecoded = decodeSaveEnvelopeText(localStorage.getItem('conquestoria-autosave')!);
    expect(localDecoded.ok).toBe(true);
    if (localDecoded.ok) {
      expect(localDecoded.legacyBareState).toBe(false);
      expect(localDecoded.payload.opponentChallenge).toBe('standard');
    }
  });

  it('drops the older localStorage backup when a newer autosave cannot be mirrored (#1880)', async () => {
    // The legacy-autosave rewrite is a path that mirrors without first clearing the backup.
    const state = createNewGame(undefined, 'quota-stale-backup', 'small');
    state.turn = 5;
    dbState.set('autosave', state);
    localStorage.setItem('conquestoria-autosave', JSON.stringify(state));

    const loaded = await loadMostRecentAutoSaveEntry();
    const realSetItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = () => { throw new DOMException('quota', 'QuotaExceededError'); };
    try {
      await expect(rewriteLoadedSaveEntry(loaded!.source, { ...loaded!.state, turn: 6 })).resolves.toBeUndefined();
    } finally {
      localStorage.setItem = realSetItem;
    }

    // The turn-6 IndexedDB rewrite is durable; the turn-5 mirror must not survive as a "current" backup.
    expect((dbState.get('autosave') as GameState).turn).toBe(6);
    expect(localStorage.getItem('conquestoria-autosave')).toBeNull();
  });

  it('does not attempt a localStorage write for a state larger than the backup cap, and drops the older backup (#1880)', async () => {
    const state = createNewGame(undefined, 'oversized-backup', 'small');
    state.turn = 5;
    dbState.set('autosave', state);
    localStorage.setItem('conquestoria-autosave', JSON.stringify(state));

    const loaded = await loadMostRecentAutoSaveEntry();
    const realSetItem = localStorage.setItem.bind(localStorage);
    const attempted: number[] = [];
    localStorage.setItem = (key: string, value: string) => { attempted.push(value.length); realSetItem(key, value); };
    try {
      const oversized = { ...loaded!.state, turn: 6, padding: 'x'.repeat(LOCALSTORAGE_BACKUP_MAX_CHARS) } as GameState;
      await rewriteLoadedSaveEntry(loaded!.source, oversized);
    } finally {
      localStorage.setItem = realSetItem;
    }

    // IndexedDB (the source of truth) still gets turn 6; localStorage is never asked to hold a multi-MB write.
    expect((dbState.get('autosave') as GameState).turn).toBe(6);
    expect(attempted).toEqual([]);
    expect(localStorage.getItem('conquestoria-autosave')).toBeNull();
  });

  it('still mirrors a state under the backup cap (#1880)', async () => {
    const state = createNewGame(undefined, 'undersized-backup', 'small');
    await autoSave(state);
    expect(JSON.parse(localStorage.getItem('conquestoria-autosave')!).gameId).toBe(state.gameId);
    expect(JSON.stringify(state).length).toBeLessThan(LOCALSTORAGE_BACKUP_MAX_CHARS);
  });

  it('loads a localStorage-only legacy autosave with explicit source identity', async () => {
    const state = createNewGame(undefined, 'local-only-legacy', 'small');
    delete state.opponentChallenge;
    localStorage.setItem('conquestoria-autosave', JSON.stringify(state));

    const loaded = await loadMostRecentAutoSaveEntry();

    expect(loaded?.source).toEqual({ id: 'autosave', kind: 'autosave' });
    expect(loaded?.state.opponentChallenge).toBeUndefined();
  });

  it('normalizes malformed persisted notification IDs without duplicating them', () => {
    const state = createNewGame(undefined, 'notification-repair', 'small') as any;
    state.notificationLog = {
      player: [
        { id: 'notification-12', message: 'one', type: 'info', turn: 1, read: false },
        { id: 'notification-12', message: 'two', type: 'warning', turn: 2, read: false },
      ],
    };
    state.idCounters.nextNotificationId = 1;

    const normalized = normalizeLoadedStateForTest(state);
    const ids = fixtureValue(normalized.notificationLog.player).map(entry => entry.id);

    expect(new Set(ids).size).toBe(2);
    expect(normalized.idCounters.nextNotificationId).toBeGreaterThan(12);
  });

  it('migrates legacy pirate fleets into distinct active v2 flotillas', () => {
    const state = createNewGame(undefined, 'legacy-pirate-migration', 'small') as any;
    // createNewGame now stamps the current schema (#1004); this fixture models a
    // legacy save, so force it back to pre-migration so the schema-9 coastal-hull
    // relocation and the pirate-fleet v2 migration actually run.
    state.saveSchemaVersion = 0;
    const waterTiles = Object.values(state.map.tiles)
      .filter((tile: any) => tile.terrain === 'ocean')
      .slice(0, 3) as any[];
    expect(waterTiles).toHaveLength(3);
    state.era = 3;
    delete state.pirates;
    state.units['unit-901'] = {
      id: 'unit-901', type: 'trireme', owner: 'pirate', position: waterTiles[0].coord,
      movementPointsLeft: 2, health: 63, experience: 4, hasMoved: true, hasActed: false, isResting: false,
    };
    state.units['unit-902'] = {
      id: 'unit-902', type: 'galley', owner: 'pirate', position: waterTiles[1].coord,
      movementPointsLeft: 1, health: 88, experience: 1, hasMoved: false, hasActed: false, isResting: false,
    };
    state.units['unit-999'] = {
      id: 'unit-999', type: 'galley', owner: 'pirate', position: waterTiles[2].coord,
      movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    const targetCityId = state.civilizations[state.currentPlayer].cities[0];
    state.pirateFleets = {
      'fleet-unit-901': {
        id: 'fleet-unit-901', unitId: 'unit-901', targetCivId: state.currentPlayer,
        targetCityId, landmassId: '0,0', era: 3, plunderCooldown: 2,
      },
      'fleet-unit-902': {
        id: 'fleet-unit-902', unitId: 'unit-902', targetCivId: state.currentPlayer,
        targetCityId, landmassId: '0,0', era: 1, plunderCooldown: 0,
      },
    };
    state.pirateFleetCooldownByCivLandmass = { [`${state.currentPlayer}:0,0`]: 20 };

    const normalized = normalizeLoadedStateForTest(state);
    const factions = Object.values(normalized.pirates.factions);

    expect(factions).toHaveLength(2);
    expect(new Set(factions.map(faction => faction.id)).size).toBe(2);
    expect(factions.map(faction => faction.headquarters.kind)).toEqual([
      'deep-sea-flotilla', 'deep-sea-flotilla',
    ]);
    expect(normalized.units['unit-901']).toMatchObject({
      owner: fixtureValue(factions[0]).id, type: 'pirate_frigate', health: 63, position: waterTiles[0].coord,
    });
    // #751: pirate_galley is coastal-only, and this fixture places it on a real ocean tile
    // from the generated map — the naval-hull save migration (schema 9) now legitimately
    // relocates it to the nearest coast rather than leaving it on ocean, so its position can
    // no longer be asserted as the original waterTiles[1].coord.
    expect(normalized.units['unit-902']).toMatchObject({
      owner: fixtureValue(factions[1]).id, type: 'pirate_galley', health: 88,
    });
    const relocatedTerrain = normalized.map.tiles[`${fixtureValue(normalized.units['unit-902']).position.q},${fixtureValue(normalized.units['unit-902']).position.r}`]?.terrain;
    expect(relocatedTerrain).not.toBe('ocean');
    expect(normalized.units['unit-999']).toBeUndefined();
    expect(normalized.pirateFleets).toEqual({});
    expect(normalized.pirateFleetCooldownByCivLandmass).toEqual({});
    expect(normalized.pirates.activatedTurn).toBe(state.turn);
    expect(normalized.idCounters.nextPirateFactionId).toBeGreaterThan(2);

    const renormalized = normalizeLoadedStateForTest(normalized);
    expect(renormalized.pirates.factions).toEqual(normalized.pirates.factions);
  });

  it('keeps the fleet of a live corsair hunt as it is across a reload (#1866)', () => {
    // The shape `createPirateFleetNear` (threat-pressure-system) gives a corsair hunt's fleet: a `pirate`-owned
    // trireme on open ocean and its `pirateFleets` record, which the hunt names by id.
    const game = createNewGame(undefined, 'hunt-fleet-reload', 'small');
    const settlerId = fixtureValue(game.civilizations[game.currentPlayer]).units.find(id => game.units[id]?.type === 'settler')!;
    const founded = foundCityInState(game, settlerId, new EventBus());
    const fresh = workingStateOf(founded.state);
    const targetCity = fresh.cities[founded.cityId]!;
    const ocean = Object.values(fresh.map.tiles).find(tile => tile.terrain === 'ocean')!;
    const ship = createUnit('trireme', 'pirate', ocean.coord, fresh.idCounters);
    const fleetId = `fleet-${ship.id}`;
    const state: GameState = {
      ...fresh,
      units: { ...fresh.units, [ship.id]: ship },
      pirateFleets: {
        [fleetId]: {
          id: fleetId, unitId: ship.id, targetCivId: fresh.currentPlayer, targetCityId: targetCity.id,
          landmassId: fresh.map.tiles[hexKey(targetCity.position)]!.regionKey!, era: 3, plunderCooldown: 0,
        },
      },
      activeCrises: {
        ...fresh.activeCrises,
        'crisis-hunt': {
          id: 'crisis-hunt', flavorId: 'corsair-armada', archetype: 'hunt', targetCivId: fresh.currentPlayer,
          cityIds: [targetCity.id], tileKeys: [], startedTurn: fresh.turn, stage: 'menacing', turnsInStage: 1,
          huntEntityId: fleetId, foeName: 'The Reaver',
        },
      },
    };

    const reloaded = normalizeLoadedStateForTest(state);

    expect(reloaded.pirateFleets).toEqual(state.pirateFleets);
    const damaged = structuredClone(state);
    Object.assign(damaged.activeCrises!, { 'crisis-hunt': { ...damaged.activeCrises!['crisis-hunt'], flavorId: 'obsolete' } });
    const repaired = normalizeLoadedStateForTest(damaged);
    expect(repaired.pirateFleets).toEqual({});
    assertSimulationEquivalent(repaired, normalizeLoadedStateForTest(structuredClone(repaired)));
    Object.assign(damaged.activeCrises!, { 'crisis-hunt': null });
    expect(normalizeLoadedStateForTest(damaged).activeCrises).toEqual({});
    expect(reloaded.units[ship.id]).toEqual(ship);
    expect(Object.keys(reloaded.pirates?.factions ?? {})).toEqual(Object.keys(state.pirates?.factions ?? {}));

    // #1989: round 300 of lh-standard-medium had a completed hunt with a
    // dangling fleet record. Cleaning it must not delay a scheduled spawn.
    const expired = { ...state, units: fresh.units, turn: 301, activeCrises: {},
      pirates: { ...state.pirates!, activatedTurn: 20, nextSpawnCheckTurn: 303 } };
    expect(expired.units[ship.id]).toBeUndefined();
    const cleaned = normalizeLoadedStateForTest(expired);
    expect(cleaned.pirateFleets).toEqual({});
    expect(cleaned.pirates?.nextSpawnCheckTurn).toBe(303);
    expect(normalizeLoadedStateForTest(cleaned).pirates).toEqual(cleaned.pirates);
  });

  it('includes autosave as the first list entry when requested', async () => {
    await autoSave(makeMinimalSave({ turn: 9, civType: 'egypt' }));

    await saveGame('slot-1', 'Manual Save', makeMinimalSave({ turn: 4, civType: 'rome' }));

    const saves = await listSaves({ includeAutoSave: true });

    expect(fixtureValue(saves[0]).name).toBe('Autosave Turn 9');
    expect(fixtureValue(saves[0]).kind).toBe('autosave');
  });

  it('does not include autosave when autosave rows are not requested', async () => {
    await autoSave(makeMinimalSave({ turn: 9, civType: 'egypt' }));

    const saves = await listSaves();

    expect(saves.find(save => save.kind === 'autosave')).toBeUndefined();
  });

  it('keeps only the latest five autosaves for one game id', async () => {
    for (const turn of [8, 9, 10, 11, 12, 13]) {
      await autoSave(makeMinimalSave({ turn, gameId: 'game-a', gameTitle: 'Game A', civType: 'egypt' }));
    }

    const saves = await listSaves({ includeAutoSave: true });
    const autosaves = saves.filter(save => save.kind === 'autosave' && save.gameId === 'game-a');

    expect(autosaves.map(save => save.turn)).toEqual([13, 12, 11, 10, 9]);
  });

  it('retains autosaves separately per game id', async () => {
    await autoSave(makeMinimalSave({ turn: 7, gameId: 'game-a', gameTitle: 'Game A', civType: 'egypt' }));
    await autoSave(makeMinimalSave({ turn: 14, gameId: 'game-b', gameTitle: 'Game B', civType: 'rome' }));

    const saves = await listSaves({ includeAutoSave: true });
    const gameA = saves.filter(save => save.kind === 'autosave' && save.gameId === 'game-a');
    const gameB = saves.filter(save => save.kind === 'autosave' && save.gameId === 'game-b');

    expect(gameA).toHaveLength(1);
    expect(gameB).toHaveLength(1);
    expect(fixtureValue(gameA[0]).gameTitle).toBe('Game A');
    expect(fixtureValue(gameB[0]).gameTitle).toBe('Game B');
  });

  it('groups loadable saves by game id, caps autosaves at five, and keeps manual saves visible (#1899)', async () => {
    await saveGame('slot-a-10', 'Manual Checkpoint', makeMinimalSave({ turn: 10, gameId: 'game-a', gameTitle: 'Daddy Alex', civType: 'rome' }));
    for (let turn = 12; turn <= 17; turn += 1) {
      await autoSave(makeMinimalSave({ turn, gameId: 'game-a', gameTitle: 'Daddy Alex', civType: 'rome' }));
    }
    await saveGame('slot-b', 'Manual B', makeMinimalSave({ turn: 3, gameId: 'game-b', gameTitle: 'Tiny Epic', civType: 'egypt' }));
    await saveGame('slot-c', 'Manual C', makeMinimalSave({ turn: 2, gameId: 'game-c', gameTitle: 'Daddy Alex', civType: 'rome' }));

    const groups = await listSaveEpics();

    expect(groups.map(group => group.gameId)).toEqual(['game-a', 'game-b', 'game-c']);
    expect(fixtureValue(groups[0]).title).toBe('Daddy Alex');
    expect(fixtureValue(groups[0]).latestTurn).toBe(17);
    // Five newest autosaves (17..13) plus the older manual checkpoint (10) all remain loadable.
    expect(fixtureValue(groups[0]).saves.map(save => save.turn)).toEqual([17, 16, 15, 14, 13, 10]);
    expect(fixtureValue(groups[0]).saves.some(save => save.id === 'slot-a-10')).toBe(true);
    expect(fixtureValue(fixtureValue(groups[1]).saves[0]).id).toBe('slot-b');
    expect(fixtureValue(groups[2]).title).toBe('Daddy Alex');
  });

  it('preserves the localStorage autosave backup when listing saves or continuing (#1899)', async () => {
    const state = createNewGame(undefined, 'preserve-backup-on-read', 'small');
    state.turn = 8;
    await autoSave(state);
    expect(localStorage.getItem('conquestoria-autosave')).not.toBeNull();

    await listSaves({ includeAutoSave: true });
    expect(JSON.parse(localStorage.getItem('conquestoria-autosave')!).turn).toBe(8);

    const continued = await loadMostRecentAutoSaveEntry();
    expect(continued?.state.turn).toBe(8);
    expect(JSON.parse(localStorage.getItem('conquestoria-autosave')!).turn).toBe(8);
  });

  it('hides orphan manual save metadata whose payload is missing (#1899)', async () => {
    await saveGame('slot-good', 'Good Save', createNewGame(undefined, 'good-manual', 'small'));
    dbState.set('meta:slot-orphan', {
      id: 'slot-orphan',
      name: 'Orphan Save',
      civType: 'rome',
      turn: 4,
      lastPlayed: '2026-04-08T12:00:00.000Z',
      kind: 'manual',
      gameMode: 'solo',
      gameId: 'orphan-game',
    });

    const manualOnly = await listSaves({ includeAutoSave: false });
    const withAuto = await listSaves({ includeAutoSave: true });

    expect(manualOnly.map(save => save.id)).toEqual(['slot-good']);
    expect(withAuto.map(save => save.id)).toEqual(['slot-good']);
  });

  it('deletes a single autosave entry by id without leaving it in the list', async () => {
    await autoSave(makeMinimalSave({ turn: 9, gameId: 'game-a', gameTitle: 'Game A', civType: 'egypt' }));
    await autoSave(makeMinimalSave({ turn: 10, gameId: 'game-a', gameTitle: 'Game A', civType: 'egypt' }));

    await deleteSaveEntry('autosave:game-a:10', 'autosave');
    const saves = await listSaves({ includeAutoSave: true });

    expect(saves.find(save => save.id === 'autosave:game-a:10')).toBeUndefined();
    expect(saves.find(save => save.id === 'autosave:game-a:9')).toBeDefined();
  });

  it('loads the newest autosave overall for continue', async () => {
    await autoSave(makeMinimalSave({ turn: 12, gameId: 'game-a', gameTitle: 'Game A', civType: 'egypt' }));
    await autoSave(makeMinimalSave({ turn: 42, gameId: 'game-b', gameTitle: 'Game B', civType: 'rome' }));

    const save = await loadMostRecentAutoSave();
    expect(save?.turn).toBe(42);
    expect(save?.gameId).toBe('game-b');
  });

  it('ignores the legacy autosave fallback once a real autosave exists', async () => {
    dbState.set('autosave', makeMinimalSave({ turn: 3, civType: 'egypt' }));

    await autoSave(makeMinimalSave({ turn: 9, gameId: 'game-a', gameTitle: 'Game A', civType: 'egypt' }));

    const saves = await listSaves({ includeAutoSave: true });

    expect(saves.find(save => save.id === 'autosave')).toBeUndefined();
    expect(dbState.has('autosave')).toBe(false);
  });

  it('does not resurrect the legacy autosave after deleting the last real autosave', async () => {
    dbState.set('autosave', makeMinimalSave({ turn: 3, civType: 'egypt' }));

    await autoSave(makeMinimalSave({ turn: 9, gameId: 'game-a', gameTitle: 'Game A', civType: 'egypt' }));

    await deleteSaveEntry('autosave:game-a:9', 'autosave');

    const saves = await listSaves({ includeAutoSave: true });
    const mostRecent = await loadMostRecentAutoSave();

    expect(saves.find(save => save.id === 'autosave')).toBeUndefined();
    expect(mostRecent).toBeUndefined();
  });

  it('keeps the legacy autosave visible when autosave metadata exists without a real payload', async () => {
    const legacyState = makeMinimalSave({ turn: 3, civType: 'egypt' });

    dbState.set('meta:autosave:game-a:9', {
      id: 'autosave:game-a:9',
      name: 'Autosave Turn 9',
      civType: 'egypt',
      turn: 9,
      lastPlayed: '2026-04-08T12:00:00.000Z',
      kind: 'autosave',
      gameMode: 'solo',
      gameId: 'game-a',
      gameTitle: 'Game A',
    });
    dbState.set('autosave', legacyState);

    const saves = await listSaves({ includeAutoSave: true });
    const continued = await loadMostRecentAutoSave();

    expect(saves.find(save => save.id === 'autosave')).toBeDefined();
    expect(continued?.turn).toBe(legacyState.turn);
    expect(dbState.has('meta:autosave:game-a:9')).toBe(false);
  });

  it('persists custom civilization definitions through settings save/load', async () => {
    const baseSettings = createDefaultSettings('small', (await loadSettings()) ?? {});
    await saveSettings({ ...baseSettings, customCivilizations: [customCiv] });
    const loaded = await loadSettings();
    expect(fixtureValue(loaded?.customCivilizations?.[0]).name).toBe(customCiv.name);
  });

  it('preserves same-name custom civilizations with distinct ids through settings save/load', async () => {
    const secondSunfolk: CustomCivDefinition = {
      ...customCiv,
      id: 'custom-sunfolk-2',
    };
    const baseSettings = createDefaultSettings('small', (await loadSettings()) ?? {});

    await saveSettings({ ...baseSettings, customCivilizations: [customCiv] });
    await saveSettings({
      ...baseSettings,
      customCivilizations: [customCiv, secondSunfolk],
    });

    const loaded = await loadSettings();

    expect(loaded?.customCivilizations).toEqual([customCiv, secondSunfolk]);
    expect(new Set(loaded?.customCivilizations?.map(def => def.id))).toEqual(
      new Set(['custom-sunfolk', 'custom-sunfolk-2']),
    );
  });

  it('retires the legacy autosave only after a loadable real autosave exists', async () => {
    dbState.set('autosave', makeMinimalSave({ turn: 3, civType: 'egypt' }));

    dbState.set('meta:autosave:game-a:9', {
      id: 'autosave:game-a:9',
      name: 'Autosave Turn 9',
      civType: 'egypt',
      turn: 9,
      lastPlayed: '2026-04-08T12:00:00.000Z',
      kind: 'autosave',
      gameMode: 'solo',
      gameId: 'game-a',
      gameTitle: 'Game A',
    });
    dbState.set('autosave:game-a:9', makeMinimalSave({ turn: 9, gameId: 'game-a', gameTitle: 'Game A', civType: 'egypt' }));

    const continued = await loadMostRecentAutoSave();

    expect(continued).toMatchObject({ gameId: 'game-a', turn: 9 });
    expect(dbState.has('autosave')).toBe(false);
  });

  it('#2455: rejects future-version or tampered envelopes without rewriting or retiring legacy fallback', async () => {
    const legacyState = createNewGame(undefined, 'preserve-legacy-fallback', 'small');
    dbState.set('autosave', legacyState);

    const futureState = createNewGame(undefined, 'future-autosave', 'small');
    const futureId = `autosave:${futureState.playthroughId}:9`;
    dbState.set(`meta:${futureId}`, {
      id: futureId,
      name: 'Autosave Turn 9',
      civType: 'egypt',
      turn: 9,
      lastPlayed: '2026-04-08T12:00:00.000Z',
      kind: 'autosave',
      gameMode: 'solo',
      gameId: futureState.playthroughId,
      gameTitle: futureState.gameTitle,
    });
    dbState.set(futureId, {
      ...wrapSaveEnvelope({ ...futureState, turn: 9 }),
      envelopeVersion: CURRENT_SAVE_ENVELOPE_VERSION + 1,
    });

    await expect(loadMostRecentAutoSave()).rejects.toBeInstanceOf(SaveEnvelopeError);
    // Legacy fallback stays untouched when the newer autosave cannot unwrap.
    expect(dbState.get('autosave')).toBe(legacyState);
  });

  it('#2455: corrupt legacy autosave and malformed meta entries do not break listing valid manual slots', async () => {
    await saveGame('slot-valid', 'Valid Save', createNewGame(undefined, 'valid-slot', 'small'));
    dbState.set('meta:corrupt-meta', { broken: true });
    dbState.set('autosave', { envelopeVersion: 1, checksum: 'bad', payload: { turn: 99 } });

    const saves = await listSaves({ includeAutoSave: true });
    expect(saves.map(s => s.id)).toEqual(['slot-valid']);
    expect((await loadGame('slot-valid'))?.turn).toBe(1);
  });

  it('persists council talk level through settings save/load', async () => {
    const settings = createDefaultSettings('small', { councilTalkLevel: 'chaos' });

    await saveSettings(settings);
    const loaded = await loadSettings();

    expect(loaded?.councilTalkLevel).toBe('chaos');
  });

  it('persists unit auto-explore state through save/load', async () => {
    const { state, unitId } = makeAutoExploreFixture({ safeFogNorth: true });

    await saveGame('slot-auto-explore', 'Automation Save', state);
    const loaded = await loadGame('slot-auto-explore');

    expect(fixtureValue(loaded?.units[unitId]).automation).toEqual(fixtureValue(state.units[unitId]).automation);
  });

  it('serializes concurrent saveSettings writes so an older write cannot overwrite a newer setting', async () => {
    const { dbPut } = await import('@/adapters/storage/db');
    const first = createDefaultSettings('small', { councilTalkLevel: 'quiet' });
    const second = createDefaultSettings('small', { councilTalkLevel: 'chaos' });
    let releaseFirst!: () => void;
    const putCalls: string[] = [];
    vi.mocked(dbPut).mockImplementationOnce(async (key, value) => {
      putCalls.push(`start:${(value as { councilTalkLevel?: string }).councilTalkLevel}`);
      await new Promise<void>(resolve => { releaseFirst = resolve; });
      dbState.set(key, value);
      putCalls.push(`end:${(value as { councilTalkLevel?: string }).councilTalkLevel}`);
    });
    vi.mocked(dbPut).mockImplementationOnce(async (key, value) => {
      putCalls.push(`start:${(value as { councilTalkLevel?: string }).councilTalkLevel}`);
      dbState.set(key, value);
      putCalls.push(`end:${(value as { councilTalkLevel?: string }).councilTalkLevel}`);
    });

    const p1 = saveSettings(first);
    const p2 = saveSettings(second);
    await vi.waitFor(() => expect(putCalls).toEqual(['start:quiet']));
    releaseFirst();
    await Promise.all([p1, p2]);

    expect(putCalls).toEqual(['start:quiet', 'end:quiet', 'start:chaos', 'end:chaos']);
    expect((await loadSettings())?.councilTalkLevel).toBe('chaos');
  });
});

// ─── migrateLegacyCoastalData ───────────────────────────────────────────────

function makeTileMigration(q: number, r: number, terrain = 'plains') {
  return {
    coord: { q, r },
    terrain: terrain as any,
    elevation: 'lowland',
    resource: null,
    improvement: 'none',
    owner: null,
    improvementTurnsLeft: 0,
    hasRiver: false,
    wonder: null,
  };
}

function makeCityMigration(id: string, overrides: Partial<City> = {}): City {
  return {
    id,
    name: id,
    owner: 'civ-1',
    position: { q: 5, r: 5 },
    population: 1,
    food: 0,
    foodNeeded: 15,
    buildings: [],
    productionQueue: [],
    productionProgress: 0,
    ownedTiles: [{ q: 5, r: 5 }],
    workedTiles: [],
    focus: 'balanced',
    grid: [],
    gridSize: 1,
    hp: 100,
    maturity: 'core',
    ...overrides,
  } as unknown as City;
}

function makeMigrationState(cities: City[], extraTiles: ReturnType<typeof makeTileMigration>[] = []): GameState {
  const baseTiles = [
    makeTileMigration(5, 5),
    makeTileMigration(6, 5),
    makeTileMigration(4, 5),
    makeTileMigration(5, 4),
    makeTileMigration(6, 4),
    makeTileMigration(4, 6),
    makeTileMigration(5, 6),
  ];
  const tileMap = Object.fromEntries(
    [...baseTiles, ...extraTiles].map(t => [hexKey(t.coord), t]),
  );
  return {
    turn: 1,
    era: 1,
    gameId: 'migration-test',
    currentPlayer: 'civ-1',
    gameOver: false,
    winner: null,
    map: {
      width: 20,
      height: 20,
      wrapsHorizontally: false,
      rivers: [],
      tiles: tileMap,
    } as GameMap,
    units: {},
    cities: Object.fromEntries(cities.map(c => [c.id, c])),
    civilizations: {},
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'welcome', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: true } as any,
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
  } as unknown as GameState;
}

describe('migrateLegacyCoastalData', () => {
  it('removes coastal-required ship from productionQueue of a non-coastal city', () => {
    const city = makeCityMigration('c1', { productionQueue: ['galley', 'warrior'] });
    const state = makeMigrationState([city]);
    const result = migrateLegacyCoastalData(state);
    expect(fixtureValue(result.cities['c1']).productionQueue).toEqual(['warrior']);
  });

  it('removes coastal-required dock from city.buildings of a non-coastal city', () => {
    const city = makeCityMigration('c1', { buildings: ['dock', 'barracks'] });
    const state = makeMigrationState([city]);
    const result = migrateLegacyCoastalData(state);
    expect(fixtureValue(result.cities['c1']).buildings).toEqual(['barracks']);
  });

  it('does not modify a genuinely coastal city', () => {
    const city = makeCityMigration('c1', { buildings: ['dock'], productionQueue: ['galley'] });
    const coastTile = makeTileMigration(6, 5, 'coast');
    const state = makeMigrationState([city], [coastTile]);
    const result = migrateLegacyCoastalData(state);
    expect(fixtureValue(result.cities['c1']).buildings).toEqual(['dock']);
    expect(fixtureValue(result.cities['c1']).productionQueue).toEqual(['galley']);
  });

  it('is idempotent — running twice produces the same result', () => {
    const city = makeCityMigration('c1', { productionQueue: ['galley', 'warrior'] });
    const state = makeMigrationState([city]);
    const once = migrateLegacyCoastalData(state);
    const twice = migrateLegacyCoastalData(once);
    expect(fixtureValue(twice.cities['c1']).productionQueue).toEqual(fixtureValue(once.cities['c1']).productionQueue);
  });

  it('returns state unchanged when no cities need migration', () => {
    const city = makeCityMigration('c1', { buildings: ['barracks'], productionQueue: ['warrior'] });
    const state = makeMigrationState([city]);
    const result = migrateLegacyCoastalData(state);
    expect(result).toBe(state);
  });
});

describe('#1807 — a Seize the Moment grant survives save/reload', () => {
  // The grant is two already-persisted fields (`seizeGrantedBy`, `movementPointsLeft`)
  // with a new optional `spent` member, so the shape change is additive and needs no
  // migration. What must still be proven (the #1807 review's save round-trip ask): the
  // grant a save carries is the grant the loaded game honours — an unspent grant spends
  // after reload, a spent one stays refused.
  it('an unspent grant reloads spendable', () => {
    const state = createNewGame('rome', 'seize-grant-roundtrip-unspent', 'small');
    state.units['granted-1'] = {
      ...createUnit('warrior', 'player', { q: 1, r: 0 }, { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 }),
      id: 'granted-1',
      hasActed: true,
      hasMoved: true,
      movementPointsLeft: 1,
      seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: state.turn },
    };
    owned(state.civilizations, 'player').units = [...fixtureValue(state.civilizations.player).units, 'granted-1'];

    const loaded = normalizeLoadedStateForTest(structuredClone(state));

    expect(loaded.units['granted-1']!.seizeGrantedBy).toMatchObject({ turn: state.turn });
    expect(canSpendUnitAction(loaded.units['granted-1']!, loaded.turn)).toBe(true);
  });

  it('a spent grant reloads refused — the reposition\'s one-shot write is load-canonical', () => {
    const state = createNewGame('rome', 'seize-grant-roundtrip-spent', 'small');
    state.units['granted-1'] = {
      ...createUnit('warrior', 'player', { q: 1, r: 0 }, { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 }),
      id: 'granted-1',
      hasActed: true,
      hasMoved: true,
      movementPointsLeft: 1,
      seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: state.turn, spent: true },
    };
    owned(state.civilizations, 'player').units = [...fixtureValue(state.civilizations.player).units, 'granted-1'];

    const loaded = normalizeLoadedStateForTest(structuredClone(state));

    expect(loaded.units['granted-1']!.seizeGrantedBy).toMatchObject({ turn: state.turn, spent: true });
    expect(canSpendUnitAction(loaded.units['granted-1']!, loaded.turn)).toBe(false);
    // The walking budget the marker's presence grants still reloads (movement money),
    // so the loaded unit can finish its reposition but never buy the attack.
    expect(getUnitMovementBudget(loaded.units['granted-1']!, loaded.turn)).toBe(1);
  });
});

describe('#1830 — autosave existence and listing checks use key lookups without deserializing GameState payloads', () => {
  beforeEach(() => {
    dbState.clear();
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('listSaves, hasAutoSave, and autoSave never call dbGet on autosave payload keys', async () => {
    const first = createNewGame(undefined, 'key-only-check', 'small');
    first.playthroughId = 'key-only-pt';
    first.turn = 3;
    await autoSave(first);

    const second = createNewGame(undefined, 'key-only-check', 'small');
    second.playthroughId = 'key-only-pt';
    second.turn = 4;
    await autoSave(second);

    // Seed an orphaned autosave meta (no payload key) to ensure pruning still works without dbGet on payloads.
    dbState.set('meta:autosave:orphan:1', {
      id: 'autosave:orphan:1',
      name: 'Autosave Turn 1',
      turn: 1,
      civName: 'Rome',
      timestamp: new Date().toISOString(),
      kind: 'autosave',
      gameId: 'orphan',
    });

    vi.mocked(dbGet).mockClear();

    const listed = await listSaves({ includeAutoSave: true });
    expect(listed.map(s => s.id)).toEqual(['autosave:key-only-pt:4', 'autosave:key-only-pt:3']);
    expect(dbState.has('meta:autosave:orphan:1')).toBe(false);

    expect(await hasAutoSave()).toBe(true);

    const third = createNewGame(undefined, 'key-only-check', 'small');
    third.playthroughId = 'key-only-pt';
    third.turn = 5;
    await autoSave(third);

    const autosavePayloadReads = vi.mocked(dbGet).mock.calls
      .map(([key]) => key)
      .filter(key => key.startsWith('autosave:'));
    expect(autosavePayloadReads).toEqual([]);
  });

  it('hasAutoSave returns false when only orphaned autosave metadata exists and true for legacy fallbacks', async () => {
    dbState.set('meta:autosave:orphan-only:1', {
      id: 'autosave:orphan-only:1',
      name: 'Autosave Turn 1',
      turn: 1,
      civName: 'Rome',
      timestamp: new Date().toISOString(),
      kind: 'autosave',
      gameId: 'orphan-only',
    });
    expect(await hasAutoSave()).toBe(false);

    localStorage.setItem('conquestoria-autosave', JSON.stringify({ turn: 2 }));
    expect(await hasAutoSave()).toBe(false);

    localStorage.setItem('conquestoria-autosave', JSON.stringify(makeMinimalSave({ turn: 2 })));
    expect(await hasAutoSave()).toBe(true);

    localStorage.removeItem('conquestoria-autosave');
    dbState.set('autosave', createNewGame(undefined, 'legacy-check', 'small'));
    expect(await hasAutoSave()).toBe(true);
  });
});

describe('autosave invariant journal (#1995)', () => {
  const JOURNAL_KEY = 'diagnostics:invariants';
  const PLAYER_TYPED = 'Private Player Text';

  /** A state with a unit missing from its owner's roster, carrying player-typed names that must never be recorded. */
  function desyncedState(seed: string): GameState {
    const state = createNewGame(undefined, seed, 'small');
    const template = Object.values(state.units).find(unit => unit.owner === state.currentPlayer)!;
    state.units['planted-unit'] = { ...template, id: 'planted-unit' };
    owned(state.civilizations, state.currentPlayer).name = PLAYER_TYPED;
    state.gameTitle = PLAYER_TYPED;
    return state;
  }

  beforeEach(() => {
    dbState.clear();
    (globalThis as typeof globalThis & { localStorage?: ReturnType<typeof makeLocalStorageMock> }).localStorage = makeLocalStorageMock();
  });

  it('records only invariant names, counts, the turn and the time', async () => {
    const entry = await recordAutosaveInvariantViolations(desyncedState('journal-privacy'), 1_700_000_000_000);

    expect(entry).not.toBeNull();
    expect(entry!.violations).toContainEqual({ invariant: 'unit-rosters', count: 1 });
    const stored = dbState.get(JOURNAL_KEY) as unknown[];
    expect(stored).toEqual([entry]);
    for (const recorded of stored) {
      expect(Object.keys(recorded as object).sort()).toEqual(['recordedAt', 'turn', 'violations']);
      for (const violation of (recorded as { violations: object[] }).violations) {
        expect(Object.keys(violation).sort()).toEqual(['count', 'invariant']);
      }
    }
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain('planted-unit');
    expect(serialized).not.toContain(PLAYER_TYPED);
  });

  it('writes nothing for a consistent state', async () => {
    expect(await recordAutosaveInvariantViolations(createNewGame(undefined, 'journal-clean', 'small'))).toBeNull();
    expect(dbState.has(JOURNAL_KEY)).toBe(false);
  });

  it(`keeps only the last ${INVARIANT_JOURNAL_LIMIT} entries`, async () => {
    const state = desyncedState('journal-cap');
    for (let i = 0; i < INVARIANT_JOURNAL_LIMIT + 5; i++) {
      await recordAutosaveInvariantViolations({ ...state, turn: i + 1 }, i);
    }
    const stored = dbState.get(JOURNAL_KEY) as Array<{ turn: number }>;
    expect(stored).toHaveLength(INVARIANT_JOURNAL_LIMIT);
    expect(stored[0]!.turn).toBe(6);
    expect(stored.at(-1)!.turn).toBe(INVARIANT_JOURNAL_LIMIT + 5);
  });

  it('an autosave of a broken state still saves, then journals it', async () => {
    const state = desyncedState('journal-autosave');

    await autoSave(state);

    expect((await loadMostRecentAutoSave())?.units['planted-unit']).toBeDefined();
    expect(dbState.get(JOURNAL_KEY)).toEqual([expect.objectContaining({ turn: state.turn })]);
  });

  it('an autosave still succeeds when the journal cannot be written', async () => {
    const state = desyncedState('journal-write-fails');
    const db = await import('@/adapters/storage/db');
    vi.mocked(db.dbPut).mockRejectedValueOnce(new Error('quota exceeded'));

    await expect(autoSave(state)).resolves.toBeUndefined();

    expect((await loadMostRecentAutoSave())?.units['planted-unit']).toBeDefined();
    expect(dbState.has(JOURNAL_KEY)).toBe(false);
  });

  it('reads an empty journal as no entries', async () => {
    expect(await readInvariantJournal()).toEqual([]);
    dbState.set(JOURNAL_KEY, 'not a list');
    expect(await readInvariantJournal()).toEqual([]);
  });

  it('reads back what autosaves recorded, oldest first', async () => {
    const state = desyncedState('journal-read');
    const first = await recordAutosaveInvariantViolations({ ...state, turn: 3 }, 1_000);
    const second = await recordAutosaveInvariantViolations({ ...state, turn: 4 }, 2_000);

    expect(await readInvariantJournal()).toEqual([first, second]);
  });

  it('passes only the documented fields through, dropping malformed or name-like content', async () => {
    dbState.set(JOURNAL_KEY, [
      {
        turn: 7,
        recordedAt: 5_000,
        cityName: PLAYER_TYPED,
        violations: [
          { invariant: 'unit-rosters', count: 2, problems: ['unit planted-unit is missing'] },
          { invariant: PLAYER_TYPED, count: 1 },
          { invariant: 'city-rosters', count: -1 },
        ],
      },
      { turn: 'eight', recordedAt: 6_000, violations: [{ invariant: 'unit-rosters', count: 1 }] },
      { turn: 9, recordedAt: 7_000, violations: [{ invariant: PLAYER_TYPED, count: 1 }] },
      null,
    ]);

    const entries = await readInvariantJournal();

    expect(entries).toEqual([{ turn: 7, recordedAt: 5_000, violations: [{ invariant: 'unit-rosters', count: 2 }] }]);
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(PLAYER_TYPED);
    expect(serialized).not.toContain('planted-unit');
  });

  it('clearing removes every entry and leaves saves alone', async () => {
    const state = desyncedState('journal-clear');
    await autoSave(state);
    expect(await readInvariantJournal()).toHaveLength(1);

    await clearInvariantJournal();

    expect(await readInvariantJournal()).toEqual([]);
    expect(dbState.has(JOURNAL_KEY)).toBe(false);
    expect((await loadMostRecentAutoSave())?.units['planted-unit']).toBeDefined();
  });

  it('re-checks keys inside saveWriteChain before pruning an autosave meta so a concurrent payload write is never deleted', async () => {
    const state = createNewGame(undefined, 'orphan-recheck', 'small');
    const autosaveId = `autosave:${state.playthroughId ?? state.gameId}:${state.turn}`;
    dbState.set(`meta:${autosaveId}`, {
      id: autosaveId,
      name: `Autosave Turn ${state.turn}`,
      civType: 'romans',
      turn: state.turn,
      lastPlayed: new Date().toISOString(),
      kind: 'autosave',
      gameMode: 'solo',
      gameId: state.playthroughId ?? state.gameId,
    });

    const db = await import('@/adapters/storage/db');
    let keysCalls = 0;
    const origGetAllKeys = vi.mocked(db.dbGetAllKeys).getMockImplementation()!;
    vi.mocked(db.dbGetAllKeys).mockImplementation(async () => {
      keysCalls += 1;
      // On the initial read snapshot, payload is absent; before the serialized prune re-checks, a write commits it.
      if (keysCalls === 3) {
        dbState.set(autosaveId, state);
      }
      return origGetAllKeys();
    });

    try {
      await listSaves({ includeAutoSave: true });
      expect(dbState.has(`meta:${autosaveId}`)).toBe(true);
      expect(dbState.has(autosaveId)).toBe(true);
    } finally {
      vi.mocked(db.dbGetAllKeys).mockImplementation(origGetAllKeys);
    }
  });
});
