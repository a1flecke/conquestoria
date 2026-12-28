/**
 * The boards that give an AI civilization one rare decision to make. The strategy puzzles ask whether it is made, and the
 * playability runs count the action (`ai-usage-policy.ts`, #2309).
 */
import type { WorkingState } from '@/core/working-state';
import { EventBus } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { createBreakawayFromCity } from '@/systems/breakaway-system';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { refreshMarketOffers, setCommerceResourcePolicy } from '@/systems/resource-market-offers';
import { resourceGoodId } from '@/domain/resources/trade-goods.catalog';
import { createMicroBoard } from '../../../helpers/micro-board';
import { owned, ownedDiplomacy } from '../../../helpers/owned-state';
import { at, piece, scene } from './puzzle-harness';

/** The human iron mine offers the AI its iron under a trade agreement, and an AI caravan is free to fetch it. */
export function ironForSale() {
  const state = scene({
    width: 12, height: 12, turn: 40,
    tiles: { '2,5': { resource: 'iron', improvement: 'none', improvementTurnsLeft: 0 } },
    player: { cities: [at(2, 5)], techs: ['bronze-working', 'steel-production'] },
    ai: { cities: [at(7, 5)], techs: ['bronze-working', 'steel-production'], gold: 100 },
    pieces: [piece('caravan', 'caravan', 'ai-1', at(7, 5))],
  });
  const ai = owned(state.civilizations, 'ai-1');
  const seen = owned(ai, 'visibility').tiles;
  const city = Object.values(state.cities).find(candidate => candidate.owner === 'ai-1')!;
  state.cities[city.id] = { ...city, productionQueue: ['steel_mill'], productionProgress: 180 };
  for (const key of Object.keys(state.map.tiles)) seen[key] ??= 'fog';
  // The seller's city is in sight, so the AI knows where to send the caravan.
  seen['2,5'] = 'visible';
  ownedDiplomacy(ai).relationships['player'] = 10;
  const treaty = { type: 'trade_agreement', civA: 'ai-1', civB: 'player', turnsRemaining: -1 } as const;
  ownedDiplomacy(ai).treaties = [treaty];
  ownedDiplomacy(owned(state.civilizations, 'player')).treaties = [treaty];
  state.materialReservesByCiv = {
    player: { balances: { [resourceGoodId('iron')]: { native: 20, imported: 0 } }, reservations: [], incoming: [] },
  };
  return refreshMarketOffers(setCommerceResourcePolicy(state, {
    civId: 'player', goodId: resourceGoodId('iron'), protectedReserve: 0, partnerCivIds: ['ai-1'],
  })) as typeof state;
}

/** The AI has proof of who struck it, and the culprit has a partner who can be told. */
export function caughtSpy() {
  const state = createMicroBoard({
    width: 12, height: 12, turn: 40,
    civs: { player: { units: [], cities: [at(1, 1)] }, 'ai-1': { units: [], cities: [at(9, 9)] }, 'ai-2': { units: [], cities: [at(9, 1)] } },
  });
  const treaty = { type: 'trade_agreement', civA: 'player', civB: 'ai-2', turnsRemaining: -1 } as const;
  ownedDiplomacy(owned(state.civilizations, 'player')).treaties = [treaty];
  ownedDiplomacy(owned(state.civilizations, 'ai-2')).treaties = [treaty];
  state.espionage!['ai-1'] = {
    ...state.espionage!['ai-1']!,
    attributedIncidents: {
      strike: {
        id: 'strike', actorCivId: 'player', targetCivId: 'ai-1', cityId: 'city-1',
        missionType: 'cyber_attack', landedTurn: 39, tracedTurn: 40,
      },
    },
  };
  return state;
}

/** The AI's second city has seceded; the rest of the board is quiet. */
export function seceded(reunification: number, gold: number) {
  const state = scene({ width: 20, height: 20, turn: 20, player: { cities: [at(1, 1)] }, ai: { cities: [at(8, 8), at(14, 14)], gold } });
  const lost = Object.values(state.cities).find(city => hexKey(city.position) === '14,14')!;
  const after = createBreakawayFromCity(state, lost.id, new EventBus()) as ReturnType<typeof scene>;
  const breakawayId = `breakaway-${lost.id}`;
  const breakaway = after.civilizations[breakawayId]!;
  after.civilizations[breakawayId] = { ...breakaway, breakaway: { ...breakaway.breakaway!, reunification } };
  return after;
}

/** An enemy stands before the AI's one city, which is empty and has begun `building`. */
export function besieged(building: string): WorkingState {
  const state = scene({
    player: { cities: [at(1, 1)], atWarWith: ['ai-1'] }, ai: { cities: [at(7, 5)], techs: [BUILDINGS[building]!.techRequired!] },
    pieces: [piece('foe', 'swordsman', 'player', at(5, 5))],
  });
  const city = Object.values(state.cities).find(candidate => candidate.owner === 'ai-1')!;
  state.cities[city.id] = { ...city, productionQueue: [building] };
  return state;
}
