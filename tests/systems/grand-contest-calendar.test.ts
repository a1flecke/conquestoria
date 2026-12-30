import { describe, expect, it } from 'vitest';
import { EventBus, published } from '@/kernel/event-bus';
import { getEarliestReopenTurn, selectNextContest } from '@/domain/victory/grand-contest-calendar.queries';
import { processGrandContestsTurn } from '@/domain/victory/grand-contest.turn';
import { getGrandContestEligibility } from '@/domain/victory/grand-contest-eligibility.queries';
import {
  createContestGame, entrant, ERA_8_TECHS, EXHIBITION_ONLY_TECHS, majorIds, recordContestEvents, setActiveContest, setTechs,
} from '../helpers/grand-contest-fixture';

describe('Grand Contest calendar (#1693)', () => {
  it('the fixture unlocks the Grand Exhibition alone', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    expect(getGrandContestEligibility(state, p1!, 'grand-exhibition')).toEqual({ eligible: true });
    expect(getGrandContestEligibility(state, p1!, 'harvest-fair')).toMatchObject({ eligible: false, reason: 'missing-tech' });
  });

  it('opens the first eligible contest once one civ meets its gate', () => {
    const state = createContestGame();
    const [p1, p2] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    const bus = new EventBus();
    const events = recordContestEvents(bus);
    const next = published(bus, processGrandContestsTurn(state));
    const active = Object.values(next.grandContests!.active);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      id: 'grand-exhibition#1', contestId: 'grand-exhibition', edition: 1, openedTurn: state.turn,
      closesAfterTurn: state.turn + 10,
    });
    expect(Object.keys(active[0]!.entrants)).toEqual([p1]);
    expect(active[0]!.entrants[p2!]).toBeUndefined();
    expect(active[0]!.published[p1!]).toEqual({ share: 0, medal: null });
    expect(events).toEqual([{ type: 'grand-contest:opened', payload: { contestId: 'grand-exhibition', edition: 1, closesAfterTurn: state.turn + 10 } }]);
  });

  it('opens nothing when no civ is eligible', () => {
    const state = createContestGame();
    const bus = new EventBus();
    const events = recordContestEvents(bus);
    expect(published(bus, processGrandContestsTurn(state)).grandContests!.active).toEqual({});
    expect(events).toEqual([]);
  });

  it('opens nothing during the gap', () => {
    const state = createContestGame();
    setTechs(state, majorIds(state)[0]!, EXHIBITION_ONLY_TECHS);
    state.grandContests = { ...state.grandContests!, nextOpenAfterTurn: state.turn + 1 };
    expect(processGrandContestsTurn(state).state.grandContests!.active).toEqual({});
    state.turn += 1;
    expect(Object.keys(processGrandContestsTurn(state).state.grandContests!.active)).toEqual(['grand-exhibition#1']);
  });

  it('never opens a second contest while one is active', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, ERA_8_TECHS);
    setActiveContest(state, 'harvest-fair', { closesAfterTurn: state.turn + 5, entrants: [entrant(p1!, 1000, 0)] });
    expect(Object.keys(processGrandContestsTurn(state).state.grandContests!.active)).toEqual(['harvest-fair#1']);
  });

  it('a lone unlocked contest waits out the 30-turn cooldown before edition 2', () => {
    const state = createContestGame();
    setTechs(state, majorIds(state)[0]!, EXHIBITION_ONLY_TECHS);
    state.turn = 60;
    state.grandContests = {
      ...state.grandContests!,
      history: { 'grand-exhibition': { lastEdition: 1, lastClosedTurn: 31 } },
      nextOpenAfterTurn: 34,
    };
    expect(selectNextContest(state)).toBeNull();
    expect(processGrandContestsTurn(state).state.grandContests!.active).toEqual({});
    state.turn = 61;
    expect(selectNextContest(state)).toBe('grand-exhibition');
    const opened = Object.values(processGrandContestsTurn(state).state.grandContests!.active);
    expect(opened.map(c => c.id)).toEqual(['grand-exhibition#2']);
  });

  it('least-recently-run contest opens next, never-run first', () => {
    const state = createContestGame();
    setTechs(state, majorIds(state)[0]!, ERA_8_TECHS);
    state.turn = 200;
    state.grandContests = { ...state.grandContests!, history: { 'grand-exhibition': { lastEdition: 1, lastClosedTurn: 20 } } };
    expect(selectNextContest(state)).toBe('harvest-fair');
    state.grandContests = {
      ...state.grandContests!,
      history: {
        'grand-exhibition': { lastEdition: 1, lastClosedTurn: 40 },
        'harvest-fair': { lastEdition: 1, lastClosedTurn: 20 },
      },
    };
    expect(selectNextContest(state)).toBe('harvest-fair');
    state.grandContests = {
      ...state.grandContests!,
      history: {
        'grand-exhibition': { lastEdition: 1, lastClosedTurn: 20 },
        'harvest-fair': { lastEdition: 1, lastClosedTurn: 40 },
      },
    };
    expect(selectNextContest(state)).toBe('grand-exhibition');
  });

  it('getEarliestReopenTurn grows when another contest unlocks', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    state.turn = 35;
    state.grandContests = {
      ...state.grandContests!,
      history: { 'grand-exhibition': { lastEdition: 1, lastClosedTurn: 10 } },
      nextOpenAfterTurn: 13,
    };
    // Alone: the cooldown binds.
    expect(getEarliestReopenTurn(state, 'grand-exhibition')).toBe(40);
    // The never-run World Harvest Fair now goes first: one window and one gap later than the next slot (turn 36).
    setTechs(state, p1!, ERA_8_TECHS);
    expect(getEarliestReopenTurn(state, 'grand-exhibition')).toBe(36 + 13);
  });

  it('getEarliestReopenTurn starts the queue after the active contest closes', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, ERA_8_TECHS);
    state.turn = 100;
    state.grandContests = { ...state.grandContests!, history: { 'grand-exhibition': { lastEdition: 1, lastClosedTurn: 10 } } };
    setActiveContest(state, 'harvest-fair', { closesAfterTurn: 105, entrants: [entrant(p1!, 1000, 0)] });
    expect(getEarliestReopenTurn(state, 'grand-exhibition')).toBe(108);
  });

  it('guards non-finite turns in selectNextContest and computeGrandContestHalfwayTurn', async () => {
    const { computeGrandContestHalfwayTurn } = await import('@/domain/victory/grand-contest-calendar.queries');
    const state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, ERA_8_TECHS);
    state.turn = Number.POSITIVE_INFINITY;
    expect(selectNextContest(state)).toBeNull();
    expect(computeGrandContestHalfwayTurn(state, { contestId: 'grand-exhibition', awardedTurn: Number.NaN })).toBe(0);
    expect(getEarliestReopenTurn(state, 'grand-exhibition')).toBe(1);
  });
});
