import { published } from '@/kernel/event-bus';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { describe, it, expect } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import {
  checkLegacyVictory,
  evaluateLegacyPath,
  getLegacyAccordDefenseMultiplier,
  getLegacyCityGrowthMultiplier,
  getLegacyDiplomaticGainMultiplier,
  getLegacyExtraTradeRouteCap,
  getLegacyTradeCityProductionMultiplier,
  getLegacyTradeGoldMultiplier,
  getLegacyWonderProductionMultiplier,
  updateLegacyMilestones,
} from '@/systems/legacy-victory-system';
import { computeLegacyThresholds } from '@/systems/legacy-victory-definitions';
import { finalizeLegacyVictory } from '@/systems/victory-system';
import { commitTreatyAgreement } from '@/domain/diplomacy/diplomacy-treaties.commands';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function createBaseTwoMajorState(): WorkingState {
  const state = createNewGame({
    civType: 'rome',
    mapSize: 'medium',
    opponentCount: 3,
    seed: 'legacy-test-seed',
    gameTitle: 'Legacy Test',
  });
  // Ensure all major civs have met each other for treaty/victory setup tests
  const majorIds = Object.keys(state.civilizations);
  for (const id of majorIds) {
    owned(state.civilizations, id).knownCivilizations = majorIds.filter(other => other !== id);
  }
  return state;
}

function addOwnedCities(state: WorkingState, owner: string, count: number, population = 8): string[] {
  const existing = Object.values(state.cities).filter(c => c.owner === owner);
  const ids = existing.map(c => c.id);
  for (const city of existing) {
    state.cities[city.id] = { ...city, population, unrestLevel: 0 };
  }
  const templateCity = Object.values(state.cities)[0]!;
  let idx = 1;
  while (ids.length < count) {
    const id = `city-extra-${owner}-${idx++}`;
    state.cities[id] = {
      ...structuredClone(templateCity),
      id,
      name: `City ${idx}`,
      owner,
      position: { q: idx, r: 0 },
      population,
      buildings: [],
      productionQueue: [],
      workedTiles: [],
      ownedTiles: [],
      unrestLevel: 0,
      unrestTurns: 0,
    };
    owned(state.civilizations, owner).cities = [...state.civilizations[owner]!.cities, id];
    ids.push(id);
  }
  return ids;
}

describe('Legacy Victory System (#1125)', () => {
  it('scales thresholds across small, standard, and large rival counts', () => {
    const duel = computeLegacyThresholds(1, 2);
    const standard = computeLegacyThresholds(4, 4);
    const large = computeLegacyThresholds(6, 6);

    expect(duel.cultural.stage3Wonders).toBe(4);
    expect(standard.cultural.stage3Wonders).toBe(5);
    expect(large.cultural.stage3Wonders).toBe(6);
    expect(large.economic.stage3NetGold).toBeGreaterThan(standard.economic.stage3NetGold);
    expect(large.economic.stage3Treasury).toBeGreaterThan(standard.economic.stage3Treasury);
    expect(large.diplomatic.stage3MajorAllies).toBeGreaterThan(duel.diplomatic.stage3MajorAllies);
  });

  it('progresses Golden Trade Empire across Stages 1 -> 2 -> 3 and rejects near-miss without foreign routes', () => {
    const state = createBaseTwoMajorState();
    const playerId = state.currentPlayer;
    const rivals = Object.keys(state.civilizations).filter(id => id !== playerId);
    const [rivalA, rivalB] = rivals;
    const playerCities = addOwnedCities(state, playerId, 4, 7);
    const rivalACities = addOwnedCities(state, rivalA!, 1, 5);
    const rivalBCities = addOwnedCities(state, rivalB!, 1, 5);

    // Near-miss: huge gold and treasury, but zero active trade routes -> Stage 0.
    owned(state.civilizations, playerId).gold = 10000;
    state.economyStatusByCiv = {
      ...(state.economyStatusByCiv ?? {}),
      [playerId]: {
        turn: state.turn,
        grossGoldIncome: 350,
        buildingMaintenance: 20,
        unitMaintenance: 10,
        netGoldPerTurn: 320,
        unpaidMaintenance: 0,
        strainLevel: 'none',
      },
    };
    expect(evaluateLegacyPath(state, playerId, 'economic').liveStage).toBe(0);

    // Stage 1: 2 routes including 1 foreign + >= +30 net gold.
    state.marketplace = {
      ...(state.marketplace ?? { prices: {}, trends: {}, tradeRoutes: [] }),
      tradeRoutes: [
        { id: 'r1', fromCityId: playerCities[0]!, toCityId: rivalACities[0]!, goldPerTrip: 30, turnsPerTrip: 3, foreignCivId: rivalA },
        { id: 'r2', fromCityId: playerCities[1]!, toCityId: playerCities[0]!, goldPerTrip: 20, turnsPerTrip: 3 },
      ],
    };
    expect(evaluateLegacyPath(state, playerId, 'economic').liveStage).toBe(1);

    // Stage 3: active routes with >= 60% living majors (both rivals here), high net gold, high treasury, 4 cities.
    owned(state, 'marketplace').tradeRoutes.push({
      id: 'r3',
      fromCityId: playerCities[2]!,
      toCityId: rivalBCities[0]!,
      goldPerTrip: 30,
      turnsPerTrip: 3,
      foreignCivId: rivalB,
    });
    expect(evaluateLegacyPath(state, playerId, 'economic').liveStage).toBe(3);

    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('legacy:stage-reached', e => events.push(e));
    const finished = finalizeLegacyVictory(state, bus);
    expect(finished.gameOver).toBe(true);
    expect(finished.winner).toBe(playerId);
    expect(finished.gameOverReason).toBe('economic');
    expect(events).toHaveLength(1);
  });

  it('progresses Age of Wonders and rejects isolated turtle with 5 wonders but no peaceful foreign ties', () => {
    const state = createBaseTwoMajorState();
    const playerId = state.currentPlayer;
    const rivals = Object.keys(state.civilizations).filter(id => id !== playerId);
    const playerCities = addOwnedCities(state, playerId, 4, 8);

    // Own 5 completed Legendary Wonders across 4 distinct eras
    state.completedLegendaryWonders = {
      'great-pyramid': { ownerId: playerId, cityId: playerCities[0]!, turnCompleted: 20 },
      'grand-canal': { ownerId: playerId, cityId: playerCities[1]!, turnCompleted: 45 },
      'sistine-vault': { ownerId: playerId, cityId: playerCities[2]!, turnCompleted: 70 },
      'crystal-palace': { ownerId: playerId, cityId: playerCities[3]!, turnCompleted: 95 },
      'eiffel-tower': { ownerId: playerId, cityId: playerCities[0]!, turnCompleted: 110 },
    };

    // Negative near-miss: zero peaceful ties -> stuck at Stage 1 (cannot hit Stage 2 or 3 isolated!).
    expect(evaluateLegacyPath(state, playerId, 'cultural').liveStage).toBe(1);

    // Sign Open Borders with at least half of living major rivals -> Stage 3 achieved!
    const bus = new EventBus();
    let withBorders = state;
    const neededTies = Math.max(1, Math.ceil(rivals.length * 0.5));
    for (const rivalId of rivals.slice(0, neededTies)) {
      withBorders = workingStateOf(published(bus, commitTreatyAgreement(withBorders, playerId, rivalId, 'open_borders')));
    }
    expect(evaluateLegacyPath(withBorders, playerId, 'cultural').liveStage).toBe(3);
  });

  it('progresses World Accord and blocks victory when treacheryScore > 0', () => {
    const state = createBaseTwoMajorState();
    const playerId = state.currentPlayer;
    const rivals = Object.keys(state.civilizations).filter(id => id !== playerId);

    // Ally with all living major rivals and all living minor civs
    const bus = new EventBus();
    let next = workingStateOf(state);
    for (const rivalId of rivals) {
      next = workingStateOf(published(bus, commitTreatyAgreement(next, playerId, rivalId, 'alliance')));
    }
    for (const [mcId, mc] of Object.entries(next.minorCivs)) {
      if (mc.isDestroyed) continue;
      next.minorCivs[mcId] = {
        ...mc,
        chainStatusByCiv: {
          ...(mc.chainStatusByCiv ?? {}),
          [playerId]: { chainId: 'chain-1', status: 'allied', statusTurn: 10, earnedTurn: 10 },
        },
      };
    }

    expect(evaluateLegacyPath(next, playerId, 'diplomatic').liveStage).toBe(3);

    // Negative check: treachery > 0 disqualifies World Accord immediately.
    ownedDiplomacy(owned(next.civilizations, playerId)).treacheryScore = 15;
    expect(evaluateLegacyPath(next, playerId, 'diplomatic').liveStage).toBe(0);
  });

  it('emits legacy:stage-reached exactly once per stage transition and activates permanent stage rewards', () => {
    const state = createBaseTwoMajorState();
    const playerId = state.currentPlayer;
    const bus = new EventBus();
    const emitted: Array<{ pathId: string; stage: number }> = [];
    bus.on('legacy:stage-reached', e => emitted.push({ pathId: e.pathId, stage: e.stage }));

    const playerCities = addOwnedCities(state, playerId, 3, 6);
    state.completedLegendaryWonders = {
      'great-pyramid': { ownerId: playerId, cityId: playerCities[0]!, turnCompleted: 15 },
    };

    const afterTurn1 = published(bus, updateLegacyMilestones(state));
    expect(emitted).toEqual([{ pathId: 'cultural', stage: 1 }]);
    expect(getLegacyWonderProductionMultiplier(afterTurn1, playerId)).toBe(1.15);

    // Repeated call on same state does not re-emit
    const afterTurn2 = published(bus, updateLegacyMilestones(afterTurn1));
    expect(emitted).toHaveLength(1);
    expect(afterTurn2).toBe(afterTurn1);

    // Verify all reward helpers respond to recorded stages
    const rewarded: GameState = {
      ...afterTurn1,
      marketplace: {
        ...(afterTurn1.marketplace ?? { prices: {}, trends: {}, tradeRoutes: [] }),
        tradeRoutes: [
          { id: 'r-test', fromCityId: playerCities[0]!, toCityId: playerCities[1]!, goldPerTrip: 12, turnsPerTrip: 3 },
        ],
      },
      legacyVictory: {
        milestonesByCiv: {
          [playerId]: {
            economic: { highestStage: 2, stage1Turn: 10, stage2Turn: 20 },
            cultural: { highestStage: 2, stage1Turn: 10, stage2Turn: 20 },
            diplomatic: { highestStage: 2, stage1Turn: 10, stage2Turn: 20 },
          },
        },
      },
    };
    expect(getLegacyTradeGoldMultiplier(rewarded, playerId)).toBe(1.2);
    expect(getLegacyExtraTradeRouteCap(rewarded, playerId)).toBe(1);
    expect(getLegacyTradeCityProductionMultiplier(rewarded, playerId, playerCities[0]!)).toBe(1.1);
    expect(getLegacyCityGrowthMultiplier(rewarded, playerId, rewarded.cities[playerCities[0]!]!)).toBe(1.15);
    expect(getLegacyDiplomaticGainMultiplier(rewarded, playerId)).toBe(1.2);
    expect(getLegacyAccordDefenseMultiplier(rewarded, playerId)).toBe(1.1);
  });

  it('resolves Allied Legacy Pact co-victory when partner has reached Stage 2+ and denies co-win below Stage 2', () => {
    const state = createBaseTwoMajorState();
    const playerId = state.currentPlayer;
    const rivals = Object.keys(state.civilizations).filter(id => id !== playerId);
    const [allyId] = rivals;
    const playerCities = addOwnedCities(state, playerId, 4, 8);

    // Player hits Stage 3 Cultural (ensure enough wonders for rival count + peaceful ties)
    state.completedLegendaryWonders = {
      'great-pyramid': { ownerId: playerId, cityId: playerCities[0]!, turnCompleted: 10 },
      'grand-canal': { ownerId: playerId, cityId: playerCities[1]!, turnCompleted: 20 },
      'sistine-vault': { ownerId: playerId, cityId: playerCities[2]!, turnCompleted: 30 },
      'crystal-palace': { ownerId: playerId, cityId: playerCities[3]!, turnCompleted: 40 },
      'eiffel-tower': { ownerId: playerId, cityId: playerCities[0]!, turnCompleted: 50 },
      'united-nations': { ownerId: playerId, cityId: playerCities[1]!, turnCompleted: 60 },
    };

    let paired = workingStateOf(commitTreatyAgreement(state, playerId, allyId!, 'alliance').state);
    paired = workingStateOf(commitTreatyAgreement(paired, playerId, allyId!, 'legacy_pact').state);
    for (const rivalId of rivals.slice(1)) {
      paired = workingStateOf(commitTreatyAgreement(paired, playerId, rivalId, 'open_borders').state);
    }

    // Partner at Stage 1 -> solo win for playerId only
    paired.legacyVictory = {
      milestonesByCiv: {
        [allyId!]: { economic: { highestStage: 1, stage1Turn: 15 } },
      },
    };
    const soloResult = checkLegacyVictory(paired);
    expect(soloResult?.winners).toEqual([playerId]);

    // Partner reaches Stage 2 -> equal co-winners!
    paired.legacyVictory = {
      milestonesByCiv: {
        [allyId!]: { economic: { highestStage: 2, stage1Turn: 15, stage2Turn: 35 } },
      },
    };
    const coWinResult = checkLegacyVictory(paired);
    expect(coWinResult?.winners).toEqual([playerId, allyId]);

    const bus = new EventBus();
    const finished = finalizeLegacyVictory(paired, bus);
    expect(finished.gameOver).toBe(true);
    expect(finished.winners).toEqual([playerId, allyId]);
    expect(finished.gameOverReason).toBe('cultural');
  });

  it('excludes eliminated majors and destroyed minors from economic path foreign partners and trade agreements', () => {
    const state = createBaseTwoMajorState();
    const playerId = state.currentPlayer;
    const rivalId = Object.keys(state.civilizations).find(id => id !== playerId)!;
    const playerCities = addOwnedCities(state, playerId, 1, 8);
    const rivalCities = addOwnedCities(state, rivalId, 1, 14);
    owned(state.civilizations, rivalId).isEliminated = true;
    owned(state.civilizations, playerId).gold = 0;
    state.civilizations[playerId] = {
      ...state.civilizations[playerId]!,
      diplomacy: {
        ...state.civilizations[playerId]!.diplomacy,
        treaties: [
          { type: 'trade_agreement', civA: playerId, civB: rivalId, turnsRemaining: 10 },
          { type: 'trade_agreement', civA: playerId, civB: rivalId, turnsRemaining: 10 },
        ],
      },
    };
    state.marketplace = {
      ...state.marketplace!,
      tradeRoutes: [
        {
          id: 'dead-partner-route',
          fromCityId: playerCities[0]!,
          toCityId: rivalCities[0]!,
          foreignCivId: rivalId,
          goldPerTrip: 20,
          turnsPerTrip: 3,
        },
      ],
    };

    const econ = evaluateLegacyPath(state, playerId, 'economic');
    expect(econ.liveStage).toBe(0);
  });

  it('ignores expired, self, and unrelated trade agreements in economic path criteria', () => {
    const state = createBaseTwoMajorState();
    const playerId = state.currentPlayer;
    const rivalId = Object.keys(state.civilizations).find(id => id !== playerId)!;
    const playerCities = addOwnedCities(state, playerId, 1, 8);
    const rivalCities = addOwnedCities(state, rivalId, 1, 14);
    owned(state.civilizations, playerId).gold = 0;
    state.civilizations[playerId] = {
      ...state.civilizations[playerId]!,
      diplomacy: {
        ...state.civilizations[playerId]!.diplomacy,
        treaties: [
          { type: 'trade_agreement', civA: playerId, civB: rivalId, turnsRemaining: 0 },
          { type: 'trade_agreement', civA: playerId, civB: playerId, turnsRemaining: -1 },
          { type: 'trade_agreement', civA: 'ai-9', civB: rivalId, turnsRemaining: -1 },
        ],
      },
    };
    state.marketplace = {
      ...state.marketplace!,
      tradeRoutes: [
        {
          id: 'r1',
          fromCityId: playerCities[0]!,
          toCityId: rivalCities[0]!,
          foreignCivId: rivalId,
          goldPerTrip: 20,
          turnsPerTrip: 1,
        },
        {
          id: 'r2',
          fromCityId: playerCities[0]!,
          toCityId: rivalCities[0]!,
          foreignCivId: rivalId,
          goldPerTrip: 20,
          turnsPerTrip: 1,
        },
      ],
    };

    const econ = evaluateLegacyPath(state, playerId, 'economic');
    const agreementCriterion = econ.criteria.find(c => c.id === 'reserve-or-agreements');
    expect(agreementCriterion?.met ?? false).toBe(false);
    expect(agreementCriterion?.currentText ?? '0g / 0 agreements').toContain('0 agreements');

    owned(state.civilizations, playerId).gold = Number.POSITIVE_INFINITY;
    const infEcon = evaluateLegacyPath(state, playerId, 'economic');
    const infCriterion = infEcon.criteria.find(c => c.id === 'reserve-or-agreements');
    expect(infCriterion?.met ?? false).toBe(false);
  });

  it('sanitizes non-finite or negative city population in cultural path evaluation', () => {
    const state = createBaseTwoMajorState();
    const playerId = state.currentPlayer;
    const cities = addOwnedCities(state, playerId, 2, 10);
    state.cities[cities[0]!] = { ...state.cities[cities[0]!]!, population: Number.NaN };
    state.cities[cities[1]!] = { ...state.cities[cities[1]!]!, population: 12 };

    const cultural = evaluateLegacyPath(state, playerId, 'cultural');
    expect(cultural.criteria.every(c => !c.currentText.includes('NaN'))).toBe(true);
  });
});
