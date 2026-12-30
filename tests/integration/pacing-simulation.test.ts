import { workingStateOf } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { calculateCivResearchOutput } from '@/domain/economy/research-output.queries';
import { simulateResearchQueueTiming } from '@/domain/cities/research-queue.queries';
import { owned } from '../helpers/owned-state';

describe('pacing simulation', () => {
  it('produces an early completion within a few turns on a deterministic seed', () => {
    const state = createNewGame(undefined, 'pacing-sim-seed', 'small');
    const bus = new EventBus();
    const settlerId = fixtureValue(state.civilizations.player).units.find(unitId => state.units[unitId]?.type === 'settler');
    expect(settlerId).toBeDefined();

    const city = foundCity('player', fixtureValue(state.units[settlerId!]).position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    for (const coord of city.ownedTiles) {
      fixtureValue(owned(state, 'map').tiles[hexKey(coord)]).owner = 'player';
    }
    owned(state.cities, city.id).productionQueue = ['warrior'];
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';

    let next = workingStateOf(state);
    let warriorDoneTurn = 0;
    let fireDoneTurn = 0;

    // Seam-correct natural-wonder spacing (the map rule every generator now enforces)
    // re-rolls this seed's world: the founding site no longer draws an illegally
    // seam-close wonder's yields, so the opening warrior completes on turn 8 (still
    // an early completion; the 12-seed statistical opening-ETA tests in this file
    // stay comfortably inside their bounds across the re-rolled worlds).
    for (let i = 1; i <= 8; i++) {
      next = workingStateOf(processTurn(next, bus));
      if (!warriorDoneTurn && Object.values(next.units).some(unit =>
        unit.owner === 'player' && unit.type === 'warrior' && !fixtureValue(state.civilizations.player).units.includes(unit.id))) {
        warriorDoneTurn = i;
      }
      if (!fireDoneTurn && fixtureValue(next.civilizations.player).techState.completed.includes('fire')) {
        fireDoneTurn = i;
      }
    }

    expect(warriorDoneTurn || fireDoneTurn, `warriorDoneTurn=${warriorDoneTurn} fireDoneTurn=${fireDoneTurn}`).toBeTruthy();
  });

  function makeBronzeWorkingResearchState(scienceInvestment: 'baseline' | 'idle-science') {
    const state = createNewGame(undefined, `bronze-working-${scienceInvestment}`, 'small');
    const player = owned(state.civilizations, 'player');
    const settlerId = player.units.find(unitId => state.units[unitId]?.type === 'settler');
    expect(settlerId).toBeDefined();

    const city = foundCity('player', fixtureValue(state.units[settlerId!]).position, state.map, state.idCounters);
    state.cities[city.id] = {
      ...city,
      productionQueue: [],
      idleProduction: scienceInvestment === 'idle-science' ? 'science' : null,
    };
    player.cities.push(city.id);
    for (const coord of city.ownedTiles) {
      const key = hexKey(coord);
      owned(state, 'map').tiles[key] = {
        ...draftOf(fixtureValue(state.map.tiles[key])),
        terrain: 'grassland',
        resource: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
        owner: 'player',
      };
    }

    owned(player, 'techState').completed = ['stone-weapons'];
    owned(player, 'techState').currentResearch = 'bronze-working';
    owned(player, 'techState').researchProgress = 0;
    owned(player, 'techState').researchQueue = [];

    expect(calculateProjectedCityYields(state, city.id).science).toBe(
      scienceInvestment === 'idle-science' ? 2 : 1,
    );

    return state;
  }

  function turnsToCompleteBronzeWorking(scienceInvestment: 'baseline' | 'idle-science'): number {
    const state = makeBronzeWorkingResearchState(scienceInvestment);
    const civ = state.civilizations.player;
    return simulateResearchQueueTiming(
      fixtureValue(civ).techState,
      calculateCivResearchOutput(state, fixtureValue(civ).id).finalScience,
    ).get('bronze-working')?.finishTurns ?? Number.POSITIVE_INFINITY;
  }

  it('shows the retuned Bronze Working ETA for a baseline one-city opening', () => {
    const turns = turnsToCompleteBronzeWorking('baseline');
    expect(turns).toBe(85);
  });

  it('cuts the retuned Bronze Working ETA when opening production is invested into science', () => {
    const turns = turnsToCompleteBronzeWorking('idle-science');
    expect(turns).toBe(43);
  });

  function turnsToCompleteSeededOpeningBronze(
    mapSize: 'small' | 'medium' | 'large',
    seed: string,
  ): number {
    const state = createNewGame(undefined, seed, mapSize);
    const player = owned(state.civilizations, 'player');
    const settlerId = player.units.find(unitId => state.units[unitId]?.type === 'settler');
    expect(settlerId).toBeDefined();

    const city = foundCity('player', fixtureValue(state.units[settlerId!]).position, state.map, state.idCounters);
    state.cities[city.id] = city;
    player.cities.push(city.id);
    for (const coord of city.ownedTiles) fixtureValue(owned(state, 'map').tiles[hexKey(coord)]).owner = 'player';
    owned(player, 'techState').completed = ['stone-weapons'];
    owned(player, 'techState').currentResearch = 'bronze-working';
    owned(player, 'techState').researchProgress = 0;
    owned(player, 'techState').researchQueue = [];

    return simulateResearchQueueTiming(
      player.techState,
      calculateCivResearchOutput(state, player.id).finalScience,
    ).get('bronze-working')?.finishTurns ?? Number.POSITIVE_INFINITY;
  }

  it.each(['small', 'medium', 'large'] as const)(
    'keeps the seeded %s-map opening readable across twelve deterministic solo starts',
    mapSize => {
      const etas = Array.from({ length: 12 }, (_, index) =>
        turnsToCompleteSeededOpeningBronze(mapSize, `research-pacing-${mapSize}-${index}`),
      );
      const average = etas.reduce((sum, eta) => sum + eta, 0) / etas.length;
      const p90 = [...etas].sort((left, right) => left - right)[Math.ceil(etas.length * 0.9) - 1]!;

      expect(average, `${mapSize} seeded opening ETAs: ${etas.join(', ')}`).toBeGreaterThanOrEqual(43);
      expect(average, `${mapSize} seeded opening ETAs: ${etas.join(', ')}`).toBeLessThanOrEqual(85);
      expect(p90, `${mapSize} seeded opening ETAs: ${etas.join(', ')}`).toBeLessThanOrEqual(85);
    },
    // #608: 12 full createNewGame + up-to-20 processTurn runs per variant.
    // Uncontended locally: small ~1.1s / medium ~2.9s / large ~6.3s. Under CI
    // contention that scales ~5-6x — large hit ~32s and blew the old 20_000
    // limit (deterministic seeds/asserts, so this is a wall-clock headroom
    // problem, not a flake). Sized ~2x the worst contended large observation;
    // also added to SLOW_TEST_FILES so the local fast push gate skips it.
    120_000,
  );
});
