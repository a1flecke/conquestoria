import type { WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { applyAIGoldSpending } from '@/engine/ai/ai-treasury';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import { processCity } from '@/domain/cities/city.turn';
import { completesFromOwnProduction, rushBuyActiveProduction } from '@/systems/rush-buy-system';
import { getCityMaterialProjection } from '@/domain/production/city-materials.queries';
import { buildProductionCostContext } from '@/domain/cities/city-production-cost.queries';
import type { GameState, OpponentChallenge } from '@/core/types';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import * as roadNetwork from '@/domain/units/road-network.queries';

/**
 * #1125 — `getCitiesConnectedToCapital` (`road-network.queries.ts`) is called exactly
 * once per `calculateCivEconomy` invocation (from `projectCivGrossGold`'s call
 * inside it). It lives in a DIFFERENT module from `economy-system.ts`, so
 * `vi.spyOn` on it (unlike spying on `calculateCivEconomy` itself, which is
 * called from `getRushBuyQuote` in the SAME file and therefore invisible to an
 * external spy on that binding) gives an exact, cross-module-observable proxy
 * for how many times the whole-civ economy projection actually runs. See the
 * #1125 design doc's Task 0 finding for why `calculateCivEconomy` itself
 * cannot be spied on directly here.
 *
 * #1126 update: before #1126, `calculateCivEconomy` called `projectCivGrossGold`
 * TWICE per invocation (an unused base projection plus the real, pirate-modified
 * one), so this proxy's counts here used to be double what they are now. #1126
 * made the base projection lazy (computed only when a caller overrides
 * `grossGoldPerTurn`, which no production call site here does) -- see that
 * issue's fix in `economy-system.ts`. The counts below reflect the current,
 * fixed 1x-per-call shape.
 */
function countConnectivityChecks(fn: () => GameState): { result: GameState; calls: number } {
  let calls = 0;
  const orig = roadNetwork.getCitiesConnectedToCapital;
  const spy = vi.spyOn(roadNetwork, 'getCitiesConnectedToCapital').mockImplementation((...args) => {
    calls += 1;
    return orig(...args);
  });
  try {
    return { result: fn(), calls };
  } finally {
    spy.mockRestore();
  }
}

function setupState(
  cityIds = ['city-a'],
  options: { challenge?: OpponentChallenge } = {},
): WorkingState {
  const state = createNewGame({
    civType: 'generic',
    mapSize: 'small',
    opponentCount: 1,
    gameTitle: 'ai-treasury-test',
    opponentChallenge: options.challenge,
    seed: options.challenge
      ? `ai-treasury-${cityIds.join('-')}-${options.challenge}`
      : `ai-treasury-${cityIds.join('-')}`,
  });
  const civ = owned(state.civilizations, 'ai-1');
  const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
  civ.cities = [];
  for (const [index, cityId] of cityIds.entries()) {
    const city = foundCity(
      civ.id,
      index === 0
        ? settler.position
        : { q: settler.position.q + index * 3, r: settler.position.r },
      state.map,
      state.idCounters,
    );
    city.id = cityId;
    city.population = 4;
    city.productionQueue = [];
    city.productionProgress = 0;
    state.cities[cityId] = city;
    civ.cities.push(cityId);
    for (const coord of [city.position, ...hexNeighbors(city.position)]) {
      const tile = owned(state, 'map').tiles[hexKey(coord)];
      if (tile && (tile.terrain === 'coast' || tile.terrain === 'ocean')) {
        tile.terrain = 'plains';
      }
    }
  }
  civ.units = civ.units.filter(id => state.units[id]?.type !== 'settler');
  delete state.units[settler.id];
  return state;
}

describe('applyAIGoldSpending (#1094)', () => {
  it('rush-buys active production when gold comfortably exceeds the maintenance reserve', () => {
    const state = setupState();
    const civ = owned(state.civilizations, 'ai-1');
    civ.gold = 5000;
    owned(state.cities, 'city-a').productionQueue = ['warrior'];

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.cities['city-a']!.productionQueue).toEqual([]);
    expect(result.civilizations['ai-1']!.gold).toBeLessThan(5000);
  });

  it('does nothing when the city has no active production', () => {
    const state = setupState();
    owned(state.civilizations, 'ai-1').gold = 5000;
    owned(state.cities, 'city-a').productionQueue = [];

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.civilizations['ai-1']!.gold).toBe(5000);
  });

  it('does not spend below the maintenance reserve, but does once gold clears it', () => {
    // warrior costs 8 production; rushBuyMultiplier is 2.5, so rushing from 0
    // progress costs ceil(8 * 2.5) = 20. With population 1 (zero free building
    // slots) and one non-core building, building upkeep is a flat 1/turn, so
    // the 2-round reserve this module requires is 2. 21 gold covers the rush
    // cost but leaves only 1 in reserve (< 2) -- must not spend. 22 leaves
    // exactly 2 -- must spend.
    const belowReserve = setupState();
    owned(belowReserve.cities, 'city-a').population = 1;
    owned(belowReserve.cities, 'city-a').buildings.push('walls');
    owned(belowReserve.cities, 'city-a').productionQueue = ['warrior'];
    owned(belowReserve.civilizations, 'ai-1').gold = 21;
    const belowResult = applyAIGoldSpending(belowReserve, 'ai-1', new EventBus());
    expect(belowResult.civilizations['ai-1']!.gold).toBe(21);
    expect(belowResult.cities['city-a']!.productionQueue).toEqual(['warrior']);

    const atReserve = setupState();
    owned(atReserve.cities, 'city-a').population = 1;
    owned(atReserve.cities, 'city-a').buildings.push('walls');
    owned(atReserve.cities, 'city-a').productionQueue = ['warrior'];
    owned(atReserve.civilizations, 'ai-1').gold = 22;
    const atResult = applyAIGoldSpending(atReserve, 'ai-1', new EventBus());
    expect(atResult.civilizations['ai-1']!.gold).toBe(2);
    expect(atResult.cities['city-a']!.productionQueue).toEqual([]);
  });

  it('does not rush-buy when gold is short of the rush cost (delegated to getRushBuyQuote)', () => {
    const state = setupState();
    owned(state.civilizations, 'ai-1').gold = 1;
    owned(state.cities, 'city-a').productionQueue = ['warrior'];

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.civilizations['ai-1']!.gold).toBe(1);
    expect(result.cities['city-a']!.productionQueue).toEqual(['warrior']);
  });

  it('rush-buys across multiple cities in one round while gold allows it', () => {
    const state = setupState(['city-a', 'city-b']);
    const civ = owned(state.civilizations, 'ai-1');
    civ.gold = 5000;
    owned(state.cities, 'city-a').productionQueue = ['warrior'];
    owned(state.cities, 'city-b').productionQueue = ['worker'];

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.cities['city-a']!.productionQueue).toEqual([]);
    expect(result.cities['city-b']!.productionQueue).toEqual([]);
  });

  it('buys what grows the civilization first at peace, and another soldier last (#2309)', () => {
    const state = setupState(['city-a', 'city-b']);
    const civ = owned(state.civilizations, 'ai-1');
    const [first, second] = civ.cities;
    owned(state.cities, first!).productionQueue = ['warrior'];
    owned(state.cities, second!).productionQueue = ['settler'];
    // Enough for either one alone, never for both.
    civ.gold = 5_000;
    const spent = (order: string[]) => {
      const alone = applyAIGoldSpending({
        ...state, cities: { ...state.cities, ...Object.fromEntries(order.map(id => [id, { ...state.cities[id]!, productionQueue: [] }])) },
      }, 'ai-1', new EventBus());
      return 5_000 - alone.civilizations['ai-1']!.gold;
    };
    const settlerPrice = spent([first!]);
    expect(settlerPrice).toBeGreaterThan(0);
    civ.gold = settlerPrice + 2;
    const after = applyAIGoldSpending(state, 'ai-1', new EventBus());
    expect(after.cities[second!]!.productionQueue).toEqual([]);
    expect(after.cities[first!]!.productionQueue).toEqual(['warrior']);
  });

  it('never touches an unrelated civ or a human-owned city', () => {
    const state = setupState();
    owned(state.civilizations, 'ai-1').gold = 5000;
    owned(state.cities, 'city-a').productionQueue = ['warrior'];
    owned(state.cities, 'city-a').owner = 'player';

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.cities['city-a']!.productionQueue).toEqual(['warrior']);
    expect(result.civilizations['ai-1']!.gold).toBe(5000);
  });

  it('is a no-op for an unknown civ id', () => {
    const state = setupState();
    const result = applyAIGoldSpending(state, 'unknown-civ', new EventBus());
    expect(result).toBe(state);
  });
});

describe('applyAIGoldSpending saves for a pending crisis cure', () => {
  // A quarantined outbreak at standard difficulty halves every yield of its city until it is cured, and
  // the AI funds a cure only once it holds the remedy rule's reserve (getAiCrisisRemedyReserve). Rush-buys
  // spent the treasury down to the upkeep reserve every round, so the cure was never funded.
  function withOutbreak(state: WorkingState): GameState {
    state.activeCrises = {
      'crisis-1': {
        id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'ai-1',
        cityIds: ['city-a'], quarantinedCityIds: ['city-a'], tileKeys: [], startedTurn: 0, stage: 'active', turnsInStage: 10,
      },
    };
    return state;
  }

  it('keeps the cure reserve instead of rush-buying through it', () => {
    // city-a population 4 -> cure cost 60; standard multiplier 2.0 -> reserve 120.
    const state = withOutbreak(setupState());
    owned(state.civilizations, 'ai-1').gold = 130;
    owned(state.cities, 'city-a').productionQueue = ['warrior'];

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.civilizations['ai-1']!.gold).toBe(130);
    expect(result.cities['city-a']!.productionQueue).toEqual(['warrior']);
  });

  it('still rush-buys with gold above the cure reserve', () => {
    const state = withOutbreak(setupState());
    owned(state.civilizations, 'ai-1').gold = 5000;
    owned(state.cities, 'city-a').productionQueue = ['warrior'];

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.cities['city-a']!.productionQueue).toEqual([]);
    expect(result.civilizations['ai-1']!.gold).toBeGreaterThanOrEqual(120);
  });

  it('rush-buys the same purchase when there is no outbreak', () => {
    const state = setupState();
    owned(state.civilizations, 'ai-1').gold = 130;
    owned(state.cities, 'city-a').productionQueue = ['warrior'];

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.cities['city-a']!.productionQueue).toEqual([]);
  });
});

describe('applyAIGoldSpending economy-projection reuse (#1125)', () => {
  const FOUR_CITIES = ['city-a', 'city-b', 'city-c', 'city-d'];

  it('computes the whole-civ economy projection once per round, not once per producing city', () => {
    const state = setupState(FOUR_CITIES);
    owned(state.civilizations, 'ai-1').gold = 0; // every quote is unavailable -- zero purchases
    for (const cityId of FOUR_CITIES) owned(state.cities, cityId).productionQueue = ['warrior'];

    const { calls } = countConnectivityChecks(() => applyAIGoldSpending(state, 'ai-1', new EventBus()));

    // getCitiesConnectedToCapital runs exactly once per calculateCivEconomy call
    // (post-#1126: projectCivGrossGold's single real projection; the unused base
    // projection is no longer computed at all). One projection for the whole
    // round, zero purchases to invalidate it => exactly 1, not
    // FOUR_CITIES.length (4) as unmodified `getRushBuyQuote` would produce by
    // recomputing per producing city.
    expect(calls).toBe(1);
  });

  it('recomputes the projection only after a successful purchase invalidates it', () => {
    // gold=25 affords exactly ONE warrior rush on this 4-city fixture and
    // leaves nothing for a second (empirically confirmed against this exact
    // fixture shape -- 4 default-population cities, no extra buildings -- with
    // the values below), so exactly city-a succeeds and city-b/c/d are
    // correctly denied by getRushBuyQuote's own gold check.
    const state = setupState(FOUR_CITIES);
    owned(state.civilizations, 'ai-1').gold = 25;
    for (const cityId of FOUR_CITIES) owned(state.cities, cityId).productionQueue = ['warrior'];

    const { result, calls } = countConnectivityChecks(() => applyAIGoldSpending(state, 'ai-1', new EventBus()));

    expect(result.cities['city-a']!.productionQueue).toEqual([]);
    expect(result.cities['city-b']!.productionQueue).toEqual(['warrior']);
    expect(result.cities['city-c']!.productionQueue).toEqual(['warrior']);
    expect(result.cities['city-d']!.productionQueue).toEqual(['warrior']);
    expect(result.civilizations['ai-1']!.gold).toBe(0);
    // Pre-#1125 shape: city-a's outer check (1 calculateCivEconomy) + its
    // successful rushBuyActiveProduction (2 more, its own re-validation +
    // post-purchase economyStatusByCiv persistence, both deliberately
    // untouched by #1125 -- design doc §5d) = 3 calls; city-b/c/d each pay
    // their OWN outer-check call (1 each) = 3 more. Total 6 calculateCivEconomy
    // calls.
    //
    // #1125: one batched projection covered city-a's outer check (1 call) +
    // city-a's own rushBuyActiveProduction cost (2 calls, unchanged) = 3, THEN
    // the purchase invalidated the batched projection and city-b's outer check
    // recomputed it fresh (1 call). Total 4.
    //
    // #1320: rushBuyActiveProduction already computes the post-purchase
    // projection to persist economyStatusByCiv -- so applyAIGoldSpending now
    // reuses that exact projection for city-b/c/d's outer checks instead of
    // recomputing the identical value. city-b/c/d contribute 0 further calls.
    // Total 3: city-a's outer check (1) + rushBuyActiveProduction's own
    // re-validation quote projection (1) + its post-purchase persistence
    // projection (1).
    //
    // Post-#1126: each calculateCivEconomy call now does exactly 1
    // getCitiesConnectedToCapital call instead of 2 (the unused base
    // projection is no longer computed). 3 calculateCivEconomy calls => 3
    // connectivity checks (was 4 after #1125, 8 before #1126).
    expect(calls).toBe(3);
  });

  it('does not recompute the projection for a city with no active production', () => {
    const state = setupState(FOUR_CITIES);
    owned(state.civilizations, 'ai-1').gold = 0;
    owned(state.cities, 'city-a').productionQueue = ['warrior'];
    // city-b/c/d stay empty -- applyAIGoldSpending must `continue` before ever
    // asking for a quote, so they must not contribute to the projection count.

    const { calls } = countConnectivityChecks(() => applyAIGoldSpending(state, 'ai-1', new EventBus()));

    expect(calls).toBe(1);
  });

  it.each<OpponentChallenge>(['explorer', 'standard', 'veteran'])(
    'gives every challenge tier the identical batching shape (%s)',
    (challenge) => {
      // Zero-purchase shape is exact and gold-arithmetic-independent (getRushBuyQuote
      // denies on `civ.gold < rushCost` before any yield/maintenance number matters),
      // so it isolates whether a challenge tier gets a different call-count shortcut
      // -- per `.claude/rules/balance-production.md`'s Production Cost Context section,
      // difficulty must change neither a production cost nor its legality.
      const state = setupState(FOUR_CITIES, { challenge });
      owned(state.civilizations, 'ai-1').gold = 0;
      for (const cityId of FOUR_CITIES) owned(state.cities, cityId).productionQueue = ['warrior'];

      const { calls } = countConnectivityChecks(() => applyAIGoldSpending(state, 'ai-1', new EventBus()));

      expect(calls).toBe(1);
    },
  );

  it.each(['rome', 'greece'])(
    'gives every civ personality/type the identical batching shape (%s)',
    (civType) => {
      // applyAIGoldSpending reads only civ.cities/gold and city.owner/productionQueue
      // -- never civ.civType or any personality-derived field -- so no civ type can
      // get a personality-specific performance shortcut. Same zero-purchase,
      // gold-arithmetic-independent shape as the difficulty parity test above.
      const state = createNewGame({
        civType, mapSize: 'small', opponentCount: 1, gameTitle: 'ai-treasury-personality-test',
        seed: `ai-treasury-personality-${civType}`,
      });
      const civ = owned(state.civilizations, 'ai-1');
      const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
      civ.cities = [];
      for (const [index, cityId] of FOUR_CITIES.entries()) {
        const city = foundCity(
          civ.id,
          index === 0 ? settler.position : { q: settler.position.q + index * 3, r: settler.position.r },
          state.map,
          state.idCounters,
        );
        city.id = cityId;
        city.population = 4;
        city.productionQueue = ['warrior'];
        city.productionProgress = 0;
        state.cities[cityId] = city;
        civ.cities.push(cityId);
        for (const coord of [city.position, ...hexNeighbors(city.position)]) {
          const tile = owned(state, 'map').tiles[hexKey(coord)];
          if (tile && (tile.terrain === 'coast' || tile.terrain === 'ocean')) tile.terrain = 'plains';
        }
      }
      civ.units = civ.units.filter(id => state.units[id]?.type !== 'settler');
      delete state.units[settler.id];
      civ.gold = 0;

      const { calls } = countConnectivityChecks(() => applyAIGoldSpending(state, 'ai-1', new EventBus()));

      expect(calls).toBe(1);
    },
  );

  it('behaves identically for an AI civ regardless of solo vs. hot-seat human seating', () => {
    // applyAIGoldSpending takes an explicit civId and never reads state.currentPlayer
    // (confirmed by reading its body -- no such reference exists), so hot-seat turn
    // cycling cannot leak into or out of this function. This regression proves it
    // rather than relying on that code-read claim alone.
    const solo = setupState(FOUR_CITIES);
    owned(solo.civilizations, 'ai-1').gold = 25;
    for (const cityId of FOUR_CITIES) owned(solo.cities, cityId).productionQueue = ['warrior'];
    const soloResult = applyAIGoldSpending(solo, 'ai-1', new EventBus());

    const hotSeat = createHotSeatGame(
      {
        playerCount: 2,
        mapSize: 'small',
        players: [
          { name: 'Player 1', slotId: 'player-1', civType: 'generic', isHuman: true },
          { name: 'Player 2', slotId: 'player-2', civType: 'generic', isHuman: true },
        ],
      },
      'ai-treasury-hotseat',
    );
    // Graft an AI civ onto the hot-seat state using the exact same city/gold shape
    // as the solo case, so the only difference between the two runs is hotSeat
    // config + an extra human civ existing alongside -- not a different economy.
    hotSeat.civilizations['ai-1'] = fixtureValue(solo.civilizations['ai-1']);
    for (const cityId of FOUR_CITIES) hotSeat.cities[cityId] = solo.cities[cityId]!;
    // #1724: those grafted cities stand at the solo map's coordinates, and a unit purchase
    // now needs legal terrain there. Use the same map so the comparison isolates the
    // economy question rather than a placement difference.
    hotSeat.map = structuredClone(solo.map);
    hotSeat.currentPlayer = 'player-1';
    const hotSeatResult = applyAIGoldSpending(hotSeat, 'ai-1', new EventBus());

    for (const cityId of FOUR_CITIES) {
      expect(hotSeatResult.cities[cityId]!.productionQueue).toEqual(soloResult.cities[cityId]!.productionQueue);
    }
    expect(hotSeatResult.civilizations['ai-1']!.gold).toBe(soloResult.civilizations['ai-1']!.gold);
  });
});

/**
 * #1480: the audited civs had no legal *worthwhile* purchase, so gold correctly stayed put. These
 * pin the two gates that make that a decision rather than an accident: a material-blocked head is
 * never bought, and a queued item the city finishes itself is never bought.
 */
describe('applyAIGoldSpending honours the canonical purchase gates (#1480)', () => {
  it('never buys a head whose material recipe is not funded, however much gold it holds', () => {
    const state = setupState();
    owned(state.civilizations, 'ai-1').gold = 50_000;
    // `steel_mill` pays an iron recipe; stripping every iron source makes it genuinely unfunded.
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (tile.resource === 'iron') tile.resource = null;
    }
    owned(state.cities, 'city-a').productionQueue = ['steel_mill'];

    // Fails loudly rather than vacuously if the fixture is not actually material-blocked.
    const projection = getCityMaterialProjection(state, 'city-a');
    expect(projection.known).toBe(true);
    expect(projection.funded).toBe(false);
    expect(projection.missing.map(row => row.goodId)).toEqual(['resource:iron']);

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.civilizations['ai-1']!.gold).toBe(50_000);
    expect(result.cities['city-a']!.productionQueue).toEqual(['steel_mill']);
  });

  it('retains gold and the queue when no city has any active production to buy', () => {
    const state = setupState(['city-a', 'city-b']);
    owned(state.civilizations, 'ai-1').gold = 50_000;
    for (const cityId of ['city-a', 'city-b']) owned(state.cities, cityId).productionQueue = [];

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.civilizations['ai-1']!.gold).toBe(50_000);
  });
});

describe('applyAIGoldSpending never buys what the city completes anyway (#1415)', () => {
  /** warrior costs 8; progress 7 means any positive production finishes it this turn. */
  function nearlyDone(): GameState {
    const state = setupState();
    owned(state.civilizations, 'ai-1').gold = 5000;
    owned(state.cities, 'city-a').productionQueue = ['warrior'];
    owned(state.cities, 'city-a').productionProgress = 7;
    return state;
  }

  it('does not rush-buy an item the city completes from its own production this turn', () => {
    const state = nearlyDone();
    expect(calculateProjectedCityYields(state, 'city-a').production).toBeGreaterThan(0);
    expect(completesFromOwnProduction(state, 'ai-1', 'city-a')).toBe(true);

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.cities['city-a']!.productionQueue).toEqual(['warrior']);
    expect(result.civilizations['ai-1']!.gold).toBe(5000);
  });

  it('still rush-buys when production alone would NOT finish the item', () => {
    const state = setupState();
    owned(state.civilizations, 'ai-1').gold = 5000;
    owned(state.cities, 'city-a').productionQueue = ['warrior'];
    owned(state.cities, 'city-a').productionProgress = 0;
    expect(completesFromOwnProduction(state, 'ai-1', 'city-a')).toBe(false);

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.cities['city-a']!.productionQueue).toEqual([]);
    expect(result.civilizations['ai-1']!.gold).toBeLessThan(5000);
  });

  it('still rushes in an unrest-locked city, whose production this turn is zero', () => {
    const state = nearlyDone();
    owned(state.cities, 'city-a').unrestLevel = 2;
    expect(completesFromOwnProduction(state, 'ai-1', 'city-a')).toBe(false);

    const result = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(result.cities['city-a']!.productionQueue).toEqual([]);
  });

  it('earned control: the purchase it prevents forfeits the whole turn of production', () => {
    const state = nearlyDone();
    const production = Math.max(2, calculateProjectedCityYields(state, 'city-a').production);
    const context = (s: GameState) => buildProductionCostContext(s, 'ai-1', 'city-a');

    // What the old behaviour did: buy first, then let the city produce into an empty queue.
    const bought = rushBuyActiveProduction(state, 'ai-1', 'city-a', new EventBus());
    expect(bought.ok).toBe(true);
    const afterBuy = processCity(bought.state.cities['city-a']!, bought.state.map, 0, production, context(bought.state));
    expect(afterBuy.production).toMatchObject({ produced: production, appliedToBuild: 0, discarded: production });

    // What it does now: the city builds it from its own output, so the output is used, and since #1426 the
    // rest of the turn's output carries into whatever the city builds next instead of being discarded.
    const kept = applyAIGoldSpending(state, 'ai-1', new EventBus());
    const afterKeep = processCity(kept.cities['city-a']!, kept.map, 0, production, context(kept));
    expect(afterKeep.completedUnit).toBe('warrior');
    expect(afterKeep.production.appliedToBuild).toBe(1);
    expect(afterKeep.production.carriedOver).toBe(production - 1);
    expect(afterKeep.production.discarded).toBe(0);
    expect(kept.civilizations['ai-1']!.gold).toBe(5000);
  });

  it('is deterministic, does not mutate its input, and does not touch another civ', () => {
    const state = nearlyDone();
    const before = JSON.stringify(state);

    const first = applyAIGoldSpending(state, 'ai-1', new EventBus());
    const second = applyAIGoldSpending(state, 'ai-1', new EventBus());

    expect(JSON.stringify(state)).toBe(before);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.civilizations['player']?.gold).toBe(state.civilizations['player']?.gold);
  });

  it('never treats a wonder or an empty queue as completing', () => {
    const state = nearlyDone();
    owned(state.cities, 'city-a').productionQueue = ['legendary:united-nations'];
    expect(completesFromOwnProduction(state, 'ai-1', 'city-a')).toBe(false);
    owned(state.cities, 'city-a').productionQueue = [];
    expect(completesFromOwnProduction(state, 'ai-1', 'city-a')).toBe(false);
  });
});
