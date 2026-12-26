import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { foundCity } from '@/systems/city-system';
import { createUnit } from '@/systems/unit-lifecycle';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { beginCityMaterialOccurrence } from '@/systems/city-production-materials';
import { getRushBuyQuote } from '@/systems/economy-system';
import { completesFromOwnProduction, rushBuyActiveProduction } from '@/systems/rush-buy-system';
import { getReserveBalance, validateReserveLedger } from '@/systems/resource-reserve-system';
import { resourceGoodId } from '@/systems/trade-good-definitions';
import { TECH_TREE } from '@/systems/tech-definitions';
import { BUILDINGS, TRAINABLE_UNITS } from '@/systems/city-system';
import { processCity } from '@/systems/city-turn';
import { buildProductionCostContext } from '@/systems/production-cost-context';
import { owned } from '../helpers/owned-state';

/**
 * #1506 MR09 task 6 — rush-buy pays the same hard recipe as natural completion, exactly once,
 * on a candidate state that also has to pass gold and placement.
 */

const iron = resourceGoodId('iron');

interface Fixture {
  state: WorkingState;
  cityId: string;
}

function fixture(
  seed: string,
  options: { stock?: number; imported?: number; gold?: number; progress?: number; queue?: string[] } = {},
): Fixture {
  const state = createNewGame({ civType: 'generic', mapSize: 'small', opponentCount: 1, seed, gameTitle: seed });
  const civ = owned(state.civilizations, 'player');
  owned(civ, 'techState').completed = [...new Set([...civ.techState.completed, 'bronze-working', 'mining-tech'])];

  const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler');
  if (!settler) throw new Error('no settler');
  const city = foundCity('player', settler.position, state.map, {
    nextUnitId: 9000, nextCityId: 9000, nextCampId: 9000, nextQuestId: 9000,
  }, { civType: civ.civType });
  state.cities[city.id] = city;
  civ.cities.push(city.id);
  delete state.units[settler.id];
  civ.units = civ.units.filter(id => id !== settler.id);

  for (const coord of city.ownedTiles) {
    const tile = state.map.tiles[hexKey(coord)];
    if (tile?.resource === 'iron') delete (tile as { resource?: string }).resource;
  }
  fixtureValue(owned(state, 'map').tiles[hexKey(city.position)]).resource = 'iron';

  city.productionQueue = options.queue ?? ['swordsman'];
  city.productionProgress = options.progress ?? 40;
  civ.gold = options.gold ?? 1000;

  state.materialReservesByCiv = {
    ...(state.materialReservesByCiv ?? {}),
    player: {
      balances: { [iron]: { native: options.stock ?? 10, imported: options.imported ?? 0 } },
      reservations: [],
      incoming: [],
      lastAccruedTurn: -1,
    },
  };

  return { state: workingStateOf(beginCityMaterialOccurrence(state, city.id)), cityId: city.id };
}

function ironBalance(state: GameState) {
  return getReserveBalance(fixtureValue(state.materialReservesByCiv!.player), iron);
}

describe('#1506 MR09 — rush-buy pays the hard recipe atomically', () => {
  it('succeeds with gold and materials, spending both exactly once', () => {
    const { state, cityId } = fixture('rush-success');
    const goldBefore = fixtureValue(state.civilizations.player).gold;
    const occurrence = fixtureValue(state.cities[cityId]).productionMaterials!.activeOccurrence;
    const quote = getRushBuyQuote(state, 'player', cityId);
    expect(quote.available).toBe(true);
    expect(quote.cost).toBe(25);

    const result = rushBuyActiveProduction(state, 'player', cityId, new EventBus(), { expectedOccurrence: occurrence });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(goldBefore - quote.cost);
    expect(ironBalance(result.state)).toEqual({ native: 0, imported: 0 });
    expect(fixtureValue(result.state.cities[cityId]).productionQueue).toEqual([]);
    expect(Object.values(result.state.units).some(unit => unit.owner === 'player' && unit.type === 'swordsman')).toBe(true);
    expect(fixtureValue(result.state.materialReservesByCiv!.player).reservations).toEqual([]);
    expect(validateReserveLedger(fixtureValue(result.state.materialReservesByCiv!.player))).toEqual([]);
    // The input ledger/state is never mutated.
    expect(fixtureValue(state.civilizations.player).gold).toBe(goldBefore);
    expect(ironBalance(state)).toEqual({ native: 10, imported: 0 });
  });

  // #1724: rush-buy is the same completion as the turn path. When no legal city spawn
  // tile exists the transaction must fail before gold, materials or queue state change.
  it('refuses a unit with no legal spawn tile and writes nothing', () => {
    const { state, cityId } = fixture('rush-no-spawn-tile');
    const city = state.cities[cityId];
    const foreignCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    const blocker = { ...createUnit('warrior', foreignCivId, fixtureValue(city).position, state.idCounters), id: 'rush-blocker' };
    state.units[blocker.id] = blocker;
    owned(state.civilizations, foreignCivId).units.push(blocker.id);
    for (const coord of mapNeighbors(state.map, fixtureValue(city).position)) {
      const key = hexKey(coord);
      if (state.map.tiles[key]) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]), terrain: 'ocean', elevation: 'lowland' };
    }
    const occurrence = fixtureValue(state.cities[cityId]).productionMaterials!.activeOccurrence;
    const goldBefore = fixtureValue(state.civilizations.player).gold;
    const queueBefore = [...fixtureValue(state.cities[cityId]).productionQueue];
    const ironBefore = ironBalance(state);

    const result = rushBuyActiveProduction(state, 'player', cityId, new EventBus(), { expectedOccurrence: occurrence });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe('invalid-active-item');
    expect(result.state).toBe(state);
    expect(fixtureValue(state.civilizations.player).gold).toBe(goldBefore);
    expect(fixtureValue(state.cities[cityId]).productionQueue).toEqual(queueBefore);
    expect(ironBalance(state)).toEqual(ironBefore);
  });

  it('refuses without gold and writes nothing', () => {
    const { state, cityId } = fixture('rush-no-gold', { gold: 10 });
    const quote = getRushBuyQuote(state, 'player', cityId);
    expect(quote.available).toBe(false);
    expect(quote.reason).toBe('not-enough-gold');
    const result = rushBuyActiveProduction(state, 'player', cityId, new EventBus(), { expectedOccurrence: 1 });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe('not-enough-gold');
    expect(result.state).toBe(state);
    expect(ironBalance(state)).toEqual({ native: 10, imported: 0 });
  });

  it('refuses without materials, naming the missing rows', () => {
    const { state, cityId } = fixture('rush-no-materials', { stock: 0 });
    const quote = getRushBuyQuote(state, 'player', cityId);
    expect(quote.available).toBe(false);
    expect(quote.reason).toBe('not-enough-materials');
    expect(quote.missingMaterials).toEqual([
      { goodId: iron, required: 10, committed: 0, available: 0, missing: 10 },
    ]);
    const result = rushBuyActiveProduction(state, 'player', cityId, new EventBus(), { expectedOccurrence: 1 });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe('not-enough-materials');
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(1000);
  });

  it('spends imported provenance first and never exports it', () => {
    const { state, cityId } = fixture('rush-provenance', { stock: 4, imported: 6 });
    const allocation = fixtureValue(state.materialReservesByCiv!.player).reservations[0]!.allocation;
    expect(allocation).toEqual({ imported: 6, native: 4 });

    const result = rushBuyActiveProduction(state, 'player', cityId, new EventBus(), { expectedOccurrence: 1 });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(ironBalance(result.state)).toEqual({ native: 0, imported: 0 });
  });

  it('rejects a stale active occurrence without touching the next identical item', () => {
    const { state, cityId } = fixture('rush-stale', { queue: ['swordsman', 'swordsman'], stock: 20 });
    const stale = rushBuyActiveProduction(state, 'player', cityId, new EventBus(), { expectedOccurrence: 0 });
    expect(stale.success).toBe(false);
    if (stale.success) return;
    expect(stale.reason).toBe('stale-occurrence');
    expect(stale.state).toBe(state);
    expect(fixtureValue(state.cities[cityId]).productionQueue).toEqual(['swordsman', 'swordsman']);
    expect(ironBalance(state)).toEqual({ native: 20, imported: 0 });

    const first = rushBuyActiveProduction(state, 'player', cityId, new EventBus(), { expectedOccurrence: 1 });
    expect(first.success).toBe(true);
    if (!first.success) return;
    expect(fixtureValue(first.state.cities[cityId]).productionQueue).toEqual(['swordsman']);

    // The same callback replayed cannot buy the second item.
    const replay = rushBuyActiveProduction(first.state, 'player', cityId, new EventBus(), { expectedOccurrence: 1 });
    expect(replay.success).toBe(false);
    if (replay.success) return;
    expect(replay.reason).toBe('stale-occurrence');
    expect(replay.state).toBe(first.state);
  });

  it('does not treat a materially waiting head as finishing from its own production', () => {
    const funded = fixture('rush-completes-funded', { progress: 60 });
    expect(completesFromOwnProduction(funded.state, 'player', funded.cityId)).toBe(true);

    const waiting = fixture('rush-completes-waiting', { progress: 60, stock: 0 });
    expect(completesFromOwnProduction(waiting.state, 'player', waiting.cityId)).toBe(false);
  });
});

describe('rush-buy refuses a national project its owner may not build', () => {
  // lh-veteran-medium: the player retook a city whose captor had queued a Sacred Council, then bought it, though it had
  // already built one elsewhere; it held two. The turn path dropped such an item, the rush-buy quote did not.
  const inEraThree = (queue: string[]) => {
    const built = fixture('rush-national-project', { queue, progress: 10, gold: 5000 });
    owned(owned(built.state.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 3).map(tech => tech.id);
    // The Sacred Council requires a temple in the city.
    owned(built.state.cities, built.cityId).buildings.push('temple');
    return built;
  };

  it('refuses a unique project the owner has already built in another city', () => {
    const { state, cityId } = inEraThree(['sacred_council']);
    expect(getRushBuyQuote(state, 'player', cityId).available).toBe(true);
    state.builtNationalProjects = { 'player:sacred_council': { civId: 'player', cityId: 'city-elsewhere', eraBuilt: 3 } };

    const quote = getRushBuyQuote(state, 'player', cityId);
    expect(quote).toMatchObject({ available: false, reason: 'already-built-elsewhere' });
    const result = rushBuyActiveProduction(state, 'player', cityId, new EventBus());
    expect(result.success).toBe(false);
    expect(result.state.cities[cityId]!.buildings).not.toContain('sacred_council');
  });

  it('refuses a national project past its build window', () => {
    const { state, cityId } = inEraThree(['sacred_grove']);
    expect(getRushBuyQuote(state, 'player', cityId)).toMatchObject({ available: false, reason: 'build-window-expired' });
    owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 1).map(tech => tech.id);
    expect(getRushBuyQuote(state, 'player', cityId).available).toBe(true);
  });
});

describe('rush-buy refuses an item its owner could not queue itself', () => {
  // A captured city keeps its captor's queue. The turn path drops what the new owner cannot build; rush-buy bought it.
  it('refuses a unit its owner cannot train', () => {
    const { state, cityId } = fixture('rush-unit-tech', { queue: ['archer'], progress: 10 });
    const civ = owned(state.civilizations, 'player');
    owned(civ, 'techState').completed = civ.techState.completed.filter(tech => tech !== 'archery');
    expect(getRushBuyQuote(state, 'player', cityId)).toMatchObject({ available: false, reason: 'no-longer-available' });
    owned(civ, 'techState').completed = [...civ.techState.completed, 'archery'];
    expect(getRushBuyQuote(state, 'player', cityId).available).toBe(true);
  });

  it('refuses rush-buy and completesFromOwnProduction when the owning civilization is eliminated', () => {
    const { state, cityId } = fixture('rush-eliminated', { queue: ['warrior'], progress: 1000, gold: 500 });
    expect(completesFromOwnProduction(state, 'player', cityId)).toBe(true);
    owned(state.civilizations, 'player').isEliminated = true;
    expect(completesFromOwnProduction(state, 'player', cityId)).toBe(false);
    const result = rushBuyActiveProduction(state, 'player', cityId, new EventBus());
    expect(result.success).toBe(false);
    expect(result.state).toBe(state);
  });
});

describe('rush-buy buys only what the turn would let complete (#1934)', () => {
  // The guard against the two drifting apart again: for every catalog item at the head of the queue, the quote refuses
  // it for a queue reason exactly when the turn's queue (`processCity`, called as the city-production phase calls it)
  // drops it. lh-veteran-medium: the turn dropped an inherited Sacred Council, rush-buy bought a second one.
  const QUEUE_REASONS = new Set([
    'obsoleted', 'no-longer-available', 'build-window-expired', 'already-built-elsewhere', 'coastal-access-lost', 'training-building-missing',
  ]);

  it.each([3, 8])('agrees with the turn on every building and unit at era %i', era => {
    const { state, cityId } = fixture(`rush-turn-parity-${era}`, { gold: 1_000_000 });
    const civ = owned(state.civilizations, 'player');
    owned(civ, 'techState').completed = TECH_TREE.filter(tech => tech.era <= era).map(tech => tech.id);
    state.builtNationalProjects = { 'player:sacred_council': { civId: 'player', cityId: 'city-elsewhere', eraBuilt: 3 } };
    const builtKeys = new Set(Object.keys(state.builtNationalProjects));
    const items = [...Object.keys(BUILDINGS), ...TRAINABLE_UNITS.map(unit => unit.type)];

    const disagreements: string[] = [];
    let dropped = 0;
    for (const itemId of items) {
      state.cities[cityId] = { ...state.cities[cityId]!, productionQueue: [itemId], productionProgress: 0 };
      const city = state.cities[cityId]!;
      const turn = processCity(city, state.map, 0, 0, buildProductionCostContext(state, 'player', cityId), civ.civType, builtKeys);
      const turnDrops = turn.droppedProductionItems.some(item => item.itemId === itemId);
      const reason = getRushBuyQuote(state, 'player', cityId).reason;
      const quoteRefuses = reason !== null && QUEUE_REASONS.has(reason);
      if (turnDrops) dropped++;
      if (turnDrops !== quoteRefuses) disagreements.push(`${itemId}: turn ${turnDrops ? 'drops' : 'keeps'}, quote ${reason ?? 'available'}`);
    }
    // Earned control: the sweep reaches items the turn drops, so agreement is not vacuous.
    expect(dropped).toBeGreaterThan(5);
    expect(disagreements).toEqual([]);
  });
});

