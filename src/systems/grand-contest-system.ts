import { requireIndex } from '@/kernel/record-entry';
import type { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import type { ActiveGrandContest, GrandContestAward, GrandContestState } from '@/core/types/grand-contests';
import { getCapitalCityId, requireMajorCiv } from '@/domain/civs';
import { calculateCivEconomy } from './economy-system';
import {
  computeGrandContestHalfwayTurn, isGrandContestAwardInForce, selectNextContest,
} from './grand-contest-calendar';
import { GRAND_CONTEST_RULES } from './grand-contest-definitions';
import { getGrandContestEligibility } from './grand-contest-eligibility';
import { getGrandContestPrizeStrength } from './grand-contest-prizes';
import { computeContestWealth, rankContestEntrants } from './grand-contest-scoring';
import { isGrandContestsEnabled } from './grand-contests-flag';
import { runStagedLifecycleTurn, type StagedLifecycleAccessor } from './staged-lifecycle-engine';

/**
 * #1693 Grand Contests, once per completed round (the `grand-contests` round phase, after the economy has settled
 * every treasury). `state.turn` is the round just completed. In order:
 *  1. tick the open contest: enrol newly eligible civs, publish the round-end standings, warn three turns before the
 *     close, and on the closing turn award medals and record the edition;
 *  2. push every prize's fade date later if the next edition has moved later (never earlier, and never so far that a
 *     prize already at half strength returns to full);
 *  3. open the next contest when the calendar allows;
 *  4. tell each winner whose prize changes strength from the coming turn (#2045).
 */
/*
 * Why standings are published at round end: a donor's own bar moves the moment it gives, but rivals' bars (and what
 * the AI reads) come only from `published`, written here once per completed round for everyone at once. The AI always
 * moves after the human players, so live standings would let it outbid them at the last moment, and in hot seat the
 * later seat would see the earlier seat's gift. With one round-end snapshot no seat has an edge, and the final round
 * of a window is a sealed bid.
 */
export function processGrandContestsTurn(state: GameState, bus: EventBus): GameState {
  if (!isGrandContestsEnabled(state.settings)) return state;
  let next: GameState = state.grandContests ? state : { ...state, grandContests: emptyGrandContestState() };
  next = runStagedLifecycleTurn(next, bus, ACTIVE_CONTESTS, tickContest);
  next = pushFadesLater(next);
  next = openNextContest(next, bus);
  emitPrizeFades(state, next, bus);
  return next;
}

/**
 * #2045: one `prize-faded` event per award whose strength on the coming turn is below its strength on the turn just
 * played: half at its halfway turn, nothing once the next edition opens. Awards only ever append, so an award keeps its
 * index; one made this round is announced by the close instead. A strength never rises again (`pushFadesLater`), so
 * each change is announced once.
 */
function emitPrizeFades(before: GameState, after: GameState, bus: EventBus): void {
  const comingTurn = { ...after, turn: after.turn + 1 };
  (before.grandContests?.awards ?? []).forEach((award, index) => {
    if (after.civilizations[award.civId]?.isEliminated) return;
    const was = getGrandContestPrizeStrength(before, award);
    const now = getGrandContestPrizeStrength(comingTurn, requireIndex(after.grandContests!.awards, index));
    if (now >= was) return;
    bus.emit('grand-contest:prize-faded', {
      civId: award.civId, contestId: award.contestId, edition: award.edition, strength: now === 0 ? 0 : 0.5,
    });
  });
}

function emptyGrandContestState(): GrandContestState {
  return { active: {}, history: {}, awards: [], nextOpenAfterTurn: 0 };
}

const ACTIVE_CONTESTS: StagedLifecycleAccessor<ActiveGrandContest> = {
  get: state => state.grandContests?.active,
  set: (state, active) => ({ ...state, grandContests: { ...state.grandContests!, active } }),
};

function withGrandContests(state: GameState, patch: Partial<GrandContestState>): GameState {
  return { ...state, grandContests: { ...state.grandContests!, ...patch } };
}

/** Enrols every eligible civ not yet in, with its wealth fixed from this moment. */
function enrolEligibleCivs(state: GameState, contest: ActiveGrandContest): ActiveGrandContest {
  let entrants = contest.entrants;
  for (const civId of Object.keys(state.civilizations).sort()) {
    if (entrants[civId] || !getGrandContestEligibility(state, civId, contest.contestId).eligible) continue;
    const projection = calculateCivEconomy(state, civId);
    const turnsRemaining = Number.isFinite(contest.closesAfterTurn) && Number.isFinite(state.turn)
      ? Math.max(0, contest.closesAfterTurn - state.turn)
      : 0;
    const wealth = computeContestWealth({
      treasury: requireMajorCiv(state.civilizations, civId, 'enrolEligibleCivs').gold,
      projectedNetGold: projection.netGoldPerTurn,
      grossGoldPerTurn: projection.grossGoldPerTurn,
      turnsRemaining,
    });
    entrants = { ...entrants, [civId]: { civId, wealth, donated: 0, joinedTurn: state.turn, lastDonationTurn: null } };
  }
  return entrants === contest.entrants ? contest : { ...contest, entrants };
}

function publishStandings(contest: ActiveGrandContest): ActiveGrandContest {
  const published = Object.fromEntries(
    rankContestEntrants(contest).map(r => [r.civId, { share: r.share, medal: r.medal }]),
  );
  return { ...contest, published };
}

function tickContest(
  state: GameState,
  record: ActiveGrandContest,
  bus: EventBus,
): { record: ActiveGrandContest | null; state: GameState } {
  const contest = publishStandings(enrolEligibleCivs(state, record));
  const turnsLeft = Number.isFinite(contest.closesAfterTurn) && Number.isFinite(state.turn)
    ? contest.closesAfterTurn - state.turn
    : 0;
  if (turnsLeft === GRAND_CONTEST_RULES.closingSoonTurns) {
    bus.emit('grand-contest:closing-soon', { contestId: contest.contestId, edition: contest.edition, turnsLeft });
  }
  if (turnsLeft > 0) return { record: contest, state };
  return { record: null, state: closeContest(state, contest, bus) };
}

function closeContest(state: GameState, contest: ActiveGrandContest, bus: EventBus): GameState {
  if (!Number.isFinite(state.turn)) return state;
  const gc = state.grandContests!;
  const livingEntrants = Object.fromEntries(
    Object.entries(contest.entrants).filter(([civId]) => {
      const civ = state.civilizations[civId];
      return civ !== undefined && !civ.isEliminated;
    }),
  );
  const ranked = rankContestEntrants({ ...contest, entrants: livingEntrants });
  const { [contest.id]: _closed, ...stillActive } = gc.active;
  // The calendar as it stands once this edition is over: the fade dates are measured against it.
  const closedState = withGrandContests(state, {
    active: stillActive,
    history: { ...gc.history, [contest.contestId]: { lastEdition: contest.edition, lastClosedTurn: state.turn } },
    nextOpenAfterTurn: state.turn + GRAND_CONTEST_RULES.gapTurns,
  });
  const halfwayTurn = computeGrandContestHalfwayTurn(closedState, { contestId: contest.contestId, awardedTurn: state.turn });
  const awards: GrandContestAward[] = ranked.filter(r => r.medal !== null).map(r => {
    const award: GrandContestAward = {
      contestId: contest.contestId, edition: contest.edition, civId: r.civId, medal: r.medal, champion: r.champion,
      awardedTurn: state.turn, halfwayTurn,
    };
    // The trophy stands in the champion's capital; a champion that holds no capital gets the prize without it.
    const capitalId = r.champion ? getCapitalCityId(state, r.civId) : null;
    return capitalId ? { ...award, landmarkCityId: capitalId } : award;
  });
  const landmarkByCiv = new Map(awards.filter(a => a.landmarkCityId).map(a => [a.civId, a.landmarkCityId!]));
  bus.emit('grand-contest:closed', {
    contestId: contest.contestId,
    edition: contest.edition,
    results: ranked.map(r => {
      const landmarkCityId = landmarkByCiv.get(r.civId);
      return landmarkCityId
        ? { civId: r.civId, medal: r.medal, champion: r.champion, landmarkCityId }
        : { civId: r.civId, medal: r.medal, champion: r.champion };
    }),
  });
  return withGrandContests(closedState, { awards: [...gc.awards, ...awards] });
}

function pushFadesLater(state: GameState): GameState {
  if (!Number.isFinite(state.turn)) return state;
  const gc = state.grandContests!;
  const awards = gc.awards.map(award => {
    if (!isGrandContestAwardInForce(state, award)) return award;
    const computedHalfway = computeGrandContestHalfwayTurn(state, award);
    if (!Number.isFinite(computedHalfway)) return award;
    const currentHalfway = Number.isFinite(award.halfwayTurn) ? award.halfwayTurn : computedHalfway;
    const pushed = Math.max(currentHalfway, computedHalfway);
    // A prize already at half strength stays there: its fade date may move, but not past the turn just played.
    const halfwayTurn = currentHalfway <= state.turn ? Math.min(pushed, state.turn) : pushed;
    if (halfwayTurn === award.halfwayTurn) return award;
    return { ...award, halfwayTurn };
  });
  const changed = awards.some((award, index) => award !== gc.awards[index]);
  return changed ? withGrandContests(state, { awards }) : state;
}

function openNextContest(state: GameState, bus: EventBus): GameState {
  if (!Number.isFinite(state.turn)) return state;
  const gc = state.grandContests!;
  const nextOpenAfterTurn = Number.isFinite(gc.nextOpenAfterTurn) ? gc.nextOpenAfterTurn : 0;
  if (Object.keys(gc.active).length > 0 || state.turn < nextOpenAfterTurn) return state;
  const contestId = selectNextContest(state);
  if (!contestId) return state;
  const edition = (gc.history[contestId]?.lastEdition ?? 0) + 1;
  const opened: ActiveGrandContest = {
    id: `${contestId}#${edition}`, contestId, edition, openedTurn: state.turn,
    closesAfterTurn: state.turn + GRAND_CONTEST_RULES.windowTurns, entrants: {}, published: {},
  };
  const contest = publishStandings(enrolEligibleCivs(state, opened));
  bus.emit('grand-contest:opened', { contestId, edition, closesAfterTurn: contest.closesAfterTurn });
  return withGrandContests(state, { active: { [contest.id]: contest } });
}
