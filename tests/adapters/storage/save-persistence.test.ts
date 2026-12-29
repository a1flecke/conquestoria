import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { simTimeout } from '../../helpers/sim-timeout';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { resolveCivDefinition } from '@/domain/civs/civ-registry.queries';
import { owned, ownedDiplomacy, ownedFirst } from '../../helpers/owned-state';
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

import { migrateLegacyNamingState, normalizeLoadedState as normalizeLoadedStateForTest } from '@/engine/persistence/save-state-normalization';
import { loadGame, saveGame } from '../../helpers/saves';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import type { CustomCivDefinition, GameState, MinorCivRelationshipStatus } from '@/core/types';
import type { CommerceMarketState } from '@/core/types/commerce';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { CURRENT_SAVE_SCHEMA_VERSION } from '@/engine/persistence/save-migrations';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

// --- Minimal in-memory localStorage mock ---
function makeLocalStorageMock() {
  const store: Record<string, string> = {};
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = value; },
    removeItem: (key: string) => { delete store[key]; },
    clear: () => { for (const k in store) delete store[k]; },
  };
}

const LOCALSTORAGE_AUTOSAVE_KEY = 'conquestoria-autosave';
const customCiv: CustomCivDefinition = {
  id: 'custom-sunfolk',
  name: 'Sunfolk',
  color: '#d9a441',
  leaderName: 'Aurelia',
  cityNames: ['Solara', 'Embergate', 'Sunspire', 'Goldmere', 'Dawnwatch', 'Auric'],
  primaryTrait: 'scholarly',
  temperamentTraits: ['diplomatic', 'trader'],
};

describe('save persistence (#38)', () => {
  let ls: ReturnType<typeof makeLocalStorageMock>;

  beforeEach(() => {
    ls = makeLocalStorageMock();
    dbState.clear();
  });

  it('stores and retrieves a save', () => {
    const state = { turn: 5, currentPlayer: 'player' };
    ls.setItem(LOCALSTORAGE_AUTOSAVE_KEY, JSON.stringify(state));
    const raw = ls.getItem(LOCALSTORAGE_AUTOSAVE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!);
    expect(parsed.turn).toBe(5);
    expect(parsed.currentPlayer).toBe('player');
  });

  it('deleteAutoSave removes the entry', () => {
    ls.setItem(LOCALSTORAGE_AUTOSAVE_KEY, JSON.stringify({ turn: 3 }));
    ls.removeItem(LOCALSTORAGE_AUTOSAVE_KEY);
    expect(ls.getItem(LOCALSTORAGE_AUTOSAVE_KEY)).toBeNull();
  });

  it('hasAutoSave is false when store is empty', () => {
    expect(ls.getItem(LOCALSTORAGE_AUTOSAVE_KEY)).toBeNull();
  });

  it('hasAutoSave is true after saving', () => {
    ls.setItem(LOCALSTORAGE_AUTOSAVE_KEY, JSON.stringify({ turn: 1 }));
    expect(ls.getItem(LOCALSTORAGE_AUTOSAVE_KEY)).not.toBeNull();
  });

  it('fallback load returns parsed state from localStorage', () => {
    const state = { turn: 7, era: 2, currentPlayer: 'p1' };
    ls.setItem(LOCALSTORAGE_AUTOSAVE_KEY, JSON.stringify(state));
    const raw = ls.getItem(LOCALSTORAGE_AUTOSAVE_KEY);
    const loaded = raw ? JSON.parse(raw) : undefined;
    expect(loaded?.turn).toBe(7);
    expect(loaded?.era).toBe(2);
  });

  it('fallback returns undefined when key missing', () => {
    const raw = ls.getItem(LOCALSTORAGE_AUTOSAVE_KEY);
    const loaded = raw ? JSON.parse(raw) : undefined;
    expect(loaded).toBeUndefined();
  });

  it('round-trips breakaway metadata through JSON serialization', () => {
    const state = {
      turn: 61,
      civilizations: {
        'breakaway-city-1': {
          breakaway: {
            originOwnerId: 'player',
            originCityId: 'city-1',
            startedTurn: 11,
            establishesOnTurn: 61,
            status: 'established',
          },
        },
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.civilizations['breakaway-city-1'].breakaway.status).toBe('established');
  });

  it('round-trips legendary wonder projects through JSON serialization', () => {
    const state = {
      legendaryWonderProjects: {
        'oracle-of-delphi': {
          wonderId: 'oracle-of-delphi',
          ownerId: 'player',
          cityId: 'city-1',
          phase: 'ready_to_build',
          investedProduction: 120,
          transferableProduction: 30,
          questSteps: [
            { id: 'discover-natural-wonder', description: 'Discover a natural wonder', completed: true },
            { id: 'complete-pilgrimage-route', description: 'Complete a pilgrimage route', completed: true },
          ],
        },
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.legendaryWonderProjects['oracle-of-delphi'].phase).toBe('ready_to_build');
    expect(roundTrip.legendaryWonderProjects['oracle-of-delphi'].transferableProduction).toBe(30);
  });

  it('round-trips completed legendary wonder state through JSON serialization', () => {
    const state = {
      completedLegendaryWonders: {
        'oracle-of-delphi': {
          ownerId: 'player',
          cityId: 'city-1',
          turnCompleted: 40,
        },
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.completedLegendaryWonders['oracle-of-delphi'].ownerId).toBe('player');
    expect(roundTrip.completedLegendaryWonders['oracle-of-delphi'].turnCompleted).toBe(40);
  });

  it('round-trips compact economy status through JSON serialization', () => {
    const state = {
      economyStatusByCiv: {
        player: {
          turn: 9,
          grossGoldIncome: 4,
          buildingMaintenance: 1,
          unitMaintenance: 3,
          netGoldPerTurn: 0,
          unpaidMaintenance: 0,
          strainLevel: 'none',
        },
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.economyStatusByCiv.player).toEqual(state.economyStatusByCiv.player);
  });

  it('round-trips occupied city state through save and load', async () => {
    const state = createNewGame(undefined, 'occupied-save', 'small');
    state.cities.athens = {
      ...foundCity('player', { q: 1, r: 0 }, state.map, mkC()),
      id: 'athens',
      name: 'Athens',
      owner: 'player',
      position: { q: 1, r: 0 },
      occupation: { originalOwnerId: 'ai-1', turnsRemaining: 6 },
    };
    owned(state.civilizations, 'player').cities = ['athens'];

    await saveGame('slot-occupied-city', 'Occupied City', state);
    const loaded = await loadGame('slot-occupied-city');

    expect(fixtureValue(loaded?.cities.athens).occupation).toEqual(state.cities.athens.occupation);
  });

  it('round-trips pending diplomacy requests through save and load', async () => {
    const state = createNewGame(undefined, 'pending-peace-save', 'small');
    state.pendingDiplomacyRequests = [
      { id: 'req-1', type: 'peace', fromCivId: 'ai-1', toCivId: 'player', turnIssued: state.turn },
    ];

    await saveGame('slot-pending-peace', 'Pending Peace', state);
    const loaded = await loadGame('slot-pending-peace');

    expect(loaded?.pendingDiplomacyRequests).toEqual(state.pendingDiplomacyRequests);
  });

  it('preserves legacy tile owner as holder when normalizing ambiguous territory', async () => {
    const state = createNewGame(undefined, 'legacy-territory-holder');
    const city = {
      ...foundCity('player', { q: 10, r: 10 }, state.map, mkC()),
      id: 'legacy-city',
      position: { q: 10, r: 10 },
    };
    state.cities = { [city.id]: city };
    owned(state.civilizations, 'player').cities = [city.id];
    const coord = { q: city.position.q + 1, r: city.position.r };
    const key = hexKey(coord);
    owned(state, 'map').tiles[key] = { ...draftOf(fixtureValue(state.map.tiles[key])), terrain: 'grassland', owner: 'ai-1' };
    state.cities[city.id] = { ...city, ownedTiles: [...city.ownedTiles, coord], workedTiles: [coord] };

    const normalized = normalizeLoadedStateForTest(state);

    expect(fixtureValue(normalized.map.tiles[key]).owner).toBe('ai-1');
    expect(fixtureValue(normalized.cities[city.id]).workedTiles).not.toContainEqual(coord);
  });

  it('normalizes older saves without pending diplomacy requests', async () => {
    const state = createNewGame(undefined, 'legacy-pending-peace-save', 'small');
    delete (state as Partial<WorkingState>).pendingDiplomacyRequests;

    await saveGame('slot-legacy-pending-peace', 'Legacy Pending Peace', state);
    const loaded = await loadGame('slot-legacy-pending-peace');

    expect(loaded?.pendingDiplomacyRequests).toEqual([]);
  });

  it('round-trips an accepted border-withdrawal promise through save and load (#1766)', async () => {
    const state = createNewGame(undefined, 'border-promise-save', 'small');
    state.borderConfrontations = [{
      id: 'withdrawal:player:ai-1:5',
      hostCivId: 'player',
      intruderCivId: 'ai-1',
      issuedTurn: 5,
      deadlineTurn: 10,
      status: 'promised',
    }];

    await saveGame('slot-border-promise', 'Border Promise', state);
    const loaded = await loadGame('slot-border-promise');

    expect(loaded?.borderConfrontations).toEqual(state.borderConfrontations);
  });

  it('loads a pre-#1766 save with no confrontation history', async () => {
    const state = createNewGame(undefined, 'legacy-border-save', 'small');
    delete (state as Partial<WorkingState>).borderConfrontations;

    await saveGame('slot-legacy-border', 'Legacy Border', state);
    const loaded = await loadGame('slot-legacy-border');

    expect(loaded?.borderConfrontations).toBeUndefined();
  });

  it('keeps an absent legacy minor-civ notification history empty', () => {
    const state = createNewGame(undefined, 'legacy-minor-chain-maps', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    ownedDiplomacy(minorCiv).relationships.player = 35;
    delete (fixtureValue(minorCiv as Partial<typeof minorCiv>)).chainStatusByCiv;
    delete (fixtureValue(minorCiv as Partial<typeof minorCiv>)).questCooldownUntilByCiv;
    delete (fixtureValue(minorCiv as Partial<typeof minorCiv>)).lastNotifiedStatusByCiv;

    const loaded = normalizeLoadedStateForTest(state);
    const normalized = loaded.minorCivs[minorCiv.id];

    expect(fixtureValue(normalized).chainStatusByCiv).toEqual({});
    expect(fixtureValue(normalized).questCooldownUntilByCiv).toEqual({});
    expect(fixtureValue(normalized).lastNotifiedStatusByCiv).toEqual({});
  });

  it('grants the fuel startup allowance once on load and never refreshes it', () => {
    const state = createNewGame(undefined, 'fuel-startup', 'small');
    const civ = owned(state.civilizations, state.currentPlayer);
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
    city.buildings = [...city.buildings, 'factory'];
    state.cities[city.id] = city;
    civ.cities = [city.id];
    state.saveSchemaVersion = CURRENT_SAVE_SCHEMA_VERSION - 1;
    const first = normalizeLoadedStateForTest(state);
    const coal = 'resource:coal';
    expect(first.materialReservesByCiv?.[state.currentPlayer]?.balances[coal]?.imported).toBe(10);
    expect(first.fuelStartupGrantedByCiv?.[state.currentPlayer]).toBe(true);
    const second = normalizeLoadedStateForTest(first);
    expect(second.materialReservesByCiv?.[state.currentPlayer]?.balances[coal]?.imported).toBe(10);
  });

  it('round-trips good-keyed policies, the offer snapshot, cursor and procurement policy', () => {
    const state = createNewGame(undefined, 'market-round-trip', 'small');
    const buyer = Object.keys(state.civilizations).find(id => id !== state.currentPlayer)!;
    state.commercePermissions = {
      resourceExportGrants: [],
      routeAllowances: [],
      resourcePolicies: [{
        civId: state.currentPlayer,
        goodId: 'resource:coal',
        protectedReserve: 12,
        partnerCivIds: [buyer],
        tariffPerUnit: 2,
        tariffRecipientCivId: state.currentPlayer,
      }],
    };
    const market: CommerceMarketState = {
      turn: state.turn,
      offers: [{
        offerId: `${state.currentPlayer}:resource:coal`,
        supplierCivId: state.currentPlayer,
        goodId: 'resource:coal',
        turn: state.turn,
        band: 'tight',
        unitPrice: 9,
        available: 8,
        tariffPerUnit: 2,
        tariffRecipientCivId: state.currentPlayer,
        eligibleBuyerCivIds: [buyer],
      }],
      serviceCursorByOffer: { [`${state.currentPlayer}:resource:coal`]: 0 },
      servedByOffer: {},
      procurementByCiv: { [buyer]: { maxUnitPrice: 11, treasuryFloor: 5 } },
    };
    state.commerceMarket = market;
    state.luxuryServiceByCiv = {
      [state.currentPlayer]: {
        coverageByGood: {
          'resource:spices': {
            goodId: 'resource:spices',
            expiresOnTurn: state.turn + 4,
            supplierCivIds: [buyer],
          },
        },
      },
    };
    const fromCityId = state.civilizations[state.currentPlayer]!.cities[0]!;
    const toCityId = state.civilizations[buyer]!.cities[0]!;
    state.marketplace = {
      ...state.marketplace!,
      tradeRoutes: [{
        id: 'route-round-trip',
        fromCityId,
        toCityId,
        goldPerTrip: 10,
        turnsPerTrip: 1,
        procurement: { orders: [{ goodId: 'resource:iron', targetQuantity: 6, maxUnitPrice: 9 }] },
        manifest: {
          ownerCivId: state.currentPlayer,
          routeId: 'route-round-trip',
          carrierUnitId: 'carrier-round-trip',
          destinationCityId: fromCityId,
          purchaseTurn: state.turn,
          items: [{
            claimId: 'claim-round-trip',
            goodId: 'resource:iron',
            quantity: 6,
            unitPrice: 9,
            paid: 54,
            sellerCivId: buyer,
            serviceTurns: 4,
          }],
        },
      }],
    };

    const saveFile = serializeSaveFile(state);
    const parsed = parseSaveFile(saveFile);
    if (parsed.status !== 'success') throw new Error(parsed.message);
    expect(parsed.state.commercePermissions?.resourcePolicies).toEqual(state.commercePermissions.resourcePolicies);
    expect(parsed.state.commerceMarket).toEqual(market);
    expect(parsed.state.luxuryServiceByCiv).toEqual(state.luxuryServiceByCiv);
    expect(parsed.state.marketplace?.tradeRoutes[0]).toEqual(state.marketplace.tradeRoutes[0]);
  });

  const minorCivNotificationHistories: Array<[string, Record<string, MinorCivRelationshipStatus>]> = [
    ['empty', {}],
    ['one entry', { player: 'friendly' }],
    ['multiple entries', { player: 'friendly', 'ai-1': 'hostile' }],
  ];

  it.each(minorCivNotificationHistories)(
    'preserves %s minor-civ notification history without synthesis',
    (_label, history) => {
      const state = createNewGame(undefined, `minor-civ-history-${_label}`, 'small');
      const minorCiv = ownedFirst(state.minorCivs);
      minorCiv.lastNotifiedStatusByCiv = { ...history };
      const saveFile = serializeSaveFile(state);

      const normalized = normalizeLoadedStateForTest(state);
      expect(normalized.minorCivs[minorCiv.id]!.lastNotifiedStatusByCiv).toEqual(history);

      const parsed = parseSaveFile(saveFile);
      if (parsed.status !== 'success') throw new Error(parsed.message);
      const reloaded = normalizeLoadedStateForTest(parsed.state);
      expect(reloaded.minorCivs[minorCiv.id]!.lastNotifiedStatusByCiv).toEqual(history);
    },
  );

  it('repairs malformed and eliminated-civ notification history without synthesizing a replacement', () => {
    const state = createNewGame(undefined, 'minor-civ-history-repair', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const eliminatedCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    owned(state.civilizations, eliminatedCivId).isEliminated = true;
    minorCiv.lastNotifiedStatusByCiv = {
      player: 'friendly',
      [eliminatedCivId]: 'hostile',
      missing: 'neutral',
      malformed: 'not-a-status' as never,
    };

    const normalized = normalizeLoadedStateForTest(state);

    expect(normalized.minorCivs[minorCiv.id]!.lastNotifiedStatusByCiv).toEqual({ player: 'friendly' });
  });

  it('does not add minor-civ notification history while saving and loading', async () => {
    const state = createNewGame(undefined, 'minor-civ-history-store-round-trip', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.lastNotifiedStatusByCiv = {};

    await saveGame('minor-civ-history-store', 'Minor civ history', state);
    const loaded = await loadGame('minor-civ-history-store');

    expect(loaded?.minorCivs[minorCiv.id]!.lastNotifiedStatusByCiv).toEqual({});
  });

  it('normalizes legacy minor-civ coalition fields for solo saves', () => {
    const state = createNewGame(undefined, 'legacy-minor-coalition-solo', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    delete (minorCiv as any).regionalGrievanceByCiv;
    delete (state as any).minorCivCoalitions;
    delete (state as any).minorCivRegionalCooldowns;

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).regionalGrievanceByCiv).toEqual({});
    expect(loaded.minorCivCoalitions).toEqual({});
    expect(loaded.minorCivRegionalCooldowns).toEqual({});
  });

  it('drops malformed coalition records while preserving hot-seat pending events', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
      ],
    }, 'legacy-minor-coalition-hotseat');
    const minorCiv = Object.values(state.minorCivs)[0];
    const grievance = {
      targetCivId: 'player-1',
      pressure: 55,
      status: 'mobilizing',
      lastUpdatedTurn: state.turn,
      lastConquestTurn: state.turn - 1,
      decayBlockedUntilTurn: state.turn + 4,
      causes: [{
        type: 'minor-civ-conquest',
        turn: state.turn - 1,
        minorCivId: fixtureValue(minorCiv).id,
        distance: 4,
        pressure: 35,
      }],
    };
    (minorCiv as any).regionalGrievanceByCiv = { 'player-1': grievance };
    (state as any).minorCivCoalitions = {
      invalid: {
        id: 'invalid',
        targetCivId: 'player-1',
        memberIds: ['missing-minor-civ'],
        status: 'active',
        createdTurn: state.turn,
        updatedTurn: state.turn,
        cooldownUntilTurn: state.turn + 18,
      },
    };
    (state as any).minorCivRegionalCooldowns = {
      invalid: { targetCivId: 'player-1', memberIds: ['missing-minor-civ'], cooldownUntil: state.turn + 12 },
    };
    state.pendingEvents = {
      'player-1': [{
        type: 'minor-civ:coalition-status',
        minorCivId: fixtureValue(minorCiv).id,
        targetCivId: 'player-1',
        status: 'mobilizing',
      } as any],
    };

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).regionalGrievanceByCiv?.['player-1']).toEqual(grievance);
    expect(loaded.minorCivCoalitions).toEqual({});
    expect(loaded.minorCivRegionalCooldowns).toEqual({});
    expect(loaded.pendingEvents?.['player-1']?.[0]).toMatchObject({
      type: 'minor-civ:coalition-status',
      minorCivId: fixtureValue(minorCiv).id,
      targetCivId: 'player-1',
      status: 'mobilizing',
    });
  });

  it('normalizes missing hidden minor-civ economy state after coalition state', () => {
    const state = createNewGame(undefined, 'minor-economy-legacy', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    delete (minorCiv as any).economy;
    fixtureValue(minorCiv).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 55,
        status: 'mobilizing',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).economy).toMatchObject({
      policy: 'balanced',
      posture: 'settled',
      lastProcessedTurn: Math.max(0, state.turn - 1),
    });
    expect(fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).regionalGrievanceByCiv?.player).toMatchObject({
      pressure: 55,
      status: 'mobilizing',
    });
  });

  it('drops dead legacy mobilizationProgress/conscription fields from an old grievance save without erroring (#951)', () => {
    const state = createNewGame(undefined, 'minor-economy-dead-mobilization-fields', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    (minorCiv as any).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 55,
        status: 'mobilizing',
        lastUpdatedTurn: state.turn,
        causes: [],
        mobilizationProgress: 12,
        lastMobilizedTurn: state.turn - 2,
        conscriptCooldownUntilTurn: state.turn + 5,
        recoveryStrainedUntilTurn: state.turn + 3,
      },
    };

    const loaded = normalizeLoadedStateForTest(state);
    const grievance = fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).regionalGrievanceByCiv?.player;

    expect(grievance).toMatchObject({ pressure: 55, status: 'mobilizing' });
    expect(grievance).not.toHaveProperty('mobilizationProgress');
    expect(grievance).not.toHaveProperty('lastMobilizedTurn');
    expect(grievance).not.toHaveProperty('conscriptCooldownUntilTurn');
    expect(grievance).not.toHaveProperty('recoveryStrainedUntilTurn');
  });

  it('round-trips an in-progress levy cooldown and recovery window on the economy state (#951)', () => {
    const state = createNewGame(undefined, 'minor-economy-levy-roundtrip', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.economy = {
      policy: 'recovery',
      posture: 'recovering',
      lastProcessedTurn: state.turn,
      levyCooldownUntilTurn: state.turn + 8,
      localRecoveryUntilTurn: state.turn + 4,
    };

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[minorCiv.id]).economy).toMatchObject({
      levyCooldownUntilTurn: state.turn + 8,
      localRecoveryUntilTurn: state.turn + 4,
    });
  });

  it('drops malformed pending minor-civ economy spawns without creating units on load', () => {
    const state = createNewGame(undefined, 'minor-economy-bad-pending', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const unitCountBefore = Object.keys(state.units).length;
    (minorCiv as any).economy = {
      policy: 'balanced',
      posture: 'settled',
      lastProcessedTurn: state.turn,
      pendingUnitSpawn: { unitType: 'settler', completedTurn: 'bad', attempts: -1 },
    };

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).economy?.pendingUnitSpawn).toBeUndefined();
    expect(Object.keys(loaded.units)).toHaveLength(unitCountBefore);
  });

  it('drops valid-looking pending minor-civ economy spawns for unsafe unit types', () => {
    const state = createNewGame(undefined, 'minor-economy-unsafe-pending', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    (minorCiv as any).economy = {
      policy: 'balanced',
      posture: 'settled',
      lastProcessedTurn: state.turn,
      pendingUnitSpawn: { unitType: 'settler', completedTurn: state.turn, attempts: 1 },
    };

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).economy?.pendingUnitSpawn).toBeUndefined();
  });

  it('removes malformed chain metadata without changing treasury or relationship', () => {
    const state = createNewGame(undefined, 'invalid-minor-chain-save', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const beforeGold = fixtureValue(state.civilizations.player).gold;
    const beforeRelationship = fixtureValue(minorCiv).diplomacy.relationships.player;
    fixtureValue(minorCiv).activeQuests.player = {
      id: 'quest-91',
      type: 'gift_gold',
      description: 'Invalid partial chain quest',
      target: { type: 'gift_gold', amount: 25 },
      reward: { relationshipBonus: 15 },
      progress: 0,
      status: 'active',
      turnIssued: state.turn,
      expiresOnTurn: state.turn + 20,
      chainId: 'missing-chain',
      stepIndex: 1,
    };

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).activeQuests.player).toBeUndefined();
    expect(fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).questCooldownUntilByCiv.player).toBe(state.turn + 3);
    expect(fixtureValue(loaded.civilizations.player).gold).toBe(beforeGold);
    expect(fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).diplomacy.relationships.player).toBe(beforeRelationship);
  });

  it('rejects chain statuses with fields from a different lifecycle state', () => {
    const state = createNewGame(undefined, 'invalid-minor-chain-status-save', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.chainStatusByCiv.player = {
      chainId: 'trade-partnership',
      status: 'pending',
      statusTurn: state.turn,
      pendingStepIndex: 1,
      pendingExpiresOnTurn: state.turn + 10,
      earnedTurn: state.turn,
    } as any;

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[minorCiv.id]).chainStatusByCiv.player).toBeUndefined();
  });

  it('rejects malformed non-object chain statuses', () => {
    const state = createNewGame(undefined, 'invalid-minor-chain-status-object', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.chainStatusByCiv.player = null as any;

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[minorCiv.id]).chainStatusByCiv.player).toBeUndefined();
  });

  it('rejects normal quests whose target discriminator disagrees with the quest type', () => {
    const state = createNewGame(undefined, 'invalid-normal-quest-target', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.activeQuests.player = {
      id: 'quest-invalid-normal', type: 'gift_gold', description: 'Mismatched target',
      target: { type: 'trade_route', minorCivId: minorCiv.id }, reward: { relationshipBonus: 10 },
      progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
    } as any;

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[minorCiv.id]).activeQuests.player).toBeUndefined();
  });

  it('rejects chain state belonging to a different minor-civ archetype', () => {
    const state = createNewGame(undefined, 'invalid-cross-archetype-chain', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.definitionId = 'sparta';
    minorCiv.chainStatusByCiv.player = {
      chainId: 'trade-partnership', status: 'allied', statusTurn: state.turn, earnedTurn: state.turn,
    };

    const loaded = normalizeLoadedStateForTest(state);

    expect(fixtureValue(loaded.minorCivs[minorCiv.id]).chainStatusByCiv.player).toBeUndefined();
  });

  it('hydrates remembered camp positions in legacy active quests', () => {
    const state = createNewGame(undefined, 'legacy-camp-quest-position', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const camp = Object.values(state.barbarianCamps)[0];
    if (!camp) throw new Error('Expected a generated barbarian camp');
    fixtureValue(minorCiv).activeQuests.player = {
      id: 'quest-legacy-camp', type: 'destroy_camp', description: 'Destroy the camp',
      target: { type: 'destroy_camp', campId: camp.id } as any, reward: { relationshipBonus: 10 },
      progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
    };

    const loaded = normalizeLoadedStateForTest(state);
    const target = fixtureValue(loaded.minorCivs[fixtureValue(minorCiv).id]).activeQuests.player?.target;

    expect(target).toMatchObject({ type: 'destroy_camp', campId: camp.id, position: camp.position });
  });

  it('strips grid and gridSize from legacy saves on load', async () => {
    const state = createNewGame('rome', 'legacy-city-grid-strip-seed');
    const city = Object.values(state.cities)[0];
    const legacyCity = city as any;
    legacyCity.grid = Array.from({ length: 5 }, () => Array.from({ length: 5 }, () => null));
    legacyCity.gridSize = 5;

    await saveGame('slot-legacy-grid-strip', 'Legacy Grid Strip', state);
    const loaded = await loadGame('slot-legacy-grid-strip');

    const loadedCity = Object.values(loaded!.cities)[0] as any;
    expect(loadedCity.grid).toBeUndefined();
    expect(loadedCity.gridSize).toBeUndefined();
    expect(loadedCity.buildings).toBeDefined();
  });

  it('round-trips legendary wonder history through JSON serialization', () => {
    const state = {
      legendaryWonderHistory: {
        destroyedStrongholds: [
          {
            civId: 'player',
            campId: 'camp-7',
            position: { q: 4, r: -2 },
            turn: 33,
          },
        ],
        networkPlanResolutions: [
          { civId: 'player', planId: 'network-plan-3', definitionId: 'research-mesh', cityId: 'city-7', stable: true, turn: 34 },
        ],
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.legendaryWonderHistory.destroyedStrongholds).toContainEqual({
      civId: 'player',
      campId: 'camp-7',
      position: { q: 4, r: -2 },
      turn: 33,
    });
    expect(roundTrip.legendaryWonderHistory.networkPlanResolutions).toContainEqual({
      civId: 'player', planId: 'network-plan-3', definitionId: 'research-mesh', cityId: 'city-7', stable: true, turn: 34,
    });
  });

  it('round-trips legendary wonder discovery history through JSON serialization', () => {
    const state = {
      legendaryWonderHistory: {
        destroyedStrongholds: [],
        discoveredSites: [
          { civId: 'player', siteId: 'great-barrier-reef', siteType: 'natural-wonder', position: { q: 8, r: 2 }, turn: 12 },
          { civId: 'player', siteId: 'village-3', siteType: 'tribal-village', position: { q: 5, r: 1 }, turn: 15 },
        ],
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.legendaryWonderHistory.discoveredSites).toHaveLength(2);
    expect(roundTrip.legendaryWonderHistory.discoveredSites[0].siteType).toBe('natural-wonder');
  });

  it('round-trips legendary wonder intel through JSON serialization', () => {
    const state = {
      legendaryWonderIntel: {
        observer: [
          {
            projectKey: 'oracle-of-delphi:rival:city-rival',
            wonderId: 'oracle-of-delphi',
            civId: 'rival',
            civName: 'Rival',
            cityId: 'city-rival',
            cityName: 'Rival Harbor',
            revealedTurn: 41,
            intelLevel: 'started',
          },
        ],
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.legendaryWonderIntel.observer[0]).toEqual({
      projectKey: 'oracle-of-delphi:rival:city-rival',
      wonderId: 'oracle-of-delphi',
      civId: 'rival',
      civName: 'Rival',
      cityId: 'city-rival',
      cityName: 'Rival Harbor',
      revealedTurn: 41,
      intelLevel: 'started',
    });
  });

  it('round-trips completed legendary wonder intel through JSON serialization', () => {
    const state = {
      legendaryWonderIntel: {
        observer: [
          {
            kind: 'completed',
            eventId: 'completed:oracle-of-delphi:rival:58',
            wonderId: 'oracle-of-delphi',
            civId: 'rival',
            civName: 'Rival',
            completionTurn: 58,
            learnedTurn: 58,
          },
        ],
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.legendaryWonderIntel.observer[0]).toEqual({
      kind: 'completed',
      eventId: 'completed:oracle-of-delphi:rival:58',
      wonderId: 'oracle-of-delphi',
      civId: 'rival',
      civName: 'Rival',
      completionTurn: 58,
      learnedTurn: 58,
    });
  });

  it('keeps legacy started legendary wonder intel serializable', () => {
    const state = {
      legendaryWonderIntel: {
        observer: [
          {
            projectKey: 'oracle-of-delphi:rival:city-rival',
            wonderId: 'oracle-of-delphi',
            civId: 'rival',
            civName: 'Rival',
            cityId: 'city-rival',
            cityName: 'Rival Harbor',
            revealedTurn: 41,
            intelLevel: 'started',
          },
        ],
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.legendaryWonderIntel.observer[0].intelLevel).toBe('started');
    expect(roundTrip.legendaryWonderIntel.observer[0].cityName).toBe('Rival Harbor');
  });

  it('round-trips campaign identity through JSON serialization', () => {
    const state = {
      gameId: 'game-123',
      gameTitle: 'Rise of the Nile',
      turn: 12,
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.gameId).toBe('game-123');
    expect(roundTrip.gameTitle).toBe('Rise of the Nile');
  });

  it('round-trips artisan settings and Stage 5 espionage state through JSON serialization', () => {
    const state = {
      settings: {
        advisorsEnabled: {
          artisan: true,
        },
        councilTalkLevel: 'normal',
      },
      espionage: {
        player: {
          spies: {
            'spy-1': {
              id: 'spy-1',
              owner: 'player',
              name: 'Agent Echo',
              status: 'idle',
              feedsFalseIntel: false,
            },
          },
        },
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.settings.advisorsEnabled.artisan).toBe(true);
    expect(roundTrip.espionage.player.spies['spy-1'].name).toBe('Agent Echo');
  });

  it('round-trips council memory through JSON serialization', () => {
    const state = {
      councilMemory: {
        player: {
          entries: [
            {
              key: 'watch-rival-harbor',
              advisor: 'spymaster',
              kind: 'watch-rival-city',
              turn: 41,
              subjects: {
                civId: 'ai-1',
                cityId: 'city-rival',
              },
              outcome: 'pending',
            },
          ],
          eraCallbackCount: 1,
          callbackEra: 2,
        },
      },
    };

    const roundTrip = JSON.parse(JSON.stringify(state));

    expect(roundTrip.councilMemory.player.entries[0].subjects.cityId).toBe('city-rival');
    expect(roundTrip.councilMemory.player.eraCallbackCount).toBe(1);
  });

  it('round-trips a custom civ campaign through saveGame/loadGame and still resolves the selected civ after load', async () => {
    const state = createNewGame({
      civType: 'custom-sunfolk',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Saved Custom Civ',
      seed: 'saved-custom-civ',
      customCivilizations: [customCiv],
    });

    await saveGame('slot-custom-civ', 'Saved Custom Civ', state);
    const roundTrip = await loadGame('slot-custom-civ') as GameState;
    const resolved = resolveCivDefinition(roundTrip, fixtureValue(roundTrip.civilizations.player).civType);

    expect(roundTrip.settings.customCivilizations).toEqual([customCiv]);
    expect(resolved?.id).toBe('custom-sunfolk');
    expect(resolved?.name).toBe('Sunfolk');
    expect(resolved?.bonusEffect).toEqual({ type: 'extra_tech_speed', speedMultiplier: 1.15 });
  });

  it('trims legacy production queues to the active item plus three follow-ups on load', async () => {
    const state = createNewGame('rome', 'legacy-queue-seed');
    state.cities['city-1'] = {
      id: 'city-1',
      name: 'Rome',
      owner: 'player',
      position: { q: 2, r: 2 },
      population: 2,
      food: 0,
      foodNeeded: 15,
      buildings: [],
      productionQueue: ['warrior', 'shrine', 'worker', 'library'],
      productionProgress: 0,
      ownedTiles: [{ q: 2, r: 2 }],
      workedTiles: [],
      focus: 'balanced',
      maturity: 'outpost',
      unrestLevel: 0,
      unrestTurns: 0,
      spyUnrestBonus: 0,
    };
    owned(state.civilizations, 'player').cities = ['city-1'];

    await saveGame('slot-legacy-queue', 'Legacy Queue Save', state);
    const loaded = await loadGame('slot-legacy-queue');

    expect(fixtureValue(loaded?.cities['city-1']).productionQueue).toEqual(['warrior', 'shrine', 'worker', 'library']);
  });

  it('round-trips legacy Beast Handler and current War Elephant unit/queue records without a schema change', async () => {
    const state = createNewGame('rome', 'war-elephant-save-round-trip');
    state.saveSchemaVersion = CURRENT_SAVE_SCHEMA_VERSION;
    const tile = Object.values(state.map.tiles).find(candidate => candidate.terrain === 'grassland')!;
    const city = foundCity('player', tile.coord, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    owned(state.civilizations, 'player').cities = [city.id];
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['horseback-riding', 'tactics'];
    const handler = { ...createUnit('beast_handler', 'player', city.position, state.idCounters), id: 'handler' };
    const elephant = { ...createUnit('war_elephant' as any, 'player', city.position, state.idCounters), id: 'elephant' };
    state.units = { handler, elephant };
    owned(state.civilizations, 'player').units = [handler.id, elephant.id];
    state.cities[city.id] = { ...city, productionQueue: ['war_elephant', 'beast_handler'] };

    await saveGame('slot-war-elephant-round-trip', 'War Elephant Round Trip', state);
    const loaded = await loadGame('slot-war-elephant-round-trip');

    expect(loaded?.saveSchemaVersion).toBe(state.saveSchemaVersion);
    expect(loaded?.units.handler?.type).toBe('beast_handler');
    expect(loaded?.units.elephant?.type).toBe('war_elephant');
    expect(loaded?.cities[city.id]?.productionQueue).toEqual(['war_elephant', 'beast_handler']);
  });

  it('adds an empty research queue when loading older saves', async () => {
    const state = createNewGame('rome', 'legacy-research-queue-seed');
    Reflect.deleteProperty(owned(owned(state.civilizations, 'player'), 'techState'), 'researchQueue');

    await saveGame('slot-legacy-research-queue', 'Legacy Research Queue Save', state);
    const loaded = await loadGame('slot-legacy-research-queue');

    expect(fixtureValue(loaded?.civilizations.player).techState.researchQueue).toEqual([]);
  });

  it('normalizes duplicate legacy city names on load', () => {
    const state = createNewGame('rome', 'legacy-naming-seed');
    state.cities['city-1'] = {
      id: 'city-1',
      name: 'Rome',
      owner: 'player',
      position: { q: 2, r: 2 },
      population: 2,
      food: 0,
      foodNeeded: 15,
      buildings: [],
      productionQueue: [],
      productionProgress: 0,
      ownedTiles: [{ q: 2, r: 2 }],
      workedTiles: [],
      focus: 'balanced',
      maturity: 'outpost',
      unrestLevel: 0,
      unrestTurns: 0,
      spyUnrestBonus: 0,
    };
    state.cities['city-2'] = {
      ...state.cities['city-1'],
      id: 'city-2',
      position: { q: 4, r: 4 },
    };

    const loaded = migrateLegacyNamingState(JSON.parse(JSON.stringify(state)) as GameState);
    const names = Object.values(loaded.cities).map(city => city.name);

    expect(new Set(names).size).toBe(names.length);
  });

  it('preserves a unique captured city name that belongs to its former owner', () => {
    const state = createNewGame('rome', 'captured-city-name-load');
    owned(state.civilizations, 'player').civType = 'mongolia';
    state.cities['city-1'] = {
      id: 'city-1',
      name: 'Rome',
      owner: 'player',
      position: { q: 2, r: 2 },
      population: 2,
      food: 0,
      foodNeeded: 15,
      buildings: [],
      productionQueue: [],
      productionProgress: 0,
      ownedTiles: [{ q: 2, r: 2 }],
      workedTiles: [],
      focus: 'balanced',
      maturity: 'outpost',
      unrestLevel: 0,
      unrestTurns: 0,
      spyUnrestBonus: 0,
      conquestTurn: 8,
      occupation: { originalOwnerId: 'rome', turnsRemaining: 6 },
    };

    const loaded = migrateLegacyNamingState(JSON.parse(JSON.stringify(state)) as GameState);

    expect(fixtureValue(loaded.cities['city-1']).name).toBe('Rome');
  });

  it('preserves the older city name when duplicate legacy ids reach double digits', () => {
    const state = createNewGame('rome', 'legacy-double-digit-seed');
    state.cities = {
      'city-2': {
        id: 'city-2',
        name: 'Rome',
        owner: 'player',
        position: { q: 2, r: 2 },
        population: 2,
        food: 0,
        foodNeeded: 15,
        buildings: [],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 2, r: 2 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
      'city-10': {
        id: 'city-10',
        name: 'Rome',
        owner: 'player',
        position: { q: 10, r: 10 },
        population: 2,
        food: 0,
        foodNeeded: 15,
        buildings: [],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 10, r: 10 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
    };

    const loaded = migrateLegacyNamingState(JSON.parse(JSON.stringify(state)) as GameState);

    expect(fixtureValue(loaded.cities['city-2']).name).toBe('Rome');
    expect(fixtureValue(loaded.cities['city-10']).name).not.toBe('Rome');
  });
});

describe('#544 MR6 item 88 — same-turn save/load exactness', () => {
  it('round-trips mid-round General-command and supply state exactly, not just at a clean turn boundary', async () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
      ],
    }, 'mr6-mid-round-save');
    state.currentPlayer = 'player-1';

    const civ1 = owned(state.civilizations, 'player-1');
    const capital = { ...foundCity('player-1', { q: 2, r: 2 }, state.map, mkC()), id: 'mr6-capital' };
    state.cities = { ...state.cities, [capital.id]: capital };
    civ1.cities = [capital.id];
    const general = {
      ...createUnit('great_general', 'player-1', capital.position, mkC()),
      id: 'mid-round-general',
      generalDefinitionId: 'gen_caesar',
      generalCommandChargesUsed: 1,
      generalCommandCooldownUntilTurn: state.turn + 2,
      rallyProtectedThisRound: true,
    };
    const strainedUnit = {
      ...createUnit('warrior', 'player-1', capital.position, mkC()),
      id: 'mid-round-strained',
      landSupply: { state: 'severe' as const, hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
    };
    state.units = { ...state.units, [general.id]: general, [strainedUnit.id]: strainedUnit };
    owned(state.civilizations, 'player-1').units = [...civ1.units, general.id, strainedUnit.id];
    owned(state.civilizations, 'player-1').generalHistory = [
      { unitId: general.id, generalDefinitionId: 'gen_caesar', spawnedTurn: state.turn },
    ];
    // player-2 hasn't acted yet this round -- exactly the "not a clean turn
    // boundary" shape a manual mid-round save can capture.
    state.pendingGeneralCandidateChoices = [
      { civId: 'player-2', candidateDefinitionIds: ['gen_hannibal', 'gen_boudica'], triggerEventLabel: 'city:captured' },
    ];

    const before = structuredClone(state);

    await saveGame('slot-mr6-mid-round', 'Mid Round Save', state);
    const loaded = await loadGame('slot-mr6-mid-round');

    expect(loaded?.units[general.id]).toEqual(before.units[general.id]);
    expect(loaded?.units[strainedUnit.id]?.landSupply).toEqual(before.units[strainedUnit.id]!.landSupply);
    expect(loaded?.pendingGeneralCandidateChoices).toEqual(before.pendingGeneralCandidateChoices);
    expect(loaded?.currentPlayer).toBe('player-1');
  });
});

describe('compressed emergency save codec & capsule (#2458 M1.4)', () => {
  it('LZ/UTF-16 codec round-trips ASCII, repetitive JSON, incompressible data, and full Unicode safely', async () => {
    const { compressToUtf16, decompressFromUtf16 } = await import('@/kernel/lz-utf16');
    const samples = [
      '',
      'short',
      '{"city":"東京 🏛️","leader":"Aurelia — São Paulo","emoji":"🐉🔥⚔️","nul":"\u0000"}',
      JSON.stringify(Array.from({ length: 400 }, (_, i) => ({ q: i % 40, r: Math.floor(i / 40), terrain: 'plains', name: `Cité-${i} 🏰` }))),
    ];

    for (const sample of samples) {
      const compressed = compressToUtf16(sample);
      expect(compressed.ok).toBe(true);
      if (!compressed.ok) continue;

      // Every emitted UTF-16 code unit stays inside BMP 0x0020..0x801F (no surrogates or control chars).
      for (let i = 0; i < compressed.encoded.length; i++) {
        const code = compressed.encoded.charCodeAt(i);
        expect(code).toBeGreaterThanOrEqual(0x0020);
        expect(code).toBeLessThanOrEqual(0x801f);
      }

      const restored = decompressFromUtf16(compressed.encoded);
      expect(restored.ok).toBe(true);
      if (restored.ok) {
        expect(restored.text).toBe(sample);
      }
    }
  });

  it('LZ/UTF-16 codec rejects truncated, corrupted, trailing-garbage, wrong-version, and oversized streams', async () => {
    const { compressToUtf16, decompressFromUtf16 } = await import('@/kernel/lz-utf16');
    const sample = JSON.stringify({ repeated: 'conquestoria-tile-plains-flat-'.repeat(80) });
    const compressed = compressToUtf16(sample);
    expect(compressed.ok).toBe(true);
    if (!compressed.ok) return;

    // Truncated stream
    const truncated = decompressFromUtf16(compressed.encoded.slice(0, Math.floor(compressed.encoded.length / 2)));
    expect(truncated.ok).toBe(false);

    // Trailing 1-char garbage
    const trailing = decompressFromUtf16(`${compressed.encoded}A`);
    expect(trailing.ok).toBe(false);

    // Bit-flip corruption in the middle of the payload
    const mid = Math.floor(compressed.encoded.length / 2);
    const flippedChar = String.fromCharCode(compressed.encoded.charCodeAt(mid) === 0x0041 ? 0x0042 : 0x0041);
    const corrupted = decompressFromUtf16(`${compressed.encoded.slice(0, mid)}${flippedChar}${compressed.encoded.slice(mid + 1)}`);
    expect(corrupted.ok).toBe(false);

    // Surrogate code unit rejected
    const surrogate = decompressFromUtf16(`\uD800${compressed.encoded.slice(1)}`);
    expect(surrogate.ok).toBe(false);

    // Max uncompressed length bound (zip-bomb defense)
    const bounded = decompressFromUtf16(compressed.encoded, { maxUncompressedBytes: 64 });
    expect(bounded.ok).toBe(false);
    if (!bounded.ok) {
      expect(bounded.reason.code).toBe('length-limit');
    }
  });

  it('packs visibility bitsets, round-trips divergent per-seat lastSeen facts, strips regenerable regionKey, and matches M1.1-2 checksum', async () => {
    const {
      decodeEmergencySaveCapsule,
      encodeEmergencySaveCapsule,
      prepareEmergencyCapsuleContext,
    } = await import('@/engine/persistence/emergency-save-capsule');
    const { computeSimulationIdentityHash } = await import('@/engine/persistence/save-envelope');

    const state = createNewGame({
      civType: 'roman',
      mapSize: 'small',
      opponentCount: 2,
      seed: 'm14-bitset-lastseen',
      gameTitle: '帝国 — Empire of 🏛️ Solara',
      customCivilizations: [customCiv],
    });
    const tileEntries = Object.entries(state.map.tiles);
    const [fogKey, fogTile] = tileEntries[0]!;
    const [visKey, visTile] = tileEntries[1]!;

    // Inject divergent per-seat last-seen facts (stale owner, stale city pop, observed unit)
    const civIds = Object.keys(state.civilizations);
    const playerCiv = owned(state.civilizations, civIds[0]!);
    playerCiv.visibility = {
      tiles: {
        ...playerCiv.visibility.tiles,
        [fogKey]: 'fog',
        [visKey]: 'visible',
      },
      lastSeen: {
        ...(playerCiv.visibility.lastSeen ?? {}),
        [fogKey]: {
          coord: { q: fogTile.coord.q, r: fogTile.coord.r },
          terrain: fogTile.terrain,
          elevation: fogTile.elevation,
          resource: fogTile.resource,
          improvement: 'fort',
          improvementTurnsLeft: 0,
          owner: 'stale-foreign-civ',
          hasRiver: fogTile.hasRiver,
          wonder: fogTile.wonder,
          hasRoad: true,
          city: { id: 'city-ghost', name: '京都 🏯', owner: 'stale-foreign-civ', population: 7, defense: 'fortified', hpBand: 'damaged' },
          observedTurn: 3,
          source: 'observed',
          units: [{ id: 'u-ghost', owner: 'stale-foreign-civ', type: 'warrior', healthBand: 'critical' }],
        },
        [visKey]: {
          coord: { q: visTile.coord.q, r: visTile.coord.r },
          terrain: visTile.terrain,
          elevation: visTile.elevation,
          resource: visTile.resource,
          improvement: visTile.improvement,
          improvementTurnsLeft: visTile.improvementTurnsLeft,
          owner: visTile.owner,
          hasRiver: visTile.hasRiver,
          wonder: visTile.wonder,
          observedTurn: state.turn,
          source: 'observed',
        },
      },
    };
    state.turn = 9;
    state.commandSequence = 42;

    prepareEmergencyCapsuleContext(state);
    const encodedA = encodeEmergencySaveCapsule(state, { measureRawEnvelope: true });
    const encodedB = encodeEmergencySaveCapsule(structuredClone(state), { measureRawEnvelope: true });
    expect(encodedA.ok).toBe(true);
    expect(encodedB.ok).toBe(true);
    if (!encodedA.ok || !encodedB.ok) return;

    // Deterministic output across identical state snapshots
    expect(encodedA.capsule).toBe(encodedB.capsule);
    expect(encodedA.checksum).toBe(encodedB.checksum);
    expect(encodedA.encodedChars).toBeLessThan(encodedA.rawEnvelopeChars);

    const decoded = decodeEmergencySaveCapsule(encodedA.capsule);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    expect(decoded.turn).toBe(9);
    expect(decoded.commandSequence).toBe(42);
    expect(decoded.state.gameTitle).toBe('帝国 — Empire of 🏛️ Solara');
    expect(computeSimulationIdentityHash(decoded.state)).toBe(computeSimulationIdentityHash(state));
    // Verify per-seat visibility and divergent lastSeen facts round-tripped identically
    expect(decoded.state.civilizations[civIds[0]!]?.visibility.tiles[fogKey]).toBe('fog');
    expect(decoded.state.civilizations[civIds[0]!]?.visibility.tiles[visKey]).toBe('visible');
    expect(decoded.state.civilizations[civIds[0]!]?.visibility.lastSeen?.[fogKey]).toEqual(
      playerCiv.visibility.lastSeen?.[fogKey],
    );
    expect(decoded.state.civilizations[civIds[0]!]?.visibility.lastSeen?.[visKey]).toEqual(
      playerCiv.visibility.lastSeen?.[visKey],
    );
    // Verify regenerable regionKey was restored deterministically
    for (const [key, tile] of Object.entries(state.map.tiles)) {
      expect(decoded.state.map.tiles[key]?.regionKey).toBe(tile.regionKey);
    }
  });

  it('compresses a large late-game 8-civ Unicode fixture dramatically below raw size with fast synchronous latency', { timeout: simTimeout(15_000) }, async () => {
    const {
      decodeEmergencySaveCapsule,
      encodeEmergencySaveCapsule,
      prepareEmergencyCapsuleContext,
    } = await import('@/engine/persistence/emergency-save-capsule');
    const { computeSimulationIdentityHash } = await import('@/engine/persistence/save-envelope');

    const state = createNewGame({
      civType: 'roman',
      mapSize: 'large',
      opponentCount: 7,
      seed: 'm14-large-late-game-bench',
      gameTitle: 'Late-Game 8-Civ 世界 🏛️ Campaign',
    });
    state.turn = 85;
    state.commandSequence = 340;

    // Simulate a ~4.5 MB late-game 8-civ map state (40% fog + 10% visible + per-seat lastSeen across all 8 civs)
    const allTileEntries = Object.entries(state.map.tiles);
    const civIds = Object.keys(state.civilizations);
    for (let c = 0; c < civIds.length; c++) {
      const civId = civIds[c]!;
      const civ = owned(state.civilizations, civId);
      const visTiles: Record<string, 'fog' | 'visible'> = {};
      const lastSeen: Record<string, NonNullable<typeof civ.visibility.lastSeen>[string]> = {};
      for (let i = 0; i < allTileEntries.length; i++) {
        const [key, tile] = allTileEntries[i]!;
        const bucket = (i + c * 17) % 20;
        if (bucket < 2) {
          visTiles[key] = 'visible';
        } else if (bucket < 10) {
          visTiles[key] = 'fog';
        } else {
          continue;
        }
        lastSeen[key] = {
          coord: { q: tile.coord.q, r: tile.coord.r },
          terrain: tile.terrain,
          elevation: tile.elevation,
          resource: tile.resource,
          improvement: tile.improvement,
          improvementTurnsLeft: tile.improvementTurnsLeft,
          owner: tile.owner,
          hasRiver: tile.hasRiver,
          wonder: tile.wonder,
          observedTurn: bucket < 2 ? 85 : 70 + (i % 15),
          source: 'observed',
        };
      }
      civ.visibility = { tiles: visTiles, lastSeen };
    }

    // Measure cold encode (unwarmed map context) and warm encode (pre-warmed reusable map context)
    const cold = encodeEmergencySaveCapsule(state);
    expect(cold.ok).toBe(true);
    if (!cold.ok) return;

    const nextTickState = { ...state, commandSequence: state.commandSequence + 1 };
    prepareEmergencyCapsuleContext(nextTickState);
    const warm = encodeEmergencySaveCapsule(nextTickState, { measureRawEnvelope: true });
    expect(warm.ok).toBe(true);
    if (!warm.ok) return;

    const rawUtf16Bytes = warm.rawEnvelopeChars * 2;
    const compressionRatio = rawUtf16Bytes / warm.utf16Bytes;
    // Log measured metrics for the PR benchmark report against the 4 MB -> 350-500 KB target.
    console.info('[#2458 M1.4 benchmark]', {
      tileCount: allTileEntries.length,
      civCount: civIds.length,
      rawEnvelopeChars: warm.rawEnvelopeChars,
      rawUtf16KB: Math.round(rawUtf16Bytes / 1024),
      packedJsonChars: warm.packedJsonChars,
      encodedChars: warm.encodedChars,
      utf16StorageKB: Math.round(warm.utf16Bytes / 1024),
      compressionRatio: Number(compressionRatio.toFixed(2)),
      coldLatencyMs: Number(cold.latencyMs.toFixed(1)),
      warmLatencyMs: Number(warm.latencyMs.toFixed(1)),
    });

    // Late-game raw JSON is >4 MB chars; compressed UTF-16 storage bytes must stay well below 500 KB
    // and achieve > 10x compression over raw UTF-16 bytes.
    expect(warm.rawEnvelopeChars).toBeGreaterThan(4_000_000);
    expect(warm.utf16Bytes).toBeLessThan(500 * 1024);
    expect(compressionRatio).toBeGreaterThan(10);

    const decoded = decodeEmergencySaveCapsule(warm.capsule);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.state.gameTitle).toBe('Late-Game 8-Civ 世界 🏛️ Campaign');
    expect(decoded.commandSequence).toBe(341);
    expect(computeSimulationIdentityHash(decoded.state)).toBe(computeSimulationIdentityHash(nextTickState));
  });
});
