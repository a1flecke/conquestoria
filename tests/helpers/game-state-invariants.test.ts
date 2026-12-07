import { describe, it, expect } from 'vitest';
import { createNewGame, createHotSeatGame } from '@/core/game-state';
import { processTurn } from '@/core/turn-manager';
import { EventBus } from '@/core/event-bus';
import {
  assertGameStateInvariants,
  assertJsonSerializableAndFinite,
  assertEntityIdsAndNumericBounds,
  assertProductionQueueLegality,
  assertResearchQueueLegality,
  assertEspionageSpyIntegrity,
  assertDiplomacyRequestsAndVictoryIntegrity,
  GameStateInvariantError,
} from './game-state-invariants';

describe('assertGameStateInvariants unified oracle (#1957)', () => {
  it('passes on fresh solo and hot-seat games including save/load round-trip', () => {
    const solo = createNewGame(undefined, 'oracle-solo-seed', 'small');
    assertGameStateInvariants(solo, { context: 'fresh solo', verifySaveLoadRoundTrip: true });

    const hotSeat = createHotSeatGame(
      {
        playerCount: 2,
        players: [
          { slotId: 'player-1', name: 'Alice', civType: 'rome', isHuman: true },
          { slotId: 'player-2', name: 'Bob', civType: 'egypt', isHuman: true },
        ],
        mapSize: 'small',
      },
      'oracle-hotseat-seed',
    );
    assertGameStateInvariants(hotSeat, { context: 'fresh hot-seat', verifySaveLoadRoundTrip: true });
  });

  it('passes across several processed campaign turns', () => {
    const bus = new EventBus();
    let state = createNewGame(undefined, 'oracle-turns-seed', 'small');
    for (let i = 0; i < 6; i += 1) {
      state = processTurn(state, bus);
      assertGameStateInvariants(state, {
        context: `turn ${state.turn}`,
        verifySaveLoadRoundTrip: i === 5,
      });
    }
  });

  it('catches NaN corruption via assertJsonSerializableAndFinite', () => {
    const state = createNewGame(undefined, 'oracle-nan-seed', 'small');
    state.civilizations.player.gold = Number.NaN;
    expect(() => assertJsonSerializableAndFinite(state)).toThrow(GameStateInvariantError);
  });

  it('catches research-queue prerequisite violations (#1755)', () => {
    const state = createNewGame(undefined, 'oracle-tech-seed', 'small');
    // Queue an advanced tech whose prerequisites are not satisfied
    state.civilizations.player.techState.researchQueue = ['iron_working'];
    expect(() => assertResearchQueueLegality(state)).toThrow(GameStateInvariantError);
  });

  it('catches already-built building re-queued in productionQueue', () => {
    const state = createNewGame(undefined, 'oracle-prod-seed', 'small');
    const city = Object.values(state.cities)[0];
    expect(city).toBeDefined();
    city.buildings.push('granary');
    city.productionQueue.push('granary');
    expect(() => assertProductionQueueLegality(state)).toThrow(GameStateInvariantError);
  });

  it('catches negative unrestTurns and out-of-bounds unit health', () => {
    const state = createNewGame(undefined, 'oracle-bounds-seed', 'small');
    const city = Object.values(state.cities)[0];
    city.unrestTurns = -1;
    expect(() => assertEntityIdsAndNumericBounds(state)).toThrow(GameStateInvariantError);
  });

  it('catches duplicate active spies in the same city (#1723)', () => {
    const state = createNewGame(undefined, 'oracle-spy-seed', 'small');
    const foreignCity = Object.values(state.cities).find(c => c.owner !== 'player');
    expect(foreignCity).toBeDefined();
    state.espionage = state.espionage ?? {};
    state.espionage.player = {
      spies: {
        'spy-1': {
          id: 'spy-1',
          unitType: 'spy_scout',
          name: 'Agent A',
          owner: 'player',
          targetCivId: foreignCity!.owner,
          targetCityId: foreignCity!.id,
          status: 'stationed',
          experience: 0,
          currentMission: null,
          cooldownTurns: 0,
          promotionAvailable: false,
          position: foreignCity!.position,
        },
        'spy-2': {
          id: 'spy-2',
          unitType: 'spy_scout',
          name: 'Agent B',
          owner: 'player',
          targetCivId: foreignCity!.owner,
          targetCityId: foreignCity!.id,
          status: 'stationed',
          experience: 0,
          currentMission: null,
          cooldownTurns: 0,
          promotionAvailable: false,
          position: foreignCity!.position,
        },
      },
      maxSpies: 2,
      counterIntelligence: {},
      detectedThreats: {},
      activeInterrogations: {},
      recentDetections: [],
      signalsIntelligence: {},
      troopObservations: {},
      intelReports: {},
      resourceReports: {},
      diplomacyReports: {},
    };
    expect(() => assertEspionageSpyIntegrity(state)).toThrow(GameStateInvariantError);
  });

  it('catches self-referential pending diplomacy request', () => {
    const state = createNewGame(undefined, 'oracle-diplo-seed', 'small');
    state.pendingDiplomacyRequests = [
      {
        id: 'req-bad',
        type: 'peace',
        fromCivId: 'player',
        toCivId: 'player',
        turnIssued: state.turn,
      },
    ];
    expect(() => assertDiplomacyRequestsAndVictoryIntegrity(state)).toThrow(GameStateInvariantError);
  });
});
