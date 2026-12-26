import { workingStateOf, type WorkingState } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameEvents, } from '@/core/types';
import { TECH_TREE } from '@/systems/tech-definitions';
import { withEconomicStage } from '../helpers/grand-contest-fixture';
import { evaluateLegacyPath, getEconomicStage3TreasuryThreshold } from '@/systems/legacy-victory-system';
import {
  canDonateToContest, donateToContest, GRAND_CONTEST_REFUSAL_COPY, GRAND_CONTEST_WARNING_COPY,
  type DonateRefusal, type DonateWarning,
} from '@/systems/grand-contest-actions';

// Grand Exhibition's entry tech (Engineering Exhibition) is era 8, so every tech up to era 8 is fully eligible.
const ERA_8_TECHS = TECH_TREE.filter(t => t.era <= 8).map(t => t.id);
const CONTEST_KEY = 'grand-exhibition#1';

interface Options { flag?: 'on' | 'off'; open?: boolean; entered?: boolean; completed?: string[]; gold?: number }

function contestState(options: Options = {}): WorkingState {
  const state = createNewGame({
    civType: 'rome', mapSize: 'small', opponentCount: 2, seed: 'grand-contest-actions', gameTitle: 'Contest',
  });
  const civId = state.currentPlayer;
  state.settings = { ...state.settings, grandContests: options.flag ?? 'on' };
  state.civilizations[civId] = {
    ...state.civilizations[civId]!,
    gold: options.gold ?? 1000,
    techState: { ...state.civilizations[civId]!.techState, completed: options.completed ?? ERA_8_TECHS },
  };
  state.grandContests = {
    active: options.open === false ? {} : {
      [CONTEST_KEY]: {
        id: CONTEST_KEY, contestId: 'grand-exhibition', edition: 1, openedTurn: state.turn,
        closesAfterTurn: state.turn + 9,
        entrants: options.entered === false ? {} : {
          [civId]: { civId, wealth: 2000, donated: 0, joinedTurn: state.turn, lastDonationTurn: null },
        },
        published: { [civId]: { share: 0, medal: null } },
      },
    },
    history: {},
    awards: [],
    nextOpenAfterTurn: 0,
  };
  return state;
}

/** One city and two trade routes. Two foreign partners reach economic stage 2 (one city keeps it off stage 3). */
function stageState(partners: 1 | 2): WorkingState {
  const state = contestState();
  return workingStateOf(withEconomicStage(state, state.currentPlayer, partners));
}

function recordDonations(bus: EventBus): GameEvents['grand-contest:donated'][] {
  const seen: GameEvents['grand-contest:donated'][] = [];
  bus.on('grand-contest:donated', e => seen.push(e));
  return seen;
}

describe('Grand Contest donation contract (#1693)', () => {
  it('refuses with feature-off when the flag is off', () => {
    const state = contestState({ flag: 'off' });
    expect(canDonateToContest(state, state.currentPlayer, 100)).toEqual({ ok: false, reason: 'feature-off' });
  });

  it('refuses no-open-contest', () => {
    const state = contestState({ open: false });
    expect(canDonateToContest(state, state.currentPlayer, 100)).toEqual({ ok: false, reason: 'no-open-contest' });
  });

  it('refuses not-yet-entered for an eligible civ without an entrant record', () => {
    const state = contestState({ entered: false });
    expect(canDonateToContest(state, state.currentPlayer, 100)).toEqual({ ok: false, reason: 'not-yet-entered' });
  });

  it('refuses below-era when the contest tech is known but the era floor is not reached', () => {
    const state = contestState({ completed: ['engineering-exhibition'] });
    expect(canDonateToContest(state, state.currentPlayer, 100)).toEqual({ ok: false, reason: 'below-era' });
  });

  it('refuses missing-tech when the era floor is reached but the contest tech is not', () => {
    const state = contestState({ completed: ERA_8_TECHS.filter(id => id !== 'engineering-exhibition') });
    expect(canDonateToContest(state, state.currentPlayer, 100)).toEqual({ ok: false, reason: 'missing-tech' });
  });

  it('refuses eliminated for an eliminated civ', () => {
    const state = contestState();
    state.civilizations[state.currentPlayer] = { ...state.civilizations[state.currentPlayer]!, isEliminated: true };
    expect(canDonateToContest(state, state.currentPlayer, 100)).toEqual({ ok: false, reason: 'eliminated' });
  });

  it('refuses invalid-amount for 0, -5, 2.5 and NaN', () => {
    const state = contestState();
    for (const amount of [0, -5, 2.5, Number.NaN]) {
      expect(canDonateToContest(state, state.currentPlayer, amount)).toEqual({ ok: false, reason: 'invalid-amount' });
    }
  });

  it('refuses insufficient-gold for more than the treasury', () => {
    const state = contestState({ gold: 300 });
    expect(canDonateToContest(state, state.currentPlayer, 301)).toEqual({ ok: false, reason: 'insufficient-gold' });
    expect(canDonateToContest(state, state.currentPlayer, 300)).toMatchObject({ ok: true });
  });

  it('donating debits the treasury exactly and raises donated and lastDonationTurn', () => {
    const state = contestState({ gold: 1000 });
    const civId = state.currentPlayer;
    const result = donateToContest(state, civId, 250, new EventBus());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.civilizations[civId]!.gold).toBe(750);
    const entrant = result.state.grandContests!.active[CONTEST_KEY]!.entrants[civId]!;
    expect(entrant.donated).toBe(250);
    expect(entrant.lastDonationTurn).toBe(state.turn);
    expect(state.civilizations[civId]!.gold).toBe(1000);
    expect(state.grandContests!.active[CONTEST_KEY]!.entrants[civId]!.donated).toBe(0);
  });

  it('donating does not change published', () => {
    const state = contestState();
    const result = donateToContest(state, state.currentPlayer, 500, new EventBus());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.grandContests!.active[CONTEST_KEY]!.published)
      .toEqual(state.grandContests!.active[CONTEST_KEY]!.published);
  });

  it('warns but allows when the donation would drop an economic stage-2 civ below the stage-3 treasury', () => {
    const state = stageState(2);
    const civId = state.currentPlayer;
    const threshold = getEconomicStage3TreasuryThreshold(state, civId);
    state.civilizations[civId] = { ...state.civilizations[civId]!, gold: threshold + 100 };
    expect(evaluateLegacyPath(state, civId, 'economic').liveStage).toBe(2);
    expect(canDonateToContest(state, civId, 101))
      .toEqual({ ok: true, contestId: 'grand-exhibition', warnings: ['economic-victory-threshold'] });
    expect(canDonateToContest(state, civId, 100))
      .toEqual({ ok: true, contestId: 'grand-exhibition', warnings: [] });
    expect(donateToContest(state, civId, 101, new EventBus()).ok).toBe(true);
  });

  it('no warning for a civ at economic stage 1', () => {
    const state = stageState(1);
    const civId = state.currentPlayer;
    const threshold = getEconomicStage3TreasuryThreshold(state, civId);
    state.civilizations[civId] = { ...state.civilizations[civId]!, gold: threshold + 100 };
    expect(evaluateLegacyPath(state, civId, 'economic').liveStage).toBe(1);
    expect(canDonateToContest(state, civId, 500))
      .toEqual({ ok: true, contestId: 'grand-exhibition', warnings: [] });
  });

  it('emits grand-contest:donated exactly once per successful donation and never on refusal', () => {
    const state = contestState({ gold: 1000 });
    const bus = new EventBus();
    const seen = recordDonations(bus);
    const result = donateToContest(state, state.currentPlayer, 100, bus);
    expect(seen).toEqual([{ civId: state.currentPlayer, contestId: 'grand-exhibition', edition: 1, amount: 100 }]);
    expect(donateToContest(state, state.currentPlayer, 5000, bus)).toEqual({ ok: false, reason: 'insufficient-gold' });
    expect(donateToContest(contestState({ flag: 'off' }), state.currentPlayer, 100, bus).ok).toBe(false);
    expect(seen).toHaveLength(1);
    expect(result.ok).toBe(true);
  });

  it('every DonateRefusal and DonateWarning has non-empty copy', () => {
    const refusals: Record<DonateRefusal, true> = {
      'feature-off': true, 'no-open-contest': true, eliminated: true, 'below-era': true, 'missing-tech': true,
      'not-yet-entered': true, 'invalid-amount': true, 'insufficient-gold': true,
    };
    const warnings: Record<DonateWarning, true> = { 'economic-victory-threshold': true };
    for (const reason of Object.keys(refusals) as DonateRefusal[]) {
      expect(GRAND_CONTEST_REFUSAL_COPY[reason].trim().length, reason).toBeGreaterThan(0);
    }
    for (const warning of Object.keys(warnings) as DonateWarning[]) {
      expect(GRAND_CONTEST_WARNING_COPY[warning].trim().length, warning).toBeGreaterThan(0);
    }
    expect(GRAND_CONTEST_REFUSAL_COPY['not-yet-entered']).toBe('You can join at the end of this turn.');
  });

  it('refuses donations when civilization gold is non-finite', () => {
    const state = contestState({ gold: Number.NaN });
    expect(canDonateToContest(state, state.currentPlayer, 50)).toEqual({ ok: false, reason: 'insufficient-gold' });
  });

  it('sanitizes non-finite entrant.donated before adding a donation', () => {
    const base = contestState({ gold: 500 });
    const civId = base.currentPlayer;
    const contest = base.grandContests!.active[CONTEST_KEY]!;
    const state = {
      ...base,
      grandContests: {
        ...base.grandContests!,
        active: {
          ...base.grandContests!.active,
          [CONTEST_KEY]: {
            ...contest,
            entrants: {
              ...contest.entrants,
              [civId]: { ...contest.entrants[civId]!, donated: Number.NaN },
            },
          },
        },
      },
    };
    const result = donateToContest(state, civId, 100, new EventBus());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.grandContests!.active[CONTEST_KEY]!.entrants[civId]!.donated).toBe(100);
  });
});

