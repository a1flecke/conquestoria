/**
 * Standalone tribute (#1334): a strong civilization coerces a weaker, known one into a bounded gold payment without
 * declaring war. It sits between ordinary diplomacy and war/vassalage and is none of: pirate tribute, vassal tribute,
 * a lump-sum trade, an automatic war, or permanent subjugation.
 *
 * One legality owner (`getTributeDemandEligibility`) is consumed by the human preview, the executor, and the AI. Its
 * strength test reads only the demander's viewer-safe projection (`diplomatic-strength.ts`): the target's real army is
 * never consulted, an unobserved target is *unknown* (denied), and the comparison uses the target's upper uncertainty
 * bound so incomplete intel can never make a coercive demand legal.
 *
 * Lifecycle: demand -> (target accepts) -> mirrored `tribute` treaty -> one payment per round -> expiry. Refusal costs
 * relations and never starts a war by itself; refusing or ignoring a demand leaves the demander a grievance
 * (`getTributeDemandStanding`) that lets an AI go to war from much further away (#1934). A war, a vassalage, or an elimination between the pair ends the contract; the
 * contract is always read through `isTributeContractLive`, so a stale mirror can never charge.
 */
import type { PendingEvent } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import type { GameState } from '@/core/types';
import type { PendingDiplomaticRequest, Treaty, TributeTerms } from '@/core/types/diplomacy';
import {
  getCivilizationLiveness,
  getMajorCiv,
  getRelationship,
  hasTreatyBetween,
  isAtWar,
  requireMajorCiv,
  withMajorCiv,
} from '@/domain/civs';
import { hasMetCivilization } from '@/domain/visibility';
import { commitTributeAgreement } from './diplomacy-treaties.commands';
import { modifyRelationship } from './diplomacy-state.commands';
import { estimatePerceivedCivStrength, buildViewerMilitaryIntel, type MilitaryStrengthEstimate, type ViewerMilitaryIntel } from './diplomatic-strength.queries';
import { resolveCivilizationEra } from '@/domain/research';
import { isDiplomaticRequestLive, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS, removeDiplomaticRequest } from './diplomacy-requests.commands';

/** Iron Age: the first era that can field credible coercive force. */
export const TRIBUTE_MIN_ERA = 3;
/** The demander's own strength must reach this multiple of the target's *upper* uncertainty bound. */
export const TRIBUTE_STRENGTH_RATIO = 1.5;
/** Below this, relations are too hostile for a coercive diplomatic channel. */
export const TRIBUTE_RELATIONSHIP_FLOOR = -50;
export const TRIBUTE_DURATION_ROUNDS = 10;
const TRIBUTE_BASE_GOLD = 5;
export const TRIBUTE_REFUSAL_RELATIONSHIP_PENALTY = 10;
/** Rounds from the most recent demand between a pair before another may be made. */
export const TRIBUTE_COOLDOWN_ROUNDS = 10;
/**
 * #1934: rounds a refused or ignored demand stays a grievance the demander may go to war over, however far away the
 * target is (`getTributeDemandStanding`). It covers mobilizing and marching a long way; after it the demander may ask again.
 */
export const TRIBUTE_GRIEVANCE_ROUNDS = 40;
/** Upper bound a loaded contract's per-round gold may carry (era 13 pays 18); a larger value is not a value this game writes. */
export const TRIBUTE_MAX_GOLD_PER_ROUND = 50;

export type TributeDenialReason =
  | 'unknown-civilization'
  | 'self'
  | 'not-alive'
  | 'too-early'
  | 'no-contact'
  | 'at-war'
  | 'vassal-relationship'
  | 'allied'
  | 'non-aggression-pact'
  | 'active-tribute'
  | 'pending-demand'
  | 'cooldown'
  | 'relations-too-hostile'
  | 'unknown-military'
  | 'not-strong-enough';

/** Player-facing copy. Never quotes a strength number: the viewer has not earned the target's. */
export const TRIBUTE_DENIAL_MESSAGES: Record<TributeDenialReason, string> = {
  'unknown-civilization': 'That civilization is not known to you.',
  self: 'You cannot demand tribute from yourself.',
  'not-alive': 'One of the civilizations is no longer active.',
  'too-early': 'Your civilization has not yet reached the Iron Age, when tribute demands become credible.',
  'no-contact': 'You have not met this civilization.',
  'at-war': 'You are at war. End the war or keep fighting; a tribute demand is a way to avoid one.',
  'vassal-relationship': 'A vassal relationship already governs your dealings with them.',
  allied: 'You cannot coerce an ally.',
  'non-aggression-pact': 'A non-aggression pact protects them from demands like this.',
  'active-tribute': 'A tribute agreement between you is already in force.',
  'pending-demand': 'A tribute demand between you is already waiting for an answer.',
  cooldown: 'A tribute demand was made recently. Wait before demanding again.',
  'relations-too-hostile': 'Relations are already too hostile for a demand to be a credible alternative to war.',
  'unknown-military': 'You do not know enough about their forces to make a credible tribute demand.',
  'not-strong-enough': 'Your forces are not clearly stronger than theirs, so the demand would not be credible.',
};

export interface TributeProposedTerms extends TributeTerms {
  rounds: number;
}

export type TributeEligibility = Result<{ terms: TributeProposedTerms }, TributeDenialReason>;

/** Terms are a pure function of the demander's own civilization era, fixed when the demand is made. */
function getTributeTerms(demanderId: string, payerId: string, demanderEra: number): TributeProposedTerms {
  const safeEra = Number.isFinite(demanderEra) ? Math.max(1, Math.floor(demanderEra)) : 1;
  return {
    demanderId,
    payerId,
    goldPerRound: TRIBUTE_BASE_GOLD + safeEra,
    rounds: TRIBUTE_DURATION_ROUNDS,
  };
}

export function isTributeTreaty(treaty: Treaty): treaty is Treaty & { tribute: TributeTerms } {
  return treaty.type === 'tribute'
    && treaty.tribute !== undefined
    && typeof treaty.tribute.demanderId === 'string'
    && typeof treaty.tribute.payerId === 'string'
    && treaty.tribute.demanderId !== treaty.tribute.payerId
    && Number.isFinite(treaty.tribute.goldPerRound)
    && treaty.tribute.goldPerRound > 0;
}

function hasVassalLink(state: GameState, civA: string, civB: string): boolean {
  const a = state.civilizations[civA]?.diplomacy.vassalage;
  const b = state.civilizations[civB]?.diplomacy.vassalage;
  return a?.overlord === civB || b?.overlord === civA
    || (a?.vassals ?? []).includes(civB) || (b?.vassals ?? []).includes(civA);
}

/** A contract binds only while both parties live, are at peace, and neither is the other's vassal or overlord. */
export function isTributeContractLive(state: GameState, terms: TributeTerms): boolean {
  const { demanderId, payerId } = terms;
  if (demanderId === payerId) return false;
  return getCivilizationLiveness(state, demanderId).living
    && getCivilizationLiveness(state, payerId).living
    && !isAtWar(requireMajorCiv(state.civilizations, demanderId, 'isTributeContractLive').diplomacy, payerId)
    && !isAtWar(requireMajorCiv(state.civilizations, payerId, 'isTributeContractLive').diplomacy, demanderId)
    && !hasVassalLink(state, demanderId, payerId);
}

/** The live tribute contract between two civs, if any, read from the payer's record (the one that pays). */
export function getLiveTributeBetween(state: GameState, civA: string, civB: string): (Treaty & { tribute: TributeTerms }) | undefined {
  for (const holderId of [civA, civB]) {
    const found = (state.civilizations[holderId]?.diplomacy.treaties ?? []).find(treaty =>
      isTributeTreaty(treaty)
      && ((treaty.tribute.demanderId === civA && treaty.tribute.payerId === civB)
        || (treaty.tribute.demanderId === civB && treaty.tribute.payerId === civA))
      && isTributeContractLive(state, treaty.tribute));
    if (found && isTributeTreaty(found)) return found;
  }
  return undefined;
}

function pendingTributeBetween(state: GameState, civA: string, civB: string): PendingDiplomaticRequest | undefined {
  return (state.pendingDiplomacyRequests ?? []).find(request =>
    request.type === 'tribute'
    && ((request.fromCivId === civA && request.toCivId === civB) || (request.fromCivId === civB && request.toCivId === civA))
    && isDiplomaticRequestLive(state, request));
}

/** Turn of the most recent demand between the pair, from either side's diplomatic history (nothing extra is persisted). */
function getLastTributeDemandTurn(state: GameState, civA: string, civB: string): number | null {
  let latest: number | null = null;
  const scan = (holderId: string, otherId: string) => {
    for (const event of state.civilizations[holderId]?.diplomacy.events ?? []) {
      if (event.type === 'tribute_demanded' && event.otherCiv === otherId && Number.isFinite(event.turn) && (latest === null || event.turn > latest)) latest = event.turn;
    }
  };
  scan(civA, civB);
  scan(civB, civA);
  return latest;
}

export interface TributeEligibilityOptions {
  /** Reuse one demander intel across many candidate targets in a diplomacy pass. */
  intel?: ViewerMilitaryIntel;
  /**
   * `respond` revalidates the structural facts when a target answers a pending demand. It ignores the demand's own
   * pending request and cooldown stamp, and does not re-test strength or relations: the terms were credible when made
   * and the target's consent, not the demander's current intel, is what makes them binding now.
   */
  mode?: 'propose' | 'respond';
}

/**
 * Whether a demand would be credible on strength alone, judged from the demander's own estimates: it must have
 * observed the target's army and field `TRIBUTE_STRENGTH_RATIO` times the target's upper bound. The AI also asks it
 * before the era a demand is legal (`overmatched-rival`, #1934), so "overmatched" means one thing everywhere.
 */
export function getTributeStrengthDenial(
  own: MilitaryStrengthEstimate,
  theirs: MilitaryStrengthEstimate,
): 'unknown-military' | 'not-strong-enough' | null {
  if (!theirs.hasUsableObservation) return 'unknown-military';
  if (!Number.isFinite(own.midpoint) || !Number.isFinite(theirs.uncertaintyUpper) || own.midpoint < TRIBUTE_STRENGTH_RATIO * theirs.uncertaintyUpper) {
    return 'not-strong-enough';
  }
  return null;
}

export function getTributeDemandEligibility(
  state: GameState,
  demanderId: string,
  targetId: string,
  options: TributeEligibilityOptions = {},
): TributeEligibility {
  const mode = options.mode ?? 'propose';
  const deny = (reason: TributeDenialReason): TributeEligibility => ({ ok: false, reason });
  const demander = state.civilizations[demanderId];
  const target = state.civilizations[targetId];
  if (!demander || !target) return deny('unknown-civilization');
  if (demanderId === targetId) return deny('self');
  if (!getCivilizationLiveness(state, demanderId).living || !getCivilizationLiveness(state, targetId).living) return deny('not-alive');

  const demanderEra = resolveCivilizationEra(demander.techState.completed);
  if (demanderEra < TRIBUTE_MIN_ERA) return deny('too-early');
  if (!hasMetCivilization(state, demanderId, targetId)) return deny('no-contact');
  if (isAtWar(demander.diplomacy, targetId) || isAtWar(target.diplomacy, demanderId)) return deny('at-war');
  if (hasVassalLink(state, demanderId, targetId)) return deny('vassal-relationship');
  if (hasTreatyBetween(state, demanderId, targetId, 'alliance')) return deny('allied');
  if (hasTreatyBetween(state, demanderId, targetId, 'non_aggression_pact')) return deny('non-aggression-pact');
  if (getLiveTributeBetween(state, demanderId, targetId)) return deny('active-tribute');

  if (mode === 'propose') {
    if (pendingTributeBetween(state, demanderId, targetId)) return deny('pending-demand');
    const last = getLastTributeDemandTurn(state, demanderId, targetId);
    if (last !== null && Number.isFinite(last) && Number.isFinite(state.turn) && state.turn - last < TRIBUTE_COOLDOWN_ROUNDS) return deny('cooldown');
    if (getRelationship(demander.diplomacy, targetId) < TRIBUTE_RELATIONSHIP_FLOOR) return deny('relations-too-hostile');

    const intel = options.intel ?? buildViewerMilitaryIntel(state, demanderId);
    const strength = getTributeStrengthDenial(
      estimatePerceivedCivStrength(intel, demanderId, demanderEra),
      estimatePerceivedCivStrength(intel, targetId, demanderEra),
    );
    if (strength) return deny(strength);
  }

  return { ok: true, terms: getTributeTerms(demanderId, targetId, demanderEra) };
}

const TRIBUTE_DEMAND_ISSUED_EVENT = 'tribute_demand_issued';

/**
 * What `targetId` did with the most recent tribute demand `demanderId` made of it (#1934), read only from what the
 * demander itself knows: its own diplomatic history, the request it sent and the contract between them.
 * - `none`: no demand within `TRIBUTE_GRIEVANCE_ROUNDS` (a war over it keeps it standing), a paid tribute that has run
 *   its course, or a peace made since;
 * - `pending`: the target has not answered yet and the demand is still live;
 * - `paying`: the target accepted and the contract is live;
 * - `spurned`: the target refused, or let the demand expire unanswered. Ignoring a demand is refusing it.
 * A spurned demand is the warning the AI gives before a distant war (`refused-tribute`).
 */
export type TributeDemandStanding = 'none' | 'pending' | 'paying' | 'spurned';

export function getTributeDemandStanding(state: GameState, demanderId: string, targetId: string): TributeDemandStanding {
  if (!getCivilizationLiveness(state, demanderId).living || !getCivilizationLiveness(state, targetId).living) return 'none';
  if (getLiveTributeBetween(state, demanderId, targetId)?.tribute.payerId === targetId) return 'paying';
  const events = getMajorCiv(state.civilizations, demanderId)?.diplomacy.events ?? [];
  let demandTurn: number | null = null;
  for (const event of events) {
    if (event.type === TRIBUTE_DEMAND_ISSUED_EVENT && event.otherCiv === targetId
      && Number.isFinite(event.turn)
      && (demandTurn === null || event.turn > demandTurn)) demandTurn = event.turn;
  }
  if (demandTurn === null) return 'none';
  const since = (type: string) => events.some(event =>
    event.type === type && event.otherCiv === targetId && Number.isFinite(event.turn) && event.turn >= demandTurn);
  if (since('tribute_accepted') || since('peace_made')) return 'none';
  // A grievance the demander went to war over stands until that war ends in peace.
  const atWar = isAtWar(requireMajorCiv(state.civilizations, demanderId, 'getTributeDemandStanding').diplomacy, targetId)
    || isAtWar(requireMajorCiv(state.civilizations, targetId, 'getTributeDemandStanding').diplomacy, demanderId);
  if (!atWar && (!Number.isFinite(state.turn) || state.turn - demandTurn > TRIBUTE_GRIEVANCE_ROUNDS)) return 'none';
  if (since('tribute_refused')) return 'spurned';
  const live = (state.pendingDiplomacyRequests ?? []).some(request =>
    request.type === 'tribute' && request.fromCivId === demanderId && request.toCivId === targetId
    && request.turnIssued === demandTurn && isDiplomaticRequestLive(state, request));
  if (live) return 'pending';
  return Number.isFinite(state.turn) && state.turn - demandTurn >= PENDING_DIPLOMATIC_REQUEST_TTL_TURNS ? 'spurned' : 'none';
}

export type TributeDemandResult = Result<{ state: GameState; request: PendingDiplomaticRequest; events: readonly PendingEvent[] }, TributeDenialReason, { state: GameState; events: readonly PendingEvent[] }>;

function withEvent(state: GameState, civId: string, type: string, otherCiv: string): GameState {
  requireMajorCiv(state.civilizations, civId, 'tribute event');
  return withMajorCiv(state, civId, current => ({
    ...current,
    diplomacy: { ...current.diplomacy, events: [...current.diplomacy.events, { type, turn: state.turn, otherCiv, weight: 1 }] },
  }));
}

/**
 * Makes a demand: legality is re-resolved here (never trusted from a preview), the terms are frozen into a pending
 * request addressed to the target, and the demand is stamped in both civs' diplomatic history (the cooldown source).
 * The target answers through `acceptTributeDemand` / `refuseTributeDemand`; nothing is auto-accepted here.
 */
export function demandTribute(
  state: GameState,
  demanderId: string,
  targetId: string,
  options: TributeEligibilityOptions = {},
): TributeDemandResult {
  const events: PendingEvent[] = [];
  const eligibility = getTributeDemandEligibility(state, demanderId, targetId, { ...options, mode: 'propose' });
  if (!eligibility.ok) return { ok: false, state, reason: eligibility.reason, events };
  const { terms } = eligibility;
  const request: PendingDiplomaticRequest = {
    id: `tribute:${demanderId}:${targetId}:${state.turn}`,
    type: 'tribute',
    fromCivId: demanderId,
    toCivId: targetId,
    turnIssued: state.turn,
    turnsRemaining: terms.rounds,
    tribute: { ...terms },
  };
  let next: GameState = { ...state, pendingDiplomacyRequests: [...(state.pendingDiplomacyRequests ?? []), request] };
  next = withEvent(next, demanderId, 'tribute_demanded', targetId);
  next = withEvent(next, targetId, 'tribute_demanded', demanderId);
  // The pair's shared events do not say which side asked; only the demander's own record carries this one.
  next = withEvent(next, demanderId, TRIBUTE_DEMAND_ISSUED_EVENT, targetId);
  events.push({ type: 'diplomacy:tribute-demanded', data: { demanderId, targetId, goldPerRound: terms.goldPerRound, rounds: terms.rounds } });
  return { ok: true, state: next, request, events };
}

export type TributeResponseResult = Result<{ state: GameState; events: readonly PendingEvent[] }, 'request-not-found' | 'request-no-longer-valid', { state: GameState; events: readonly PendingEvent[] }>;

function findTributeRequest(state: GameState, actingCivId: string, requestId: string): PendingDiplomaticRequest | undefined {
  const request = (state.pendingDiplomacyRequests ?? []).find(candidate => candidate.id === requestId);
  return request && request.type === 'tribute' && request.toCivId === actingCivId && request.tribute ? request : undefined;
}

/** Accepting creates the bounded contract with the *proposed* terms, after revalidating the structural facts. */
export function acceptTributeDemand(state: GameState, actingCivId: string, requestId: string): TributeResponseResult {
  const events: PendingEvent[] = [];
  const request = findTributeRequest(state, actingCivId, requestId);
  if (!request || !request.tribute) return { ok: false, state, reason: 'request-not-found', events };
  if (!isDiplomaticRequestLive(state, request)) return { ok: false, state, reason: 'request-no-longer-valid', events };
  const eligibility = getTributeDemandEligibility(state, request.fromCivId, request.toCivId, { mode: 'respond' });
  if (!eligibility.ok) return { ok: false, state, reason: 'request-no-longer-valid', events };

  const { rounds, ...terms } = request.tribute;
  const committed = commitTributeAgreement(removeDiplomaticRequest(state, requestId), terms, rounds);
  if (requireMajorCiv(committed.civilizations, terms.demanderId, 'acceptTributeDemand').diplomacy.treaties === requireMajorCiv(state.civilizations, terms.demanderId, 'acceptTributeDemand').diplomacy.treaties) {
    return { ok: false, state, reason: 'request-no-longer-valid', events };
  }
  events.push({ type: 'diplomacy:tribute-accepted', data: { demanderId: terms.demanderId, payerId: terms.payerId, goldPerRound: terms.goldPerRound, rounds } });
  return { ok: true, state: committed, events };
}

/**
 * Refusing costs relations once (applied to each civ's own view of the other) and is recorded in history. It does not
 * declare war: any later war is the demander's separate decision through the ordinary declare-war path.
 */
export function refuseTributeDemand(state: GameState, actingCivId: string, requestId: string): TributeResponseResult {
  const events: PendingEvent[] = [];
  const request = findTributeRequest(state, actingCivId, requestId);
  if (!request) return { ok: false, state, reason: 'request-not-found', events };
  if (!isDiplomaticRequestLive(state, request)) return { ok: false, state, reason: 'request-no-longer-valid', events };
  let next = removeDiplomaticRequest(state, requestId);
  const demander = next.civilizations[request.fromCivId];
  const payer = next.civilizations[request.toCivId];
  if (demander && payer) {
    next = {
      ...next,
      civilizations: {
        ...next.civilizations,
        [request.fromCivId]: { ...demander, diplomacy: modifyRelationship(demander.diplomacy, request.toCivId, -TRIBUTE_REFUSAL_RELATIONSHIP_PENALTY) },
        [request.toCivId]: { ...payer, diplomacy: modifyRelationship(payer.diplomacy, request.fromCivId, -TRIBUTE_REFUSAL_RELATIONSHIP_PENALTY) },
      },
    };
    next = withEvent(next, request.fromCivId, 'tribute_refused', request.toCivId);
    next = withEvent(next, request.toCivId, 'tribute_refused', request.fromCivId);
  }
  events.push({ type: 'diplomacy:tribute-refused', data: { demanderId: request.fromCivId, payerId: request.toCivId } });
  return { ok: true, state: next, events };
}

export interface TributeSettlement {
  state: GameState;
  /** Gold to add to each civ's gross credit this round (negative for the payer). */
  goldDeltaByCiv: Record<string, number>;
  events: readonly PendingEvent[];
}

function removeTributeBetween(state: GameState, terms: TributeTerms): GameState {
  const nextCivilizations = { ...state.civilizations };
  for (const holderId of [terms.demanderId, terms.payerId]) {
    const civ = nextCivilizations[holderId];
    if (!civ) continue;
    nextCivilizations[holderId] = {
      ...civ,
      diplomacy: {
        ...civ.diplomacy,
        treaties: civ.diplomacy.treaties.filter(treaty => !(isTributeTreaty(treaty)
          && treaty.tribute.demanderId === terms.demanderId && treaty.tribute.payerId === terms.payerId)),
      },
    };
  }
  return {
    ...state,
    civilizations: nextCivilizations,
  };
}

/**
 * One civ's share of the round's tribute. Run once per civ per round, before the treaty tick. The payer's own copy
 * pays (the demander's mirror is never charged, so a mirrored contract cannot double-pay); the payment is capped at the
 * payer's treasury and never creates debt or extends the term. A contract that is no longer live is removed from both
 * civs and reported once, with no payment.
 */
export function settleTributeForCiv(state: GameState, civId: string): TributeSettlement {
  const events: PendingEvent[] = [];
  const civ = state.civilizations[civId];
  const goldDeltaByCiv: Record<string, number> = {};
  if (!civ) return { state, goldDeltaByCiv, events };
  let next = state;
  let remainingTreasury = Number.isFinite(civ.gold) ? Math.max(0, Math.floor(civ.gold)) : 0;
  for (const treaty of civ.diplomacy.treaties) {
    if (!isTributeTreaty(treaty)) continue;
    const terms = treaty.tribute;
    if (terms.payerId !== civId && terms.demanderId !== civId) continue;
    if (!isTributeContractLive(next, terms)) {
      next = removeTributeBetween(next, terms);
      const reason = !getCivilizationLiveness(next, terms.demanderId).living || !getCivilizationLiveness(next, terms.payerId).living
        ? 'eliminated'
        : hasVassalLink(next, terms.demanderId, terms.payerId) ? 'vassalage' : 'war';
      events.push({ type: 'diplomacy:tribute-ended', data: { demanderId: terms.demanderId, payerId: terms.payerId, reason } });
      continue;
    }
    if (terms.payerId !== civId) continue;
    const payment = Math.min(terms.goldPerRound, remainingTreasury);
    if (payment > 0) {
      remainingTreasury -= payment;
      goldDeltaByCiv[civId] = (goldDeltaByCiv[civId] ?? 0) - payment;
      goldDeltaByCiv[terms.demanderId] = (goldDeltaByCiv[terms.demanderId] ?? 0) + payment;
    }
    if (!Number.isFinite(treaty.turnsRemaining) || treaty.turnsRemaining <= 1) {
      events.push({ type: 'diplomacy:tribute-ended', data: { demanderId: terms.demanderId, payerId: terms.payerId, reason: 'expired' } });
    }
  }
  return { state: next, goldDeltaByCiv, events };
}
