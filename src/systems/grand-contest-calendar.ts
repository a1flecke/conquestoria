import type { GameState } from '@/core/types';
import type { GrandContestAward, GrandContestId } from '@/core/types/grand-contests';
import { GRAND_CONTEST_RULES, GRAND_CONTEST_ROSTER, type GrandContestDefinition } from './grand-contest-definitions';
import { getGrandContestEligibility } from './grand-contest-eligibility';

/**
 * #1693 Grand Contest calendar: which contest opens next, and when a contest can at the earliest run again (the
 * date its prizes fade towards). Pure queries over the state.
 */

/** A contest is unlocked once at least one living major civilization may enter it. */
function isGrandContestUnlocked(state: GameState, contestId: GrandContestId): boolean {
  return Object.keys(state.civilizations)
    .some(civId => getGrandContestEligibility(state, civId, contestId).eligible);
}

/** Never-run contests first in roster order, then the one that closed longest ago. Cooldown ignored. */
function compareForNextOpening(state: GameState, a: GrandContestDefinition, b: GrandContestDefinition): number {
  const history = state.grandContests?.history ?? {};
  const lastA = history[a.id]?.lastClosedTurn;
  const lastB = history[b.id]?.lastClosedTurn;
  if (lastA === undefined && lastB !== undefined) return -1;
  if (lastA !== undefined && lastB === undefined) return 1;
  return ((lastA ?? 0) - (lastB ?? 0)) || (a.rosterOrder - b.rosterOrder);
}

function cooldownEndsTurn(state: GameState, contestId: GrandContestId): number {
  const last = state.grandContests?.history[contestId]?.lastClosedTurn;
  return last === undefined || !Number.isFinite(last) ? 0 : last + GRAND_CONTEST_RULES.repeatCooldownTurns;
}

/** The unlocked contests still waiting for a slot, in the order they would open. The open contest is not waiting. */
function waitingQueue(state: GameState): GrandContestDefinition[] {
  const activeIds = new Set(Object.values(state.grandContests?.active ?? {}).map(c => c.contestId));
  return GRAND_CONTEST_ROSTER
    .filter(def => !activeIds.has(def.id) && isGrandContestUnlocked(state, def.id))
    .sort((a, b) => compareForNextOpening(state, a, b));
}

export function selectNextContest(state: GameState): GrandContestId | null {
  if (!Number.isFinite(state.turn)) return null;
  const next = waitingQueue(state).find(def => state.turn >= cooldownEndsTurn(state, def.id));
  return next?.id ?? null;
}

/**
 * The earliest turn the contest could open again if the calendar ran every waiting contest ahead of it back to back.
 * It moves later whenever another contest unlocks ahead of it, and earlier only if one stops being reachable, which
 * is why an award's fade date takes the maximum of every value it has seen.
 */
export function getEarliestReopenTurn(state: GameState, contestId: GrandContestId): number {
  const gc = state.grandContests;
  const active = Object.values(gc?.active ?? {})[0];
  const safeTurn = Number.isFinite(state.turn) ? state.turn : 0;
  const safeNextOpen = gc?.nextOpenAfterTurn !== undefined && Number.isFinite(gc.nextOpenAfterTurn) ? gc.nextOpenAfterTurn : 0;
  const safeClosesAfter = active && Number.isFinite(active.closesAfterTurn) ? active.closesAfterTurn : safeTurn;
  const slotStart = active
    ? safeClosesAfter + GRAND_CONTEST_RULES.gapTurns
    : Math.max(safeNextOpen, safeTurn + 1);
  const queue = waitingQueue(state);
  const index = queue.findIndex(def => def.id === contestId);
  const position = index === -1 ? queue.length : index;
  const slotLength = GRAND_CONTEST_RULES.windowTurns + GRAND_CONTEST_RULES.gapTurns;
  const cooldownEnd = cooldownEndsTurn(state, contestId);
  return Math.max(Number.isFinite(cooldownEnd) ? cooldownEnd : 0, slotStart + position * slotLength);
}

/** An award counts until the next edition of its contest opens. */
export function isGrandContestAwardInForce(state: GameState, award: GrandContestAward): boolean {
  const gc = state.grandContests;
  if (gc?.history[award.contestId]?.lastEdition !== award.edition) return false;
  return !Object.values(gc.active).some(contest => contest.contestId === award.contestId);
}

/** Halfway from the award to the earliest reopening: the prize is full strength before it and half after. */
export function computeGrandContestHalfwayTurn(
  state: GameState,
  award: Pick<GrandContestAward, 'contestId' | 'awardedTurn'>,
): number {
  const awardedTurn = Number.isFinite(award.awardedTurn) ? award.awardedTurn : 0;
  const reopen = getEarliestReopenTurn(state, award.contestId);
  if (!Number.isFinite(reopen)) return awardedTurn;
  return awardedTurn + Math.floor((reopen - awardedTurn) / 2);
}
