import { describe, expect, it } from 'vitest';
import type { ExecutePreparedMajorCivPlan, PrepareMajorCivPlan, PreparedMajorCivPlan } from '@/engine/ai/ai-prepared-turn';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import type { AIForceDemand } from '@/engine/ai/ai-unit-assignment';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { SCORECARD_CATEGORY_IDS, type ScorecardCategoryId, type ScorecardCount } from './ai-quality-scorecard';
import {
  arenaRoundOptions,
  assignArenaSeats,
  decideArenaWinner,
  seatOf,
  speakingOlderDemands,
  summarizeArena,
  type ArenaAI,
  type ArenaGameResult,
  type ArenaSideResult,
} from './arena-match';

function categories(mistakes = 0, opportunities = 0): Record<ScorecardCategoryId, ScorecardCount> {
  return Object.fromEntries(SCORECARD_CATEGORY_IDS.map(id => [id, { mistakes, opportunities }])) as
    Record<ScorecardCategoryId, ScorecardCount>;
}

function side(overrides: Partial<ArenaSideResult> = {}): ArenaSideResult {
  return {
    civIds: [], livingCivs: 2, cities: 4, population: 20, completedTechs: 30, capturesMade: 0,
    mistakeIndex: 0, categories: categories(), ...overrides,
  };
}

function game(winner: ArenaGameResult['winner'], challenge: ArenaGameResult['challenge'] = 'standard'): ArenaGameResult {
  return {
    seed: `g-${challenge}`, challenge, swapped: false, roundsCompleted: 150, winner,
    sides: { current: side(), baseline: side() }, neutralCivIds: [],
  };
}

describe('arena seats', () => {
  it('alternates sorted civs between the sides and swaps them on request', () => {
    expect(assignArenaSeats(['player', 'ai-2', 'ai-1', 'ai-3'], false))
      .toEqual({ 'ai-1': 'current', 'ai-2': 'baseline', 'ai-3': 'current', player: 'baseline' });
    expect(assignArenaSeats(['player', 'ai-2', 'ai-1', 'ai-3'], true))
      .toEqual({ 'ai-1': 'baseline', 'ai-2': 'current', 'ai-3': 'baseline', player: 'current' });
  });

  it('refuses an odd number of civilizations, which would give one side an extra civ', () => {
    expect(() => assignArenaSeats(['ai-1', 'ai-2', 'player'], false)).toThrow(/even number/);
  });

  it('treats a civilization founded mid-game as neutral', () => {
    expect(seatOf({ 'ai-1': 'current' }, 'breakaway-ai-1')).toBe('neutral');
  });
});

describe('arena round dispatch', () => {
  function recordingAI(name: string, log: string[]): ArenaAI {
    const prepare: PrepareMajorCivPlan = (_snapshot, civId) => {
      log.push(`${name}:prepare:${civId}`);
      return { civId } as PreparedMajorCivPlan;
    };
    const executePrepared: ExecutePreparedMajorCivPlan = (state, prepared) => {
      log.push(`${name}:execute:${prepared.civId}`);
      return { state } as ReturnType<ExecutePreparedMajorCivPlan>;
    };
    return { prepare, executePrepared };
  }

  it('plans and plays each civ with its own side\'s AI, and a neutral civ with the current AI', () => {
    const log: string[] = [];
    const options = arenaRoundOptions(
      () => ({ 'ai-1': 'current', 'ai-2': 'baseline' }),
      { current: recordingAI('current', log), baseline: recordingAI('baseline', log) },
    );
    const state = {} as GameState;
    for (const civId of ['ai-1', 'ai-2', 'rebel-1']) {
      const prepared = options.prepare!(state, civId);
      options.executePrepared!(state, prepared, new EventBus());
    }
    expect(log).toEqual([
      'current:prepare:ai-1', 'current:execute:ai-1',
      'baseline:prepare:ai-2', 'baseline:execute:ai-2',
      'current:prepare:rebel-1', 'current:execute:rebel-1',
    ]);
  });

  it('reads seats on every call, so seats assigned after the options are built still apply', () => {
    const log: string[] = [];
    let seats: Record<string, 'current' | 'baseline'> = {};
    const options = arenaRoundOptions(() => seats, {
      current: recordingAI('current', log), baseline: recordingAI('baseline', log),
    });
    seats = { 'ai-1': 'baseline' };
    options.prepare!({} as GameState, 'ai-1');
    expect(log).toEqual(['baseline:prepare:ai-1']);
  });
});

describe('a frozen AI from before #2299', () => {
  /** What the older AI's turn is handed for one order, after the current scheduler has checked its sources. */
  function ordersHandedBack(sourcePlanIds: string[]): unknown[] {
    const state = createNewGame({ civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'older orders', seed: 'older-orders' });
    const olderOrder = { role: 'frontline', desired: 2, assigned: 1, missing: 1, priority: 90, sourcePlanIds };
    const handedBack: unknown[] = [];
    processNonHumanMajorRound(state, new EventBus(), speakingOlderDemands({
      prepare: (snapshot, civId) => ({
        ...prepareMajorCivStrategicPlan(snapshot, civId),
        // The older shape is exactly what today's type cannot describe.
        forceDemands: [olderOrder as unknown as AIForceDemand],
      }),
      executePrepared: (working, prepared) => {
        expect(prepared.assignments.forceDemands).toEqual(prepared.forceDemands);
        handedBack.push(...prepared.forceDemands);
        return { state: working } as ReturnType<ExecutePreparedMajorCivPlan>;
      },
    }));
    return handedBack;
  }

  it('gets back every order whose source still stands, in its own words', () => {
    const lasting = ['domination-threat:player', 'home-guard', 'observed-armor'];
    expect(ordersHandedBack(lasting)).toEqual([expect.objectContaining({ role: 'frontline', sourcePlanIds: lasting })]);
  });

  it('loses only the sources that are gone: a plan that ended, a city it does not hold', () => {
    expect(ordersHandedBack(['defense-overflow:no-such-city', 'ended-plan', 'home-guard']))
      .toEqual([expect.objectContaining({ sourcePlanIds: ['home-guard'] })]);
    expect(ordersHandedBack(['defense-overflow:no-such-city', 'ended-plan'])).toEqual([]);
  });

  it('is reported as giving no reasons for its turn, which it never wrote down', () => {
    const state = {} as GameState;
    const ai = speakingOlderDemands({
      prepare: (_snapshot, civId) => ({ civId, forceDemands: [] }) as unknown as PreparedMajorCivPlan,
      executePrepared: working => ({ state: working }) as ReturnType<ExecutePreparedMajorCivPlan>,
    });
    expect(ai.executePrepared(state, ai.prepare(state, 'ai-1'), new EventBus())).toEqual({ state, traces: [] });
  });

  it('is left alone once it writes orders in today\'s shape', () => {
    const demand: AIForceDemand = {
      role: 'frontline', desired: 1, assigned: 0, missing: 1, priority: 60,
      shortfallBySource: [{ source: { kind: 'standing', id: 'home-guard' }, cause: 'role', missing: 1 }],
    };
    const ai = speakingOlderDemands({
      prepare: (_snapshot, civId) => ({ civId, forceDemands: [demand] }) as unknown as PreparedMajorCivPlan,
      executePrepared: state => ({ state }) as ReturnType<ExecutePreparedMajorCivPlan>,
    });
    expect(ai.prepare({} as GameState, 'ai-1').forceDemands[0]).toBe(demand);
  });
});

describe('arena winner', () => {
  it('decides on cities, then population, then techs', () => {
    expect(decideArenaWinner({ current: side({ cities: 5 }), baseline: side({ cities: 4, population: 99 }) }))
      .toBe('current');
    expect(decideArenaWinner({ current: side({ population: 19 }), baseline: side() })).toBe('baseline');
    expect(decideArenaWinner({ current: side({ completedTechs: 31 }), baseline: side() })).toBe('current');
    expect(decideArenaWinner({ current: side(), baseline: side() })).toBe('draw');
  });
});

describe('arena summary', () => {
  it('counts a draw as half a win and pools each challenge tier', () => {
    const summary = summarizeArena([
      game('current', 'explorer'), game('current', 'explorer'), game('draw', 'veteran'), game('baseline', 'veteran'),
    ]);
    expect(summary).toMatchObject({ games: 4, currentWins: 2, baselineWins: 1, draws: 1, currentWinRate: 0.625 });
    expect(summary.byChallenge).toEqual({
      explorer: { games: 2, currentWins: 2, baselineWins: 0, draws: 0 },
      veteran: { games: 2, currentWins: 0, baselineWins: 1, draws: 1 },
    });
  });

  it('pools raw scorecard counts per side before taking rates', () => {
    const a = game('current');
    a.sides.current.categories = categories(1, 10);
    a.sides.baseline.categories = categories(0, 10);
    const b = game('current');
    b.sides.current.categories = categories(1, 30);
    b.sides.baseline.categories = categories(4, 10);
    const summary = summarizeArena([a, b]);
    // current: 2 of 40 = 5 per category; baseline: 4 of 20 = 20 per category.
    expect(summary.mistakeIndex.current).toBe(5 * SCORECARD_CATEGORY_IDS.length);
    expect(summary.mistakeIndex.baseline).toBe(20 * SCORECARD_CATEGORY_IDS.length);
  });

  it('reports a zero win rate with no games rather than dividing by zero', () => {
    expect(summarizeArena([]).currentWinRate).toBe(0);
  });
});
