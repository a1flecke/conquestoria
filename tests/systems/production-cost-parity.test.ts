import type { WorkingState } from '@/core/working-state';
import type { Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { City, } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { processCity } from '@/domain/cities/city.turn';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { getProductionCostForItem, getSettlerProductionCost } from '@/domain/production/production-cost.queries';
import { ECONOMY_RULES, getRushBuyQuote } from '@/domain/economy/economy.queries';
import { canUpgradeUnit, evaluateUnitUpgrade } from '@/systems/unit-upgrade-system';
import { processAIResourceMarketplace } from '@/engine/ai/ai-resource-marketplace';
import { resolveCivilizationEra, resolveWorldAge } from '@/domain/research/civilization-era.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { buildProductionCostContext } from '@/domain/cities/city-production-cost.queries';
import { hexKey } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

const LAGGARD = 'player';

function techsThroughEra(era: number): string[] {
  return TECH_TREE.filter(tech => tech.era <= era).map(tech => tech.id);
}

/**
 * Four major civilizations: three advanced through era 5, one (`player`) left in era 1.
 * `resolveWorldAge` needs a majority, so a two-civ fixture collapses World Age back onto
 * the laggard's own era and hides every bug in this file (#984).
 */
function laggardWorldState(seed: string): WorkingState {
  const state = createNewGame({
    civType: 'rome',
    seed,
    mapSize: 'medium',
    opponentCount: 3,
    gameTitle: 'production-cost-parity',
  });
  const advanced = techsThroughEra(5);
  for (const civ of Object.values(state.civilizations)) {
    if (civ.id === LAGGARD) continue;
    owned(civ, 'techState').completed = [...advanced];
  }
  state.era = resolveWorldAge(state);
  return state;
}

function laggardCity(state: WorkingState): Draft<City> {
  const civ = owned(state.civilizations, LAGGARD);
  const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
  const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
  state.cities[city.id] = city;
  civ.cities = [city.id];
  return city;
}

describe('#984 — World Age must never price production', () => {
  it('the fixture really separates World Age from the laggard civ era', () => {
    const state = laggardWorldState('era-split');
    expect(Object.keys(state.civilizations).length).toBeGreaterThanOrEqual(3);
    expect(state.era).toBe(5);
    expect(resolveCivilizationEra(fixtureValue(state.civilizations[LAGGARD]).techState.completed)).toBe(1);
  });

  it('a settler costs the laggard civ its own era price, not the World Age price', () => {
    const state = laggardWorldState('settler-era');
    const city = laggardCity(state);
    const completedTechs = fixtureValue(state.civilizations[LAGGARD]).techState.completed;

    const civEraCost = getProductionCostForItem('settler', {
      city,
      era: resolveCivilizationEra(completedTechs),
      completedTechs,
    });
    // World Age can no longer be supplied to the context at all (compile
    // error since #1016/#1017); the old inflation shape survives only as a
    // numeric fact about the raw formula tier, which stays plain `number`.
    const worldAgeCost = getSettlerProductionCost(state.era);

    // Guards the fixture: if these ever coincide the regressions below prove nothing.
    expect(worldAgeCost).toBeGreaterThan(civEraCost);
  });
});

describe('#984 — national-project discounts reach every production consumer', () => {
  function musterGroundState(seed: string, ownsCopper: boolean): { state: WorkingState; city: Draft<City> } {
    const state = laggardWorldState(seed);
    const city = laggardCity(state);
    city.productionQueue = ['axeman'];
    city.productionProgress = 0;
    // `stone-weapons` unlocks the axeman and reveals copper, and is few enough
    // era-1 techs to leave the civ in era 1 while World Age sits at 5.
    owned(owned(state.civilizations, LAGGARD), 'techState').completed = ['stone-weapons'];
    // Tribal Muster Ground: era-1/2 melee units train 10% cheaper empire-wide.
    state.builtNationalProjects = {
      ...(state.builtNationalProjects ?? {}),
      [`${LAGGARD}:tribal_muster_ground`]: { civId: LAGGARD, eraBuilt: 1, turn: 1 } as never,
    };
    // A resource on the city centre is granted by tech alone, no improvement.
    fixtureValue(owned(state, 'map').tiles[hexKey(city.position)]).resource = ownsCopper ? 'copper' : null;
    return { state, city };
  }

  it('processCity completes an axeman at the discounted cost the city panel already displays', () => {
    const { state, city } = musterGroundState('np-processcity', true);
    const base = TRAINABLE_UNITS.find(unit => unit.type === 'axeman')!.cost;
    const discounted = Math.ceil(base * 0.9);
    expect(discounted).toBeLessThan(base);

    const result = processCity(
      { ...city, productionProgress: 0 },
      state.map,
      0,
      discounted,
      buildProductionCostContext(state, LAGGARD, city.id),
      fixtureValue(state.civilizations[LAGGARD]).civType,
    );

    expect(result.completedUnit).toBe('axeman');
  });

  function withCopperSeller(state: WorkingState, _city: City): string {
    const seller = owned(state.civilizations, 'ai-1');
    const sellerSettler = seller.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    const sellerCity = foundCity(seller.id, sellerSettler.position, state.map, state.idCounters);
    state.cities[sellerCity.id] = sellerCity;
    seller.cities = [sellerCity.id];
    const sellerTile = fixtureValue(owned(state, 'map').tiles[hexKey(sellerCity.position)]);
    sellerTile.resource = 'copper';
    sellerTile.improvement = 'none';
    sellerTile.improvementTurnsLeft = 0;
    const laggard = owned(state.civilizations, LAGGARD);
    laggard.gold = 500;
    ownedDiplomacy(laggard).relationships[seller.id] = 10;
    return seller.id;
  }

  it('withholds the purchase even when the discounted cost fits the withdrawn 10-turn window (#1498)', () => {
    const { state, city } = musterGroundState('np-marketplace', false);
    withCopperSeller(state, city);
    // 1 production/turn. Undiscounted 22 leaves 11 turns of work; the real discounted 20 leaves 9
    // and used to fit the 10-turn access window. MR01 withholds instant access regardless.
    city.productionProgress = 11;

    const result = processAIResourceMarketplace(state, LAGGARD);
    expect((result.marketplace as { purchasedResources?: unknown } | undefined)?.purchasedResources ?? []).toEqual([]);
    expect(fixtureValue(result.civilizations[LAGGARD]).gold).toBe(fixtureValue(state.civilizations[LAGGARD]).gold);
  });

  it('withholds the purchase when the cost cannot fit the window either', () => {
    const { state, city } = musterGroundState('np-marketplace-negative', false);
    withCopperSeller(state, city);
    // No banked progress: 20 turns of work at 1 production/turn, well past the withdrawn window.
    city.productionProgress = 0;

    const result = processAIResourceMarketplace(state, LAGGARD);
    expect((result.marketplace as { purchasedResources?: unknown } | undefined)?.purchasedResources ?? []).toEqual([]);
    expect(fixtureValue(result.civilizations[LAGGARD]).gold).toBe(fixtureValue(state.civilizations[LAGGARD]).gold);
  });
});

describe('#984 — unit upgrades use the owning civilization production context', () => {
  it('a ballista → cannon upgrade honours the cannon-casting tech discount', () => {
    const state = laggardWorldState('upgrade-tech-discount');
    const city = laggardCity(state);
    const civ = owned(state.civilizations, LAGGARD);
    owned(civ, 'techState').completed = [...techsThroughEra(5)];
    civ.gold = 5000;

    const ballista = createUnit('ballista', LAGGARD, city.position, state.idCounters);
    state.units[ballista.id] = ballista;
    civ.units = [...civ.units, ballista.id];

    const completedTechs = civ.techState.completed;
    const discountedCannon = getProductionCostForItem('cannon', { city, completedTechs, era: resolveCivilizationEra(completedTechs) });
    const plainCannon = getProductionCostForItem('cannon', { city });
    expect(discountedCannon).toBeLessThan(plainCannon);

    const evaluation = evaluateUnitUpgrade(state, ballista.id, 'cannon');
    expect(evaluation.cost).toBe(Math.ceil(discountedCannon * 0.5));
  });
  it('the city panel quotes exactly what the upgrade executor charges', () => {
    const state = laggardWorldState('upgrade-evaluator-parity');
    const city = laggardCity(state);
    const civ = owned(state.civilizations, LAGGARD);
    owned(civ, 'techState').completed = [...techsThroughEra(5)];
    civ.gold = 5000;
    const ballista = createUnit('ballista', LAGGARD, city.position, state.idCounters);
    state.units[ballista.id] = ballista;
    civ.units = [...civ.units, ballista.id];

    const panelQuote = canUpgradeUnit(
      ballista,
      city.id,
      state.cities,
      buildProductionCostContext(state, LAGGARD, city.id),
      civ.gold,
    );
    const charged = evaluateUnitUpgrade(state, ballista.id, 'cannon');

    expect(panelQuote.targetType).toBe('cannon');
    expect(panelQuote.cost).toBe(charged.cost);
    // Both are below half the bare catalog price, so this is a parity assertion
    // with teeth: the Cannon Casting discount reaches the panel quote and the
    // charged price alike, rather than the two agreeing on an undiscounted cost.
    expect(panelQuote.cost).toBeLessThan(Math.ceil(getProductionCostForItem('cannon') * 0.5));
  });
});

describe('#984 — rush buy prices what the city actually has to produce', () => {
  it('quotes the Herding Insight discount processCity already completes at', () => {
    const state = laggardWorldState('rush-buy-parity');
    const city = laggardCity(state);
    const civ = owned(state.civilizations, LAGGARD);
    owned(civ, 'techState').completed = ['stone-weapons', 'horseback-riding'];
    civ.gold = 5000;
    city.productionQueue = ['beast_handler'];
    city.productionProgress = 0;
    state.stampedes = {
      ...(state.stampedes ?? {}),
      [LAGGARD]: {
        phase: 'resolved',
        outcome: 'contained',
        rewardGranted: true,
        herdingInsight: { expiresTurn: state.turn + 10 },
      } as never,
    };

    const base = TRAINABLE_UNITS.find(unit => unit.type === 'beast_handler')!.cost;
    const discounted = Math.ceil(base * 0.8);
    expect(discounted).toBeLessThan(base);

    // The authoritative completion threshold already honours the charge.
    const processed = processCity(
      { ...city, productionProgress: 0 },
      state.map,
      0,
      discounted,
      buildProductionCostContext(state, LAGGARD, city.id),
      civ.civType,
    );
    expect(processed.completedUnit).toBe('beast_handler');

    const quote = getRushBuyQuote(state, LAGGARD, city.id);
    expect(quote.available).toBe(true);
    expect(quote.cost).toBe(Math.ceil(discounted * ECONOMY_RULES.rushBuyMultiplier));
  });
});
