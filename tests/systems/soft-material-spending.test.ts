import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { grantTestResourceAccess } from '../helpers/resource-access-fixtures';
import { foundCity } from '@/systems/city-system';
import { selectSoftMaterialTerms } from '@/systems/soft-material-terms';
import {
  beginCityMaterialOccurrence,
  releaseCityMaterialCommitment,
  spendActiveMaterialRecipe,
} from '@/systems/city-production-materials';
import { getProductionCostForCivItem } from '@/systems/production-cost-context';
import { generateAIProductionCandidates } from '@/engine/ai/ai-production';
import { rushBuyActiveProduction } from '@/systems/rush-buy-system';
import { EventBus } from '@/kernel/event-bus';
import { getFreeQuantity } from '@/systems/resource-reserve-system';
import { resourceGoodId } from '@/systems/trade-good-definitions';
import { owned } from '../helpers/owned-state';

/**
 * #1507 MR10 — finite soft-material terms.
 *
 * A soft advantage is optional: it needs a real, finite stock allotment (or an
 * eligible Circular Manufacturing substitution), and one unit can never unlock
 * an unlimited number of discounts. Normal-cost production remains available.
 */

const coal = resourceGoodId('coal');

function cityWorld(options: { coalStock?: number; queue: string[] }): { state: WorkingState; cityId: string } {
  const state = createNewGame({ civType: 'generic', mapSize: 'small', opponentCount: 1, seed: `soft-${options.queue.join('-')}`, gameTitle: 'soft' });
  const civ = owned(state.civilizations, 'player');
  const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler');
  if (!settler) throw new Error('no settler');
  const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
  city.id = 'soft-city';
  city.productionQueue = [...options.queue];
  city.productionProgress = 0;
  city.productionMaterials = { queueRevision: 0, activeOccurrence: 0, commitment: null, softTerms: null };
  state.cities[city.id] = city;
  civ.cities = [city.id];
  civ.units = civ.units.filter(id => id !== settler.id);
  delete state.units[settler.id];
  owned(civ, 'techState').completed = ['steam-power', 'steel-production'];
  owned(civ, 'techState').currentResearch = 'natural-philosophy';
  state.currentPlayer = civ.id;
  grantTestResourceAccess(state, civ.id, ['coal']);
  state.materialReservesByCiv = {
    ...(state.materialReservesByCiv ?? {}),
    [civ.id]: {
      balances: options.coalStock ? { [coal]: { native: options.coalStock, imported: 0 } } : {},
      reservations: [],
      incoming: [],
      lastAccruedTurn: -1,
    },
  };
  return { state, cityId: city.id };
}

function aiFactoryWorld(coalStock: number): { state: GameState; cityId: string } {
  const state = createNewGame({ civType: 'generic', mapSize: 'small', opponentCount: 1, seed: `soft-ai-${coalStock}`, gameTitle: 'soft-ai' });
  const civ = owned(state.civilizations, 'ai-1');
  const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler');
  if (!settler) throw new Error('no settler');
  const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
  city.id = 'ai-soft-city';
  city.productionQueue = [];
  city.productionProgress = 0;
  city.productionMaterials = { queueRevision: 0, activeOccurrence: 0, commitment: null, softTerms: null };
  state.cities[city.id] = city;
  civ.cities = [city.id];
  civ.units = civ.units.filter(id => id !== settler.id);
  delete state.units[settler.id];
  owned(civ, 'techState').completed = ['steam-power', 'steel-production'];
  civ.isHuman = false;
  civ.gold = 1000;
  grantTestResourceAccess(state, civ.id, ['coal']);
  state.materialReservesByCiv = {
    ...(state.materialReservesByCiv ?? {}),
    [civ.id]: {
      balances: coalStock ? { [coal]: { native: coalStock, imported: 0 } } : {},
      reservations: [],
      incoming: [],
      lastAccruedTurn: -1,
    },
  };
  return { state, cityId: city.id };
}

function state(options: {
  techs?: string[];
  coalStock?: number;
  coalAccess?: boolean;
  circular?: boolean;
  circularChoice?: string;
} = {}): GameState {
  const techs = options.techs ?? ['steam-power'];
  const world = {
    currentPlayer: 'player',
    turn: 10,
    map: { width: 10, height: 10, tiles: {}, wrapsHorizontally: false, rivers: [] },
    cities: {},
    units: {},
    marketplace: { tradeRoutes: [] },
    civilizations: {
      player: {
        id: 'player',
        cities: [],
        units: [],
        isHuman: true,
        civType: 'generic',
        techState: { completed: techs, currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} },
        gold: 100,
        diplomacy: { atWarWith: [] },
      },
    },
    materialReservesByCiv: {
      player: {
        balances: options.coalStock ? { [coal]: { native: options.coalStock, imported: 0 } } : {},
        reservations: [],
        incoming: [],
        lastAccruedTurn: -1,
      },
    },
    ...(options.circular
      ? {
        builtNationalProjects: { 'player:circular_manufacturing_network': { civId: 'player', cityId: 'c', eraBuilt: 1 } },
        nationalProjectChoices: { 'player:circular_manufacturing_network': options.circularChoice ?? 'aluminum' },
      }
      : {}),
  } as unknown as WorkingState;

  if (options.coalAccess) {
    world.cities = {
      'soft-access-city': {
        id: 'soft-access-city',
        name: 'Soft Access',
        owner: 'player',
        position: { q: 0, r: 0 },
        ownedTiles: [],
        buildings: [],
        productionQueue: [],
      } as never,
    };
    owned(world.civilizations, 'player').cities = ['soft-access-city'];
    grantTestResourceAccess(world, 'player', ['coal']);
  }
  return world;
}

describe('#1507 MR10 — finite soft-material selection', () => {
  it('selects a five-unit coal term when the stock and access are real', () => {
    const selected = selectSoftMaterialTerms(state({ coalStock: 5, coalAccess: true }), 'player', 'factory');
    expect(selected).toMatchObject({
      multiplier: 0.8,
      rows: [{ goodId: coal, quantity: 5 }],
      substitutions: [],
    });
  });

  it('does not grant the discount with less than a full soft allotment', () => {
    const selected = selectSoftMaterialTerms(state({ coalStock: 4, coalAccess: true }), 'player', 'factory');
    expect(selected).toMatchObject({ multiplier: 1, rows: [], substitutions: [] });
  });

  it('leaves normal-cost production available without any coal', () => {
    const selected = selectSoftMaterialTerms(state({ coalStock: 0, coalAccess: false }), 'player', 'factory');
    expect(selected.multiplier).toBe(1);
    expect(selected.rows).toEqual([]);
  });

  it('uses Circular Manufacturing as a substitution without creating stock or a hard recipe row', () => {
    const selected = selectSoftMaterialTerms(
      state({ techs: [], circular: true, circularChoice: 'aluminum' }),
      'player',
      'jet_fighter',
    );
    expect(selected).toMatchObject({
      multiplier: 0.85,
      rows: [],
      substitutions: ['aluminum'],
    });
  });

  it('never lets the substitution satisfy a hard uranium weapon', () => {
    const selected = selectSoftMaterialTerms(
      state({ techs: ['nuclear-submarines'], circular: true, circularChoice: 'aluminum' }),
      'player',
      'missile_submarine',
    );
    expect(selected).toMatchObject({ multiplier: 1, rows: [], substitutions: [] });
  });

  it('prefers finite stock over substitution when both are available', () => {
    const selected = selectSoftMaterialTerms(
      state({ techs: ['steam-power'], coalStock: 5, coalAccess: true }),
      'player',
      'factory',
    );
    expect(selected.substitutions).toEqual([]);
    expect(selected.rows).toEqual([{ goodId: coal, quantity: 5 }]);
  });
});

describe('#1507 MR10 — frozen active soft terms', () => {
  it('reserves the finite coal allotment and freezes the active discount', () => {
    const { state, cityId } = cityWorld({ coalStock: 5, queue: ['factory'] });
    const activated = beginCityMaterialOccurrence(state, cityId);
    const city = activated.cities[cityId];

    expect(getFreeQuantity(fixtureValue(activated.materialReservesByCiv!.player), coal)).toBe(0);
    expect(fixtureValue(city).productionMaterials!.commitment?.softRows).toEqual([{ goodId: coal, quantity: 5 }]);
    expect(fixtureValue(city).productionMaterials!.softTerms).toMatchObject({
      itemId: 'factory',
      multiplier: 0.8,
      rows: [{ goodId: coal, quantity: 5 }],
    });
  });

  it('leaves a second item without free coal at normal cost and no reservation', () => {
    const { state, cityId } = cityWorld({ coalStock: 5, queue: ['factory', 'factory'] });
    const activated = beginCityMaterialOccurrence(state, cityId);
    expect(fixtureValue(activated.cities[cityId]).productionMaterials!.softTerms?.multiplier).toBe(0.8);

    // Promote the second item: the first occurrence's stock is released, so the new head can use it.
    const next = beginCityMaterialOccurrence(
      { ...activated, cities: { ...activated.cities, [cityId]: { ...fixtureValue(activated.cities[cityId]), productionQueue: ['factory', 'factory'] } } },
      cityId,
    );
    expect(fixtureValue(next.cities[cityId]).productionMaterials!.softTerms?.multiplier).toBe(0.8);
  });

  it('returns the soft allotment on release and spends it exactly once on completion', () => {
    const { state, cityId } = cityWorld({ coalStock: 5, queue: ['factory'] });
    const activated = beginCityMaterialOccurrence(state, cityId);
    expect(fixtureValue(activated.cities[cityId]).productionMaterials!.commitment).not.toBeNull();

    const released = releaseCityMaterialCommitment(activated, cityId);
    expect(getFreeQuantity(fixtureValue(released.materialReservesByCiv!.player), coal)).toBe(5);
    expect(fixtureValue(released.cities[cityId]).productionMaterials!.softTerms).toBeNull();

    const spent = spendActiveMaterialRecipe(activated, cityId);
    expect(spent.ok).toBe(true);
    expect(fixtureValue(spent.state.materialReservesByCiv!.player).balances[coal]).toEqual({ native: 0, imported: 0 });
    const again = spendActiveMaterialRecipe(spent.state, cityId);
    expect(again.ok).toBe(true);
    expect(fixtureValue(again.state.materialReservesByCiv!.player).balances[coal]).toEqual({ native: 0, imported: 0 });
  });

  it('lets only one of two active factories hold the same finite coal allotment', () => {
    const { state, cityId } = cityWorld({ coalStock: 5, queue: ['factory'] });
    const civ = owned(state.civilizations, 'player');
    const second = {
      ...fixtureValue(state.cities[cityId]),
      id: 'soft-city-2',
      position: { q: fixtureValue(state.cities[cityId]).position.q + 4, r: fixtureValue(state.cities[cityId]).position.r },
    };
    state.cities[second.id] = second;
    fixtureValue(civ).cities.push(second.id);
    state.cities[cityId] = { ...fixtureValue(state.cities[cityId]), productionQueue: ['factory'] };

    const first = beginCityMaterialOccurrence(state, cityId);
    const both = beginCityMaterialOccurrence(first, second.id);

    const firstTerm = fixtureValue(both.cities[cityId]).productionMaterials!.softTerms?.multiplier ?? 1;
    const secondTerm = fixtureValue(both.cities[second.id]).productionMaterials!.softTerms?.multiplier ?? 1;
    expect([firstTerm, secondTerm].filter(value => value < 1)).toHaveLength(1);
    expect(getFreeQuantity(fixtureValue(both.materialReservesByCiv!.player), coal)).toBe(0);
  });

  it('keeps the frozen term when unrelated access disappears', () => {
    const { state, cityId } = cityWorld({ coalStock: 5, queue: ['factory'] });
    const activated = beginCityMaterialOccurrence(state, cityId);
    const withoutAccess = {
      ...activated,
      marketplace: { ...activated.marketplace!, purchasedResources: [] },
    } as GameState;
    expect(fixtureValue(withoutAccess.cities[cityId]).productionMaterials!.softTerms?.multiplier).toBe(0.8);
    expect(fixtureValue(withoutAccess.cities[cityId]).productionMaterials!.softTerms?.rows).toEqual([{ goodId: coal, quantity: 5 }]);
  });

  it('rush-buys the active soft-discounted item and spends the allotment once', () => {
    const { state, cityId } = cityWorld({ coalStock: 5, queue: ['factory'] });
    const activated = beginCityMaterialOccurrence(state, cityId);
    owned(activated.civilizations, 'player').gold = 5000;
    const result = rushBuyActiveProduction(
      activated,
      'player',
      cityId,
      new EventBus(),
      { expectedOccurrence: fixtureValue(activated.cities[cityId]).productionMaterials!.activeOccurrence },
    );
    expect(result.success).toBe(true);
    expect(fixtureValue(result.state.cities[cityId]).buildings).toContain('factory');
    expect(fixtureValue(result.state.materialReservesByCiv!.player).balances[coal]).toEqual({ native: 0, imported: 0 });
  });

  it('AI candidate costing sees the finite soft discount', () => {
    const withCoal = aiFactoryWorld(5);
    const withoutCoal = aiFactoryWorld(0);
    const personality = { traits: [], warLikelihood: 0.2, diplomacyFocus: 0.4, expansionDrive: 0.2 };
    const discounted = generateAIProductionCandidates(
      withCoal.state, 'ai-1', withCoal.cityId, [], personality,
    ).find(candidate => candidate.itemId === 'factory');
    const normal = generateAIProductionCandidates(
      withoutCoal.state, 'ai-1', withoutCoal.cityId, [], personality,
    ).find(candidate => candidate.itemId === 'factory');
    expect(discounted).toBeDefined();
    expect(normal).toBeDefined();
    expect(discounted!.productionTurns).toBeLessThan(normal!.productionTurns);
  });

  it('prices the active snapshot in the canonical context and leaves other work at normal cost', () => {
    const { state, cityId } = cityWorld({ coalStock: 5, queue: ['factory'] });
    const noCoal = cityWorld({ coalStock: 0, queue: [] });
    noCoal.state.marketplace = { ...noCoal.state.marketplace!, purchasedResources: [] } as GameState['marketplace'];
    const normalCost = getProductionCostForCivItem(noCoal.state, 'player', noCoal.cityId, 'factory');

    const activated = beginCityMaterialOccurrence(state, cityId);
    const activeCost = getProductionCostForCivItem(activated, 'player', cityId, 'factory');
    expect(activeCost).toBe(Math.ceil(normalCost * 0.8));

    const afterAccessLoss = {
      ...activated,
      marketplace: { ...activated.marketplace!, purchasedResources: [] },
    } as GameState;
    expect(getProductionCostForCivItem(afterAccessLoss, 'player', cityId, 'factory')).toBe(activeCost);

    const secondCity = {
      ...fixtureValue(activated.cities[cityId]),
      id: 'soft-city-2',
      position: { q: fixtureValue(activated.cities[cityId]).position.q + 4, r: fixtureValue(activated.cities[cityId]).position.r },
      productionQueue: [],
    };
    const withSecond = { ...activated, cities: { ...activated.cities, [secondCity.id]: secondCity } };
    withSecond.civilizations = {
      ...withSecond.civilizations,
      player: { ...fixtureValue(withSecond.civilizations.player), cities: [...fixtureValue(withSecond.civilizations.player).cities, secondCity.id] },
    };
    expect(getProductionCostForCivItem(withSecond, 'player', secondCity.id, 'factory')).toBe(normalCost);
  });
});
