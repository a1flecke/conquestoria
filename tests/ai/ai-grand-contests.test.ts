import { describe, expect, it } from 'vitest';
import { EventBus } from '@/core/event-bus';
import type { GameState } from '@/core/types';
import { applyAIGrandContestDonations } from '@/ai/ai-grand-contests';
import { evaluateAILegacyPlan } from '@/ai/ai-legacy-pursuit';
import { getAITreasuryReserve } from '@/ai/ai-treasury';
import { getShownEconomicTreasuryTargetForViewer } from '@/systems/legacy-victory-presentation';
import { getEconomicStage3TreasuryThreshold } from '@/systems/legacy-victory-system';
import { getGoldToReachShare } from '@/systems/grand-contest-scoring';
import { ERA_8_TECHS, createContestGame, entrant, recordContestEvents, setActiveContest, setGold, setTechs, withEconomicStage } from '../helpers/grand-contest-fixture';

/**
 * #1693: an AI civilization in an open Grand Contest gives only what it can spare, aims for the medal its personality
 * wants, chases the published leader when that is affordable, and acts only through `donateToContest`. It reads its
 * rivals only through the published (once-per-round) standings, never their live gifts.
 */

const AI = 'ai-1';
const RIVAL = 'ai-2';
const WEALTH = 1000;

function contestFor(civType: string, extraGold: (state: GameState) => number): GameState {
  const state = createContestGame('ai-grand-contests');
  state.civilizations[AI] = { ...state.civilizations[AI]!, civType };
  setTechs(state, AI, ERA_8_TECHS);
  setTechs(state, RIVAL, ERA_8_TECHS);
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

function publish(state: GameState, civId: string, share: number): void {
  const contest = Object.values(state.grandContests!.active)[0]!;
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

  it("ignores a rival's same-round donation not yet published", () => {
    const state = contestFor('mongolia', s => reserveOf(s) + economicReserve(s) + 5000);
    const contest = Object.values(state.grandContests!.active)[0]!;
    contest.entrants[RIVAL] = { ...contest.entrants[RIVAL]!, donated: 400, lastDonationTurn: state.turn };
    publish(state, RIVAL, 0);
    expect(donated(applyAIGrandContestDonations(state, AI, new EventBus()))).toBe(needFor(state, 0.1));
  });

  it('does nothing without an entrant record or with the flag off', () => {
    const noEntrant = contestFor('greece', s => reserveOf(s) + economicReserve(s) + 5000);
    delete Object.values(noEntrant.grandContests!.active)[0]!.entrants[AI];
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
});
