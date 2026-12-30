import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { AI_REUNIFICATION_GOLD_RESERVE, getAITreasuryReserve, openGoldBudget, soldierPurpose, type GoldPurpose } from '@/engine/ai/ai-gold-budget';
import { getAiCrisisRemedyReserve } from '@/engine/ai/ai-crisis-response';
import { calculateCivEconomy, getRushBuyQuote } from '@/domain/economy/economy.queries';
import { EventBus } from '@/kernel/event-bus';
import { applyAIGoldSpending } from '@/engine/ai/ai-treasury';
import { createMicroBoard } from '../../helpers/micro-board';
import { owned } from '../../helpers/owned-state';

const AI = 'ai-1';
const DISCRETIONARY = ['gift', 'pirate-hire', 'purchase', 'soldier-purchase', 'contest', 'imports', 'upgrade'] as const satisfies readonly GoldPurpose[];

function board(gold: number, options: { outbreak?: boolean; war?: boolean } = {}): GameState {
  const state = createMicroBoard({
    turn: 40,
    civs: {
      player: { cities: [{ q: 8, r: 8 }], atWarWith: options.war ? [AI] : [] },
      [AI]: {
        cities: [{ q: 1, r: 5 }],
        // More soldiers than one city keeps for free, so there is upkeep to save for.
        units: Array.from({ length: 8 }, (_, n) => ['warrior', { q: n % 4 + 1, r: 5 + Math.floor(n / 4) }] as const),
        techs: ['bronze-working'],
        gold,
        atWarWith: options.war ? ['player'] : [],
      },
    },
  });
  if (options.outbreak) {
    const cityId = owned(owned(state.civilizations, AI), 'cities')[0]!;
    state.activeCrises = {
      'crisis-1': {
        id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: AI, cityIds: [cityId],
        quarantinedCityIds: [cityId], tileKeys: [], startedTurn: 0, stage: 'active', turnsInStage: 10,
      },
    };
  }
  return state;
}

describe('one gold budget (#2310)', () => {
  it('every discretionary payment leaves the upkeep and the cure the civilization is saving for', () => {
    const reserve = getAITreasuryReserve(board(0, { outbreak: true }), AI);
    expect(reserve).toBeGreaterThan(getAiCrisisRemedyReserve(board(0, { outbreak: true }), AI));
    for (const purpose of DISCRETIONARY) {
      expect(openGoldBudget(AI).affords(board(reserve + 9, { outbreak: true }), 10, purpose), purpose).toBe(false);
      expect(openGoldBudget(AI).spare(board(reserve, { outbreak: true }), purpose), purpose).toBeLessThanOrEqual(0);
    }
    expect(openGoldBudget(AI).affords(board(reserve + 10, { outbreak: true }), 10, 'purchase')).toBe(true);
  });

  it('a quest payment may use the upkeep reserve but never the cure', () => {
    const cure = getAiCrisisRemedyReserve(board(0, { outbreak: true }), AI);
    expect(openGoldBudget(AI).affords(board(cure + 10, { outbreak: true }), 10, 'quest')).toBe(true);
    expect(openGoldBudget(AI).affords(board(cure + 9, { outbreak: true }), 10, 'quest')).toBe(false);
  });

  it('buys a city back while a handful of gold is left', () => {
    expect(openGoldBudget(AI).affords(board(100 + AI_REUNIFICATION_GOLD_RESERVE), 100, 'reunification')).toBe(true);
    expect(openGoldBudget(AI).affords(board(99 + AI_REUNIFICATION_GOLD_RESERVE), 100, 'reunification')).toBe(false);
  });

  it('never spends gold it does not have', () => {
    for (const purpose of [...DISCRETIONARY, 'quest', 'reparations', 'reunification'] as const) {
      expect(openGoldBudget(AI).affords(board(5), 6, purpose), purpose).toBe(false);
    }
  });

  it('a new soldier waits for the upgrade of an old one, but not in a war', () => {
    const peace = board(1000);
    const war = board(1000, { war: true });
    expect(soldierPurpose(peace, AI)).toBe('soldier-purchase');
    expect(soldierPurpose(war, AI)).toBe('purchase');
    // A warrior in the city can be made a swordsman: with gold for one of the two, the raw recruit waits.
    const reserve = getAITreasuryReserve(peace, AI);
    const upgrade = 1000 - reserve - openGoldBudget(AI).spare(peace, 'soldier-purchase');
    expect(upgrade).toBeGreaterThan(0);
    const cost = upgrade + 1;
    expect(openGoldBudget(AI).affords(board(reserve + cost), cost, 'soldier-purchase')).toBe(false);
    expect(openGoldBudget(AI).affords(board(reserve + cost), cost, 'purchase')).toBe(true);
    expect(openGoldBudget(AI).affords(board(reserve + cost + upgrade), cost, 'soldier-purchase')).toBe(true);
  });

  it('a gift waits until what the cities are building could be bought as well', () => {
    const idle = board(1000);
    const cityId = owned(owned(idle.civilizations, AI), 'cities')[0]!;
    const building: GameState = {
      ...idle, cities: { ...idle.cities, [cityId]: { ...idle.cities[cityId]!, productionQueue: ['library'] } },
    };
    const quote = getRushBuyQuote(building, AI, cityId, calculateCivEconomy(building, AI));
    if (!quote.available) throw new Error(`no price for the library: ${quote.reason}`);
    const withGold = (state: GameState, gold: number): GameState => ({
      ...state, civilizations: { ...state.civilizations, [AI]: { ...state.civilizations[AI]!, gold } },
    });
    const enough = getAITreasuryReserve(idle, AI) + 10;
    expect(openGoldBudget(AI).affords(withGold(idle, enough), 10, 'gift')).toBe(true);
    expect(openGoldBudget(AI).affords(withGold(building, enough + quote.cost - 1), 10, 'gift')).toBe(false);
    expect(openGoldBudget(AI).affords(withGold(building, enough + quote.cost), 10, 'gift')).toBe(true);
    // The purchase itself does not wait for the gift.
    expect(openGoldBudget(AI).affords(withGold(building, enough + quote.cost - 10), quote.cost, 'purchase')).toBe(true);
  });

  it('forgets the upkeep once something was bought', () => {
    const budget = openGoldBudget(AI);
    const small = board(1000);
    const before = budget.spare(small, 'purchase');
    const civ = small.civilizations[AI]!;
    const extra = Array.from({ length: 12 }, (_, n) => `extra-${n}`);
    const grown = {
      ...small,
      units: { ...small.units },
      civilizations: { ...small.civilizations, [AI]: { ...civ, units: [...civ.units, ...extra] } },
    };
    for (const id of extra) {
      grown.units[id] = { ...Object.values(small.units).find(unit => unit.owner === AI)!, id };
    }
    expect(budget.spare(grown, 'purchase')).toBe(before);
    budget.upkeepChanged();
    expect(budget.spare(grown, 'purchase')).toBeLessThan(before);
  });

  it('is what rush-buying asks', () => {
    const state = board(0, { outbreak: true });
    const cityId = state.civilizations[AI]!.cities[0]!;
    const queued = (gold: number) => {
      const next = structuredClone(board(gold, { outbreak: true })) as ReturnType<typeof createMicroBoard>;
      owned(next.cities, cityId).productionQueue = ['settler'];
      return next;
    };
    const poor = queued(getAITreasuryReserve(state, AI) + 1);
    expect(applyAIGoldSpending(poor, AI, new EventBus())).toBe(poor);
    expect(applyAIGoldSpending(queued(5000), AI, new EventBus()).civilizations[AI]!.gold).toBeLessThan(5000);
  });
});
