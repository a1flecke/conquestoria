import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { getAIProcurementTerms, processAIResourceMarketplace } from '@/engine/ai/ai-resource-marketplace';
import { refreshMarketOffers, setCommerceResourcePolicy } from '@/domain/economy/resource-market-offers.commands';
import { resourceGoodId } from '@/domain/resources/trade-goods.catalog';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

describe('processAIResourceMarketplace — MR01 containment (#1498)', () => {
  it('does not buy instant resource access even when every legacy purchase condition holds', () => {
    // Widest-open fixture, kept from the pre-containment regression: the AI has gold, the required
    // technology, a missing hard input on an otherwise eligible candidate, a peaceful known seller
    // with the resource, and a cost that fits the old 10-turn window. Before MR01 this bought.
    const state = createNewGame(undefined, 'ai-resource-candidate', 'small');
    const ai = owned(state.civilizations, 'ai-1');
    const player = owned(state.civilizations, 'player');
    const aiSettler = fixtureValue(ai).units.map(id => state.units[id]).find(unit => unit?.type === 'settler');
    const playerSettler = fixtureValue(player).units.map(id => state.units[id]).find(unit => unit?.type === 'settler');
    if (!aiSettler || !playerSettler || !state.marketplace) throw new Error('missing setup state');

    const aiCity = foundCity(fixtureValue(ai).id, aiSettler.position, state.map, state.idCounters);
    aiCity.productionProgress = 180;
    aiCity.productionQueue = ['steel_mill'];
    state.cities[aiCity.id] = aiCity;
    fixtureValue(ai).cities = [aiCity.id];
    fixtureValue(ai).gold = 100;
    owned(fixtureValue(ai), 'techState').completed = ['bronze-working', 'steel-production'];
    fixtureValue(owned(state, 'map').tiles[hexKey(aiCity.position)]).resource = null;

    const sellerCity = foundCity(fixtureValue(player).id, playerSettler.position, state.map, state.idCounters);
    state.cities[sellerCity.id] = sellerCity;
    fixtureValue(player).cities = [sellerCity.id];
    owned(fixtureValue(player), 'techState').completed = ['bronze-working', 'steel-production'];
    const sellerTile = fixtureValue(owned(state, 'map').tiles[hexKey(sellerCity.position)]);
    sellerTile.resource = 'iron';
    sellerTile.improvement = 'none';
    sellerTile.improvementTurnsLeft = 0;
    ownedDiplomacy(fixtureValue(ai)).relationships[fixtureValue(player).id] = 10;

    const result = workingStateOf(processAIResourceMarketplace(state, fixtureValue(ai).id));

    // #1509 MR12: the AI writes only a conservative standing procurement policy; it buys nothing
    // until a real trader loads at a permitted supplier.
    expect(result).not.toBe(state);
    expect((result.marketplace as { purchasedResources?: unknown } | undefined)?.purchasedResources ?? []).toEqual([]);
    expect(fixtureValue(result.civilizations[fixtureValue(ai).id]).gold).toBe(100);
    expect(result.commerceMarket?.procurementByCiv?.[fixtureValue(ai).id]).toMatchObject({
      maxUnitPrice: 50,
      treasuryFloor: 50,
      roundBudget: 33,
    });

    // A permitted, knowledgeable supplier makes the same conservative terms available to the route
    // the AI establishes later; no stock moves yet.
    ownedDiplomacy(fixtureValue(ai)).treaties = [{ type: 'trade_agreement', civA: fixtureValue(ai).id, civB: fixtureValue(player).id, turnsRemaining: -1 }];
    result.materialReservesByCiv = {
      [fixtureValue(player).id]: {
        balances: { [resourceGoodId('iron')]: { native: 20, imported: 0 } },
        reservations: [],
        incoming: [],
      },
    };
    const withPolicy = setCommerceResourcePolicy(result, {
      civId: fixtureValue(player).id,
      goodId: resourceGoodId('iron'),
      protectedReserve: 0,
      partnerCivIds: [fixtureValue(ai).id],
    });
    const refreshed = refreshMarketOffers(withPolicy);
    const terms = getAIProcurementTerms(refreshed, fixtureValue(ai).id, sellerCity.id);
    expect(terms?.orders[0]).toMatchObject({
      goodId: resourceGoodId('iron'),
      targetQuantity: 10,
    });
  });
});
