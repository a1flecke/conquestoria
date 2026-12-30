import { workingStateOf, type WorkingState } from '@/core/working-state';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { applyAIGrandContestDonations } from '@/engine/ai/ai-grand-contests';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import * as contestActions from '@/domain/victory/grand-contest-actions.queries';
import * as rushBuy from '@/systems/rush-buy-system';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { evaluateAILegacyPlan } from '@/engine/ai/ai-legacy-pursuit';
import { getAITreasuryReserve } from '@/engine/ai/ai-gold-budget';
import { getShownEconomicTreasuryTargetForViewer } from '@/domain/victory/legacy-victory.view';
import { getEconomicStage3TreasuryThreshold } from '@/domain/victory/legacy-victory.queries';
import { getGoldToReachShare } from '@/domain/victory/grand-contest-scoring.queries';
import { getRushBuyQuote } from '@/domain/economy/economy.queries';
import { completesFromOwnProduction } from '@/systems/rush-buy-system';
import { ERA_8_TECHS, createContestGame, entrant, giveCapital, recordContestEvents, setActiveContest, setGold, setTechs, withEconomicStage } from '../../helpers/grand-contest-fixture';
import { owned, ownedContest } from '../../helpers/owned-state';

/**
 * #1693: an AI civilization in an open Grand Contest gives only what it can spare, aims for the medal its personality
 * wants, chases the published leader when that is affordable, and acts only through `donateToContest`. It reads its
 * rivals only through the published (once-per-round) standings, never their live gifts.
 */

const AI = 'ai-1';
const RIVAL = 'ai-2';
const WEALTH = 1000;

function contestFor(civType: string, extraGold: (state: GameState) => number): WorkingState {
  const state = createContestGame('ai-grand-contests');
  state.civilizations[AI] = { ...state.civilizations[AI]!, civType };
  setTechs(state, AI, ERA_8_TECHS);
  setTechs(state, RIVAL, ERA_8_TECHS);
  // The two have met, so each sees the other's published standing (the panel shows met rivals only).
  state.civilizations[AI] = { ...state.civilizations[AI]!, knownCivilizations: [RIVAL] };
  state.civilizations[RIVAL] = { ...state.civilizations[RIVAL]!, knownCivilizations: [AI] };
  setActiveContest(state, 'grand-exhibition', {
    closesAfterTurn: state.turn + 8,
    entrants: [entrant(AI, WEALTH, 0, state.turn), entrant(RIVAL, WEALTH, 0, state.turn)],
  });
  setGold(state, AI, 0);
  setGold(state, AI, extraGold(state));
  return state;
}

const reserveOf = (state: GameState) => getAITreasuryReserve(state, AI);
const donated = (state: GameState, civId = AI) => Object.values(state.grandContests!.active)[0]!.entrants[civId]!.donated;
const needFor = (state: GameState, share: number) =>
  getGoldToReachShare(Object.values(state.grandContests!.active)[0]!.entrants[AI]!, share);
const economicReserve = (state: GameState) =>
  evaluateAILegacyPlan(state, AI)?.preferredPath === 'economic' ? getShownEconomicTreasuryTargetForViewer(state, AI) ?? 0 : 0;

/** A trader at Economic stage 2, whose Goals Hub shows the stage-3 treasury target. */
function economicContest(extraGold: (state: GameState) => number): GameState {
  const state = contestFor('persia', () => 0);
  withEconomicStage(state, AI, 2);
  setGold(state, AI, extraGold(state));
  return state;
}

function publish(state: WorkingState, civId: string, share: number): void {
  const contest = ownedContest(state);
  contest.published = { ...contest.published, [civId]: { share, medal: share >= 0.1 ? 'bronze' : null } };
}

describe('AI Grand Contest donations (#1693)', () => {
  it('a trader with spare gold donates exactly enough for gold', () => {
    const state = contestFor('greece', s => reserveOf(s) + economicReserve(s) + 5000);
    const before = state.civilizations[AI]!.gold;
    const next = applyAIGrandContestDonations(state, AI, new EventBus());

    expect(donated(next)).toBe(needFor(state, 0.5));
    expect(next.civilizations[AI]!.gold).toBe(before - needFor(state, 0.5));
  });

  it('an aggressive AI stops at bronze', () => {
    const state = contestFor('mongolia', s => reserveOf(s) + economicReserve(s) + 5000);
    const next = applyAIGrandContestDonations(state, AI, new EventBus());
    expect(donated(next)).toBe(needFor(state, 0.1));
  });

  it('keeps the maintenance and crisis-cure reserve', () => {
    const atReserve = contestFor('babylon', s => reserveOf(s));
    expect(economicReserve(atReserve)).toBe(0);
    expect(applyAIGrandContestDonations(atReserve, AI, new EventBus())).toBe(atReserve);

    // Spare enough only for bronze: it gives exactly the bronze amount, never dipping into the reserve.
    const bronzeOnly = contestFor('babylon', s => reserveOf(s) + needFor(s, 0.1) + 1);
    const next = applyAIGrandContestDonations(bronzeOnly, AI, new EventBus());
    expect(donated(next)).toBe(needFor(bronzeOnly, 0.1));
    expect(next.civilizations[AI]!.gold).toBeGreaterThanOrEqual(reserveOf(bronzeOnly));
  });

  it('an AI pursuing the economic path keeps the stage-3 treasury', () => {
    const atThreshold = economicContest(s => reserveOf(s) + getEconomicStage3TreasuryThreshold(s, AI));
    expect(evaluateAILegacyPlan(atThreshold, AI)?.preferredPath).toBe('economic');
    expect(getShownEconomicTreasuryTargetForViewer(atThreshold, AI)).toBe(getEconomicStage3TreasuryThreshold(atThreshold, AI));
    expect(applyAIGrandContestDonations(atThreshold, AI, new EventBus())).toBe(atThreshold);

    const aboveThreshold = economicContest(s => reserveOf(s) + getEconomicStage3TreasuryThreshold(s, AI) + needFor(s, 0.5));
    expect(donated(applyAIGrandContestDonations(aboveThreshold, AI, new EventBus()))).toBe(needFor(aboveThreshold, 0.5));
  });

  it('keeps no stage-3 treasury the Goals Hub does not show yet (below Economic stage 2)', () => {
    const early = contestFor('persia', s => reserveOf(s) + needFor(s, 0.5));
    expect(evaluateAILegacyPlan(early, AI)?.preferredPath).toBe('economic');
    expect(getShownEconomicTreasuryTargetForViewer(early, AI)).toBeNull();
    expect(donated(applyAIGrandContestDonations(early, AI, new EventBus()))).toBe(needFor(early, 0.5));
  });

  it("keeps the gold to buy what its cities are building now: a young civ's treasury is its purchase budget", () => {
    // One rush-buy completes one item per city per turn, so gold left after this round's purchases still has to buy
    // the head each city builds next. Found in lh-late-era-medium: a one-city Era-9 start gave its founding treasury
    // to the turn-1 contest and could not afford the next unit for 30 rounds.
    const building = (extra: (s: GameState) => number): { state: GameState; cost: number } => {
      const state = contestFor('greece', () => 0);
      const cityId = giveCapital(state, AI);
      state.cities[cityId] = { ...state.cities[cityId]!, productionQueue: ['settler'], productionProgress: 0 };
      setGold(state, AI, 1_000_000);
      const quote = getRushBuyQuote(state, AI, cityId);
      expect(quote.available).toBe(true);
      expect(completesFromOwnProduction(state, AI, cityId)).toBe(false);
      setGold(state, AI, reserveOf(state) + economicReserve(state) + quote.cost + extra(state));
      return { state, cost: quote.cost };
    };

    const short = building(s => needFor(s, 0.5) - 1);
    const afterShort = applyAIGrandContestDonations(short.state, AI, new EventBus());
    expect(donated(afterShort)).toBeLessThan(needFor(short.state, 0.5));
    expect(afterShort.civilizations[AI]!.gold).toBeGreaterThanOrEqual(reserveOf(short.state) + short.cost);

    // Earned control: with the purchase covered too, it gives the full gift.
    const enough = building(s => needFor(s, 0.5));
    expect(donated(applyAIGrandContestDonations(enough.state, AI, new EventBus()))).toBe(needFor(enough.state, 0.5));
  });

  it('a whole AI turn decides its gift after refilling the queue a purchase emptied', () => {
    const state = contestFor('greece', () => 5000);
    const civ = state.civilizations[AI]!;
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    const cityId = giveCapital(state, AI, settler.position);
    for (const coord of [settler.position, ...hexNeighbors(settler.position)]) {
      const tile = owned(state, 'map').tiles[hexKey(coord)];
      if (tile && (tile.terrain === 'coast' || tile.terrain === 'ocean')) tile.terrain = 'plains';
    }
    state.civilizations[AI] = { ...state.civilizations[AI]!, units: civ.units.filter(id => id !== settler.id) };
    delete state.units[settler.id];
    // A monument, not a warrior: at era 8 a warrior is obsolete, and rush-buy refuses what the turn would drop.
    state.cities[cityId] = { ...state.cities[cityId]!, population: 4, productionQueue: ['monument'], productionProgress: 0 };

    const purchases: string[] = [];
    const queueAtGift: string[][] = [];
    const buy = rushBuy.rushBuyActiveProduction;
    const give = contestActions.donateToContest;
    const buySpy = vi.spyOn(rushBuy, 'rushBuyActiveProduction').mockImplementation((...args) => {
      const result = buy(...args);
      if (result.ok) purchases.push(args[2]);
      return result;
    });
    const giveSpy = vi.spyOn(contestActions, 'donateToContest').mockImplementation((...args) => {
      queueAtGift.push([...(args[0].cities[cityId]?.productionQueue ?? [])]);
      return give(...args);
    });
    try {
      processNonHumanMajorRound(state, new EventBus());
    } finally {
      buySpy.mockRestore();
      giveSpy.mockRestore();
    }

    // Earned controls: the purchase emptied the only queue, and the AI did give this turn.
    expect(purchases).toContain(cityId);
    expect(queueAtGift).toHaveLength(1);
    expect(queueAtGift[0]!.length).toBeGreaterThan(0);
  });

  it('chases the champion when it can beat the published leader', () => {
    const state = contestFor('mongolia', s => reserveOf(s) + economicReserve(s) + 5000);
    publish(state, RIVAL, 0.3);
    const next = applyAIGrandContestDonations(state, AI, new EventBus());
    expect(donated(next)).toBe(needFor(state, 0.31));

    // The chase is skipped when it is unaffordable; the ambition still stands.
    const poor = contestFor('mongolia', s => reserveOf(s) + economicReserve(s) + needFor(s, 0.2));
    publish(poor, RIVAL, 0.3);
    expect(donated(applyAIGrandContestDonations(poor, AI, new EventBus()))).toBe(needFor(poor, 0.1));
  });

  it('chases only a leader it has met, like a player who sees only met rivals', () => {
    const unmet = contestFor('mongolia', s => reserveOf(s) + economicReserve(s) + 5000);
    publish(unmet, RIVAL, 0.3);
    for (const civId of [AI, RIVAL]) unmet.civilizations[civId] = { ...unmet.civilizations[civId]!, knownCivilizations: [] };
    expect(donated(applyAIGrandContestDonations(unmet, AI, new EventBus()))).toBe(needFor(unmet, 0.1));

    // Earned control: once met, the same leader is chased.
    const met = contestFor('mongolia', s => reserveOf(s) + economicReserve(s) + 5000);
    publish(met, RIVAL, 0.3);
    expect(donated(applyAIGrandContestDonations(met, AI, new EventBus()))).toBe(needFor(met, 0.31));
  });

  it("ignores a rival's same-round donation not yet published", () => {
    const state = contestFor('mongolia', s => reserveOf(s) + economicReserve(s) + 5000);
    const contest = ownedContest(state);
    contest.entrants[RIVAL] = { ...contest.entrants[RIVAL]!, donated: 400, lastDonationTurn: state.turn };
    publish(state, RIVAL, 0);
    expect(donated(applyAIGrandContestDonations(state, AI, new EventBus()))).toBe(needFor(state, 0.1));
  });

  it('does nothing without an entrant record or with the flag off', () => {
    const noEntrant = contestFor('greece', s => reserveOf(s) + economicReserve(s) + 5000);
    delete ownedContest(noEntrant).entrants[AI];
    expect(applyAIGrandContestDonations(noEntrant, AI, new EventBus())).toBe(noEntrant);

    const flagOff = contestFor('greece', s => reserveOf(s) + economicReserve(s) + 5000);
    flagOff.settings = { ...flagOff.settings, grandContests: 'off' };
    expect(applyAIGrandContestDonations(flagOff, AI, new EventBus())).toBe(flagOff);

    const noContest = contestFor('greece', s => reserveOf(s) + economicReserve(s) + 5000);
    noContest.grandContests = { ...noContest.grandContests!, active: {} };
    expect(applyAIGrandContestDonations(noContest, AI, new EventBus())).toBe(noContest);
  });

  it('uses donateToContest: the donation is announced and gold moves only by the gift', () => {
    const state = contestFor('greece', s => reserveOf(s) + economicReserve(s) + 5000);
    const bus = new EventBus();
    const events = recordContestEvents(bus);
    const next = applyAIGrandContestDonations(state, AI, bus);

    expect(events.map(e => e.type)).toEqual(['grand-contest:donated']);
    expect(events[0]!.payload).toMatchObject({ civId: AI, amount: needFor(state, 0.5) });
    expect(state.civilizations[AI]!.gold - next.civilizations[AI]!.gold).toBe(donated(next));
    expect(Object.values(next.grandContests!.active)[0]!.entrants[AI]!.lastDonationTurn).toBe(state.turn);
  });

  it('raises an aggressive civ from bronze to gold once all owned cities have finished building (#2276)', () => {
    const state = contestFor('mongolia', () => 0);
    const cityId = giveCapital(state, AI);
    state.cities[cityId] = { ...state.cities[cityId]!, productionQueue: [], idleProduction: 'science' };
    setGold(state, AI, reserveOf(state) + economicReserve(state) + 5000);

    const next = applyAIGrandContestDonations(state, AI, new EventBus());
    expect(donated(next)).toBe(needFor(state, 0.5));

    // Control: while the capital is still building, the same aggressive civ stops at bronze.
    const stillBuilding = workingStateOf(state);
    stillBuilding.cities[cityId] = { ...stillBuilding.cities[cityId]!, productionQueue: ['monument'], idleProduction: undefined };
    expect(donated(applyAIGrandContestDonations(stillBuilding, AI, new EventBus()))).toBe(needFor(stillBuilding, 0.1));
  });

  it('releases the Economic stage-3 treasury reserve once stage 3 has already been achieved (#2276)', () => {
    const state = economicContest(s => reserveOf(s) + getEconomicStage3TreasuryThreshold(s, AI));
    expect(applyAIGrandContestDonations(state, AI, new EventBus())).toBe(state);

    const afterStage3: GameState = {
      ...state,
      legacyVictory: {
        milestonesByCiv: {
          [AI]: {
            economic: { highestStage: 3, stage1Turn: 10, stage2Turn: 20, stage3Turn: 30 },
            cultural: { highestStage: 0 },
            diplomatic: { highestStage: 0 },
          },
        },
      },
    };
    const next = applyAIGrandContestDonations(afterStage3, AI, new EventBus());
    expect(donated(next)).toBe(needFor(afterStage3, 0.5));
  });
});

