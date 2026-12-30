import { workingStateOf, type WorkingState } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import { EventBus, published } from '@/kernel/event-bus';
import { calculateCivEconomy } from '@/domain/economy/economy.queries';
import { donateToContest } from '@/domain/victory/grand-contest-actions.queries';
import { getGrandContestPrizeStrength } from '@/domain/cities/grand-contest-prizes.queries';
import { computeContestWealth } from '@/domain/victory/grand-contest-scoring.queries';
import { processGrandContestsTurn } from '@/domain/victory/grand-contest.turn';
import {
  createContestGame, entrant, EXHIBITION_ONLY_TECHS, giveCapital, majorIds, recordContestEvents, setActiveContest,
  setGold, setTechs,
} from '../helpers/grand-contest-fixture';

const KEY = 'grand-exhibition#1';

function exhibitionWith(state: WorkingState, closesAfterTurn: number, ...entries: Array<[string, number, number]>) {
  for (const [civId] of entries) setTechs(state, civId, EXHIBITION_ONLY_TECHS);
  return setActiveContest(state, 'grand-exhibition', {
    closesAfterTurn, entrants: entries.map(([civId, wealth, donated]) => entrant(civId, wealth, donated)),
  });
}

describe('Grand Contest round phase (#1693)', () => {
  it('enrols late-eligible civs at round end with wealth from that moment', () => {
    const state = createContestGame();
    const [p1, p2] = majorIds(state);
    exhibitionWith(state, state.turn + 6, [p1!, 2000, 0]);
    setTechs(state, p2!, EXHIBITION_ONLY_TECHS);
    setGold(state, p2!, 700);
    const projection = calculateCivEconomy(state, p2!);
    const expected = computeContestWealth({
      treasury: 700, projectedNetGold: projection.netGoldPerTurn, grossGoldPerTurn: projection.grossGoldPerTurn,
      turnsRemaining: 6,
    });
    const next = processGrandContestsTurn(state).state;
    expect(next.grandContests!.active[KEY]!.entrants[p2!]).toEqual({
      civId: p2, wealth: expected, donated: 0, joinedTurn: state.turn, lastDonationTurn: null,
    });
    expect(next.grandContests!.active[KEY]!.published[p2!]).toEqual({ share: 0, medal: null });
  });

  it('wealth never changes after enrolment', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    exhibitionWith(state, state.turn + 6, [p1!, 2000, 0]);
    setGold(state, p1!, 99999);
    expect(processGrandContestsTurn(state).state.grandContests!.active[KEY]!.entrants[p1!]!.wealth).toBe(2000);
  });

  it('published updates only in the phase, not on donation', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    exhibitionWith(state, state.turn + 6, [p1!, 2000, 0]);
    setGold(state, p1!, 1000);
    const donated = donateToContest(state, p1!, 600);
    if (!donated.ok) throw new Error(donated.reason);
    expect(donated.state.grandContests!.active[KEY]!.published[p1!]).toBeUndefined();
    const next = processGrandContestsTurn(donated.state).state;
    expect(next.grandContests!.active[KEY]!.published[p1!]).toEqual({ share: 0.3, medal: 'silver' });
  });

  it('emits closing-soon exactly once, three turns before close', () => {
    let state = createContestGame();
    const [p1] = majorIds(state);
    const closesAfterTurn = state.turn + 6;
    exhibitionWith(state, closesAfterTurn, [p1!, 2000, 0]);
    const bus = new EventBus();
    const events = recordContestEvents(bus);
    const seenAt: number[] = [];
    bus.on('grand-contest:closing-soon', () => seenAt.push(state.turn));
    for (let i = 0; i < 6; i++) {
      state = workingStateOf(published(bus, processGrandContestsTurn(state)));
      state = { ...state, turn: state.turn + 1 };
    }
    expect(seenAt).toEqual([closesAfterTurn - 3]);
    expect(events.filter(e => e.type === 'grand-contest:closing-soon').map(e => e.payload))
      .toEqual([{ contestId: 'grand-exhibition', edition: 1, turnsLeft: 3 }]);
  });

  it('close awards medals, one champion, history, and gap', () => {
    const state = createContestGame();
    const [p1, p2, p3] = majorIds(state);
    const capitalId = giveCapital(state, p1!);
    exhibitionWith(state, state.turn, [p1!, 2000, 1000], [p2!, 2000, 300], [p3!, 2000, 0]);
    const bus = new EventBus();
    const events = recordContestEvents(bus);
    const next = published(bus, processGrandContestsTurn(state));
    const gc = next.grandContests!;
    expect(gc.active).toEqual({});
    expect(gc.history).toEqual({ 'grand-exhibition': { lastEdition: 1, lastClosedTurn: state.turn } });
    expect(gc.nextOpenAfterTurn).toBe(state.turn + 3);
    expect(gc.awards.map(a => [a.civId, a.medal, a.champion, a.landmarkCityId])).toEqual([
      [p1, 'gold', true, capitalId],
      [p2, 'bronze', false, undefined],
    ]);
    for (const award of gc.awards) {
      expect(award).toMatchObject({ contestId: 'grand-exhibition', edition: 1, awardedTurn: state.turn });
      // Alone in the calendar, the earliest reopening is the 30-turn cooldown; the fade starts halfway there.
      expect(award.halfwayTurn).toBe(state.turn + 15);
    }
    expect(events).toEqual([{
      type: 'grand-contest:closed',
      payload: {
        contestId: 'grand-exhibition', edition: 1,
        results: [
          { civId: p1, medal: 'gold', champion: true, landmarkCityId: capitalId },
          { civId: p2, medal: 'bronze', champion: false },
          { civId: p3, medal: null, champion: false },
        ],
      },
    }]);
  });

  it('champion without a capital gets an award with no landmarkCityId', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    exhibitionWith(state, state.turn, [p1!, 2000, 1000]);
    const award = processGrandContestsTurn(state).state.grandContests!.awards[0]!;
    expect(award.champion).toBe(true);
    expect(award).not.toHaveProperty('landmarkCityId');
  });

  it('halfwayTurn never decreases across rounds', () => {
    let state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    state.grandContests = {
      ...state.grandContests!,
      history: { 'grand-exhibition': { lastEdition: 1, lastClosedTurn: state.turn } },
      awards: [{
        contestId: 'grand-exhibition', edition: 1, civId: p1!, medal: 'gold', champion: true,
        awardedTurn: state.turn, halfwayTurn: state.turn + 100,
      }],
      nextOpenAfterTurn: state.turn + 3,
    };
    const start = state.turn;
    for (let i = 0; i < 5; i++) {
      state = workingStateOf({ ...processGrandContestsTurn(state).state, turn: state.turn + 1 });
      expect(state.grandContests!.awards[0]!.halfwayTurn).toBe(start + 100);
    }
  });

  it('halfwayTurn moves later when the next edition is pushed back', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    state.turn = 35;
    state.grandContests = {
      ...state.grandContests!,
      history: { 'grand-exhibition': { lastEdition: 1, lastClosedTurn: 10 } },
      awards: [{
        contestId: 'grand-exhibition', edition: 1, civId: p1!, medal: 'gold', champion: true,
        awardedTurn: 10, halfwayTurn: 25,
      }],
      nextOpenAfterTurn: 50,
    };
    // Reopening now waits for nextOpenAfterTurn (50); halfway from turn 10 is turn 30.
    expect(processGrandContestsTurn(state).state.grandContests!.awards[0]!.halfwayTurn).toBe(30);
  });

  it('tells the winner once when its prize drops to half and once when it ends (#2045)', () => {
    let state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    const start = state.turn;
    state.grandContests = {
      ...state.grandContests!,
      history: { 'grand-exhibition': { lastEdition: 1, lastClosedTurn: start - 100 } },
      awards: [{
        contestId: 'grand-exhibition', edition: 1, civId: p1!, medal: 'gold', champion: true,
        awardedTurn: start - 100, halfwayTurn: start + 3,
      }],
      nextOpenAfterTurn: start + 10,
    };
    const bus = new EventBus();
    const faded: Array<{ round: number; payload: unknown }> = [];
    bus.on('grand-contest:prize-faded', payload => faded.push({ round: state.turn, payload }));
    for (let i = 0; i < 15; i++) state = workingStateOf({ ...published(bus, processGrandContestsTurn(state)), turn: state.turn + 1 });

    // Announced in the round before the turn it takes effect: half from turn start+3, gone once edition 2 opens.
    expect(faded).toEqual([
      { round: start + 2, payload: { civId: p1, contestId: 'grand-exhibition', edition: 1, strength: 0.5 } },
      { round: start + 10, payload: { civId: p1, contestId: 'grand-exhibition', edition: 1, strength: 0 } },
    ]);
  });

  it('a later fade date never returns a half-strength prize to full (#2045)', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    state.turn = 35;
    state.grandContests = {
      ...state.grandContests!,
      history: { 'grand-exhibition': { lastEdition: 1, lastClosedTurn: 30 } },
      awards: [{
        contestId: 'grand-exhibition', edition: 1, civId: p1!, medal: 'gold', champion: true,
        awardedTurn: 30, halfwayTurn: 34,
      }],
      nextOpenAfterTurn: 90,
    };
    // Reopening now waits for turn 90, which alone would put halfway at turn 60.
    const next = processGrandContestsTurn(state).state;
    const award = next.grandContests!.awards[0]!;
    expect(getGrandContestPrizeStrength({ ...next, turn: 36 }, award)).toBe(0.5);
  });

  it('flag off returns the same state object and emits nothing', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    state.settings = { ...state.settings, grandContests: 'off' };
    const bus = new EventBus();
    const events = recordContestEvents(bus);
    expect(published(bus, processGrandContestsTurn(state))).toBe(state);
    expect(events).toEqual([]);
  });

  it('excludes eliminated entrants from closing awards and suppresses prize-faded events for eliminated civs', () => {
    const state = createContestGame();
    const [p1, p2] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    setTechs(state, p2!, EXHIBITION_ONLY_TECHS);
    state.turn = 30;
    state.grandContests = {
      ...state.grandContests!,
      active: {
        'grand-exhibition': {
          id: 'grand-exhibition#1',
          contestId: 'grand-exhibition',
          edition: 1,
          openedTurn: 20,
          closesAfterTurn: 30,
          entrants: {
            [p1!]: { civId: p1!, wealth: 100, donated: 80, joinedTurn: 20, lastDonationTurn: 21 },
            [p2!]: { civId: p2!, wealth: 100, donated: 30, joinedTurn: 20, lastDonationTurn: 22 },
          },
          published: {},
        },
      },
      history: { 'harvest-fair': { lastEdition: 1, lastClosedTurn: 10 } },
      awards: [{
        contestId: 'harvest-fair',
        edition: 1,
        civId: p1!,
        medal: 'gold',
        champion: true,
        awardedTurn: 10,
        halfwayTurn: 31,
      }],
    };
    state.civilizations[p1!] = { ...state.civilizations[p1!]!, isEliminated: true };

    const bus = new EventBus();
    const faded: Array<{ civId: string }> = [];
    bus.on('grand-contest:prize-faded', payload => faded.push({ civId: payload.civId }));
    const next = published(bus, processGrandContestsTurn(state));

    const newAwards = next.grandContests!.awards.filter(a => a.contestId === 'grand-exhibition');
    expect(newAwards).toHaveLength(1);
    expect(newAwards[0]).toMatchObject({ civId: p2!, medal: 'silver', champion: true });
    expect(faded.some(e => e.civId === p1!)).toBe(false);
  });

  it('closes a contest with non-finite closesAfterTurn instead of leaving it open forever', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    state.turn = 30;
    state.grandContests = {
      ...state.grandContests!,
      active: {
        'grand-exhibition': {
          id: 'grand-exhibition#1',
          contestId: 'grand-exhibition',
          edition: 1,
          openedTurn: 20,
          closesAfterTurn: Number.POSITIVE_INFINITY,
          entrants: {
            [p1!]: { civId: p1!, wealth: 100, donated: 80, joinedTurn: 20, lastDonationTurn: 21 },
          },
          published: {},
        },
      },
    };
    const next = processGrandContestsTurn(state).state;
    expect(next.grandContests!.active['grand-exhibition']).toBeUndefined();
  });

  it('does not open or close a contest when state.turn is non-finite', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    setTechs(state, p1!, EXHIBITION_ONLY_TECHS);
    state.turn = Number.NaN;
    const next = processGrandContestsTurn(state).state;
    expect(next.grandContests!.active).toEqual({});

    state.grandContests = {
      ...state.grandContests!,
      active: {
        'grand-exhibition': {
          id: 'grand-exhibition#1',
          contestId: 'grand-exhibition',
          edition: 1,
          openedTurn: 20,
          closesAfterTurn: 25,
          entrants: { [p1!]: { civId: p1!, wealth: 100, donated: 80, joinedTurn: 20, lastDonationTurn: 21 } },
          published: {},
        },
      },
    };
    const afterCloseAttempt = processGrandContestsTurn(state).state;
    expect(afterCloseAttempt.grandContests!.awards).toEqual([]);
    expect(afterCloseAttempt.grandContests!.history['grand-exhibition']).toBeUndefined();
  });
});
