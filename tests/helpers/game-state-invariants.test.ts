import { workingStateOf } from '@/core/working-state';
import { describe, it, expect } from 'vitest';
import { createNewGame, createHotSeatGame } from '@/engine/setup/game-state';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import { createEspionageCivState } from '@/systems/espionage-state';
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
import { owned, ownedFirst } from './owned-state';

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
      state = workingStateOf(processTurn(state, bus));
      assertGameStateInvariants(state, {
        context: `turn ${state.turn}`,
        verifySaveLoadRoundTrip: i === 5,
      });
    }
  });

  it('catches NaN corruption via assertJsonSerializableAndFinite', () => {
    const state = createNewGame(undefined, 'oracle-nan-seed', 'small');
    owned(state.civilizations, 'player').gold = Number.NaN;
    expect(() => assertJsonSerializableAndFinite(state)).toThrow(GameStateInvariantError);
  });

  it('names every value a save cannot hold, by path, however deep it is', () => {
    class Coin { readonly value = 1; }
    const state = createNewGame(undefined, 'oracle-path-seed', 'small');
    const player = owned(state.civilizations, 'player') as unknown as Record<string, unknown>;
    player.probe = { list: [1, undefined, null, 'a', true, Number.POSITIVE_INFINITY], held: new Coin(), made: () => 1 };
    let message = '';
    try { assertJsonSerializableAndFinite(state); } catch (error) { message = (error as Error).message; }
    expect(message).toContain('non-finite number Infinity at "civilizations.player.probe.list[5]"');
    expect(message).toContain('non-plain object (Coin) at "civilizations.player.probe.held"');
    expect(message).toContain('unsupported value type "function" at "civilizations.player.probe.made"');
  });

  it('accepts a record with no prototype and reads only its own keys', () => {
    const state = createNewGame(undefined, 'oracle-proto-seed', 'small');
    const player = owned(state.civilizations, 'player') as unknown as Record<string, unknown>;
    player.probe = Object.assign(Object.create(null) as Record<string, unknown>, { gold: 3 });
    expect(() => assertJsonSerializableAndFinite(state)).not.toThrow();
  });

  it('re-checks an object that is frozen itself but still holds something mutable', () => {
    const state = createNewGame(undefined, 'oracle-shallow-seed', 'small');
    const player = owned(state.civilizations, 'player') as unknown as Record<string, unknown>;
    const inner = { gold: 3 };
    player.probe = Object.freeze({ inner });
    expect(() => assertJsonSerializableAndFinite(state)).not.toThrow();
    inner.gold = Number.NaN;
    expect(() => assertJsonSerializableAndFinite(state)).toThrow(GameStateInvariantError);
  });

  it('keeps refusing a frozen value it has already refused', () => {
    const state = createNewGame(undefined, 'oracle-refused-seed', 'small');
    const player = owned(state.civilizations, 'player') as unknown as Record<string, unknown>;
    player.probe = Object.freeze({ gold: Number.NaN });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(() => assertJsonSerializableAndFinite(state)).toThrow(GameStateInvariantError);
    }
  });

  it('catches research-queue prerequisite violations (#1755)', () => {
    const state = createNewGame(undefined, 'oracle-tech-seed', 'small');
    // Queue an advanced tech whose prerequisites are not satisfied
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['iron_working'];
    expect(() => assertResearchQueueLegality(state)).toThrow(GameStateInvariantError);
  });

  it('catches already-built building re-queued in productionQueue', () => {
    const state = createNewGame(undefined, 'oracle-prod-seed', 'small');
    const city = ownedFirst(state.cities);
    city.buildings.push('granary');
    city.productionQueue.push('granary');
    expect(() => assertProductionQueueLegality(state)).toThrow(GameStateInvariantError);
  });

  it('catches negative unrestTurns and out-of-bounds unit health', () => {
    const state = createNewGame(undefined, 'oracle-bounds-seed', 'small');
    ownedFirst(state.cities).unrestTurns = -1;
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
          infiltrationCityId: foreignCity!.id,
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
          infiltrationCityId: foreignCity!.id,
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

  it('does not count two remote missions against one city as two spies inside it (#1934)', () => {
    // lh-veteran-medium, round 315: two idle ai-2 spies started signals intercepts against the same rival, whose
    // capital anchors an empire-wide remote mission (#1780). Neither spy is inside the city.
    const state = createNewGame(undefined, 'oracle-spy-seed', 'small');
    const foreignCity = Object.values(state.cities).find(c => c.owner !== 'player')!;
    const remoteSpy = (id: string) => ({
      id,
      unitType: 'spy_hacker' as const,
      name: id,
      owner: 'player',
      targetCivId: foreignCity.owner,
      targetCityId: foreignCity.id,
      infiltrationCityId: null,
      status: 'on_mission' as const,
      experience: 0,
      currentMission: {
        type: 'signals_intercept' as const, turnsRemaining: 2, turnsTotal: 2,
        targetCivId: foreignCity.owner, targetCityId: foreignCity.id,
      },
      cooldownTurns: 0,
      promotionAvailable: false,
      position: null,
    });
    state.espionage = {
      ...state.espionage,
      player: { ...createEspionageCivState(), spies: { 'spy-1': remoteSpy('spy-1'), 'spy-2': remoteSpy('spy-2') } },
    };
    expect(() => assertEspionageSpyIntegrity(state)).not.toThrow();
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
