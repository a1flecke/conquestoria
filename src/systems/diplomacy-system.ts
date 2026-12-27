import { announced } from '@/kernel/event-bus';
import { published } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import { requireIndex } from '@/systems/record-entry';
/**
 * Diplomacy integration layer + public command surface.
 *
 * The domain logic lives in cohesive modules; this file owns only the flows
 * that coordinate several of them -- proposing a treaty or peace (consent ->
 * commit), executing a `DiplomaticAction`, and accepting/rejecting a pending
 * request -- and re-exports the cross-domain commands the app calls.
 *
 * Domain map (dependency direction is downward only; `diplomacy-system.ts` is
 * the sole module that may import from all of them, and none may import it --
 * pinned by `tests/application/architecture-boundaries.test.ts`):
 *
 *   diplomacy-system      integration: propose/apply/accept/reject + barrel
 *     diplomacy-vassalage   GameState vassalage commands, per-turn tick
 *       diplomacy-war         war/peace transitions, war-bloc propagation
 *         diplomacy-vassal-rules  vassalage constants/eligibility/pure transitions
 *           diplomacy-leagues     defensive leagues (leaf)
 *     diplomacy-treaties    sign/break/expire/commit
 *     diplomacy-actions     available-action projection
 *     diplomacy-requests    pending-request queue (leaf)
 *     diplomacy-embargoes   embargoes (leaf)
 *     diplomacy-treachery   betrayal reputation
 *       diplomacy-state       DiplomacyState construction + primitive writes (leaf)
 *       diplomacy-queries     read-only relationship/war/treaty questions (leaf)
 *
 * Reads (`isAtWar`, `getRelationship`, `hasTreatyBetween`, `hasAllianceTreaty`)
 * come from `diplomacy-queries`; domain-specific helpers come from their
 * domain module. This barrel deliberately does not re-export them, nor the
 * single-side `declareWar` / `makePeace` / `signTreaty` building blocks (#1011).
 */
import type { GameState } from '@/core/types';
import type { DiplomaticAction } from '@/core/types/diplomacy';
import type { EventBus } from '@/kernel/event-bus';
import { cancelInvalidNetworkPlans } from '@/systems/network-plan-system';
import {
  getReabsorbQuote,
  tryReabsorbBreakaway,
} from '@/systems/breakaway-system';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { hasMetCivilization } from '@/systems/discovery-system';
import { hasKnownStrategicCapability, hasManhattanProject } from '@/systems/strategic-arsenal-system';
import { evaluatePeaceConsent, evaluateTreatyConsent, evaluateTributeConsent, type AgreementKind } from '@/systems/treaty-consent';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';
import { getRelationship, isAtWar, hasTreatyBetween } from '@/systems/diplomacy-queries';
import { commitTreatyAgreement, hasArmsControlTreaty } from '@/systems/diplomacy-treaties';
import {
  checkDiplomaticActionOffer,
  isOfferedDiplomaticAction,
  OFFERED_DIPLOMATIC_ACTIONS,
  type DiplomacyActionContext,
  type DiplomaticActionDenialReason,
} from '@/systems/diplomacy-actions';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import {
  enqueuePeaceRequest,
  enqueueTreatyProposal,
  isDiplomaticRequestLive,
  isWarResolutionRequestPair,
  removeDiplomaticRequest,
} from '@/systems/diplomacy-requests';
import {
  canPetitionIndependence,
  getVassalageEligibility,
  hasActiveVassalage,
  isVassalBlocked,
} from '@/systems/diplomacy-vassal-rules';
import { declareMajorWar, makeMajorPeace, resolveOpponentKind } from '@/systems/diplomacy-war';
import { isWarStalemated } from '@/systems/war-history-system';
import { acceptTributeDemand, demandTribute, getTributeDemandEligibility, refuseTributeDemand } from '@/systems/diplomacy-tribute';
import {
  acceptWithdrawalDemand,
  decideBorderWithdrawalAsAI,
  demandWithdrawal,
  getBorderConfrontationEligibility,
  refuseWithdrawalDemand,
} from '@/systems/border-confrontation';
import { buildViewerMilitaryIntel, estimatePerceivedCivStrength } from '@/systems/diplomatic-strength';
import {
  commitVassalageAgreement,
  defendVassal,
  proposeIndependence,
  proposeVassalage,
  releaseVassal,
  resolveIndependence,
} from '@/systems/diplomacy-vassalage';

// Public cross-domain command surface (#1011).
export { declareMajorWar, makeMajorPeace, applyVassalageWarConsequences } from '@/systems/diplomacy-war';
export {
  getAvailableActions,
  DIPLOMATIC_ACTION_DENIAL_MESSAGES,
  type DiplomacyActionContext,
  type DiplomaticActionDenialReason,
} from '@/systems/diplomacy-actions';

/**
 * #1334: an AI target's answer to a tribute demand, from its OWN perception of the demander (its visible and remembered
 * units, with the same uncertainty bounds), compared with its own strength. Never reads the demander's real army.
 */
function decideTributeAsAI(state: GameState, targetId: string, demanderId: string): { accepted: boolean } {
  const target = state.civilizations[targetId];
  if (!target) return { accepted: false };
  const intel = buildViewerMilitaryIntel(state, targetId);
  const era = resolveCivilizationEra(target.techState.completed);
  return evaluateTributeConsent({
    demanderEstimate: estimatePerceivedCivStrength(intel, demanderId, era),
    ownStrength: estimatePerceivedCivStrength(intel, targetId, era).midpoint,
  });
}

export function proposeTreatyAgreement(state: GameState, fromCivId: string, toCivId: string, kind: AgreementKind, bus: EventBus): GameState {
  const from = state.civilizations[fromCivId];
  const target = state.civilizations[toCivId];
  if (!from || !target) return state;
  if (from.diplomacy.vassalage.overlord || target.diplomacy.vassalage.overlord) return state;
  if (kind === 'peace') {
    if (!isAtWar(from.diplomacy, toCivId) || !isAtWar(target.diplomacy, fromCivId)) return state;
    if (target.isHuman) return published(bus, enqueuePeaceRequest(state, fromCivId, toCivId));
    // #901 follow-up: no perceived-strength estimate is threaded here yet (that
    // is AI-perception-layer work), so peace consent is currently
    // relationship-only -- see TreatyConsentInput.targetVisibleStrength.
    const consent = evaluatePeaceConsent({
      kind,
      relationship: getRelationship(target.diplomacy, fromCivId),
      diplomacyFocus: resolveCivDefinition(state, target.civType)?.personality.diplomacyFocus ?? 0.5,
      targetHasKnownStrategicCapability: false,
      actorHasKnownStrategicCapability: false,
      warStalemated: isWarStalemated(state, fromCivId, toCivId),
    });
    if (!consent.accepted) {
      // #1090: previously silent -- the computed refusal reason reached nobody.
      bus.emit('diplomacy:peace-declined', { proposerCivId: fromCivId, targetCivId: toCivId, reason: consent.reason });
      return state;
    }
    bus.emit('diplomacy:peace-made', { civA: fromCivId, civB: toCivId });
    const peaced = makeMajorPeace(state, fromCivId, toCivId, bus);
    return cancelInvalidNetworkPlans({
      ...peaced,
      // Same pair-level war-resolution-request cleanup acceptDiplomaticRequest
      // does on commit -- an immediate AI-consented peace must not leave the
      // other side's now-moot "incoming peace/settlement request" rotting in
      // the panel.
      pendingDiplomacyRequests: (peaced.pendingDiplomacyRequests ?? []).filter(
        candidate => !isWarResolutionRequestPair(candidate, fromCivId, toCivId),
      ),
    }).state;
  }
  if (hasTreatyBetween(state, fromCivId, toCivId, kind)) return state;
  if (target.isHuman) return published(bus, enqueueTreatyProposal(state, fromCivId, toCivId, kind, kind === 'non_aggression_pact' ? 10 : -1));
  const consent = evaluateTreatyConsent({
    kind,
    relationship: getRelationship(target.diplomacy, fromCivId),
    diplomacyFocus: resolveCivDefinition(state, target.civType)?.personality.diplomacyFocus ?? 0.5,
    targetHasKnownStrategicCapability: hasManhattanProject(state, toCivId),
    actorHasKnownStrategicCapability: hasKnownStrategicCapability(state, toCivId, fromCivId),
  });
  if (consent.accepted) return published(bus, commitTreatyAgreement(state, fromCivId, toCivId, kind));
  // #1090: previously silent -- the computed refusal reason reached nobody.
  bus.emit('diplomacy:treaty-declined', { proposerCivId: fromCivId, targetCivId: toCivId, treaty: kind, reason: consent.reason });
  return state;
}

export function canReabsorbBreakaway(
  state: GameState,
  ownerId: string,
  breakawayId: string,
): boolean {
  return getReabsorbQuote(state, ownerId, breakawayId).ok;
}

/**
 * The acting civ's own gating inputs for `getAvailableActions` / `checkDiplomaticActionOffer`, derived from state
 * in one place. The panel, the AI and the executor all build the same context from this, so the tech / era /
 * arms-control inputs cannot drift between "what is offered" and "what is allowed" (#1027's World-Age bug).
 */
function getDiplomacyActionContext(state: GameState, civId: string): DiplomacyActionContext {
  const completedTechs = state.civilizations[civId]?.techState.completed ?? [];
  return {
    completedTechs,
    civilizationEra: resolveCivilizationEra(completedTechs),
    hasArmsControlTreaty: hasArmsControlTreaty(state, civId),
  };
}

export type DiplomaticActionEligibility = Result<object, DiplomaticActionDenialReason>;

/**
 * The single answer to "may `actorId` do `action` to `targetCivId` right now, and if not why" (#1221).
 *
 * The offer list (`getAvailableDiplomaticActions`), the player's executor (`applyDiplomaticAction`) and the AI's
 * decision loop all ask this, so a direct call cannot do what the panel would withhold. It is omniscient
 * validation; the copy for a refusal never names a civilization.
 *
 * Contact is checked first, for every action, before anything that would describe the other civ (vassal status,
 * treaties, war): an unmet civ and a civ that does not exist both get `not-met`, so a refusal cannot confirm that a
 * civilization exists or say anything about it. No action is lost by this: every action outside the treaty/war
 * family already needs a relationship that is contact evidence (`request_peace` a war, the vassal actions a
 * vassalage treaty, `reabsorb_breakaway` a breakaway origin, `offer_vassalage` checks contact itself), and the
 * embargo/league actions have no execution path. It is also the #435 guard: no treaty or war record is ever written
 * between unmet civs. Legality is not willingness: an AI declining a legal proposal is an outcome, not a denial here.
 */
export function resolveDiplomaticAction(
  state: GameState,
  actorId: string,
  targetCivId: string,
  action: DiplomaticAction,
): DiplomaticActionEligibility {
  const deny = (reason: DiplomaticActionDenialReason): DiplomaticActionEligibility => ({ ok: false, reason });
  const actor = state.civilizations[actorId];
  if (!actor) return deny('not-available');
  if (actorId === targetCivId) return deny('self-target');
  const target = state.civilizations[targetCivId];
  // An unmet civ and a missing one are the same answer (`hasMetCivilization` is false for both). Issue #435: a treaty
  // or war record between unmet civs would become contact "evidence" and cascade into mass discovery.
  if (!target || !hasMetCivilization(state, actorId, targetCivId)) return deny('not-met');
  if (!getCivilizationLiveness(state, actorId).living || !getCivilizationLiveness(state, targetCivId).living) {
    return deny('not-alive');
  }

  if (isVassalBlocked(action, Boolean(actor.diplomacy.vassalage.overlord))) return deny('vassal-restricted');
  if (action !== 'declare_war' && isVassalBlocked(action, Boolean(target.diplomacy.vassalage.overlord))) {
    return deny('vassal-restricted');
  }
  // `declareMajorWar` refuses war on the attacker's own vassal; the resolver says so too, or the AI chose that war
  // every round and the player's executor reported a war it never wrote (#2133, lh-veteran-medium).
  if (action === 'declare_war' && actor.diplomacy.vassalage.vassals.includes(targetCivId)) return deny('vassal-restricted');

  if (isOfferedDiplomaticAction(action)) {
    return checkDiplomaticActionOffer(actor.diplomacy, targetCivId, getDiplomacyActionContext(state, actorId), action);
  }

  // Actions outside the offer table keep their own canonical predicate; the executor below calls the same one.
  switch (action) {
    case 'offer_vassalage':
      return getVassalageEligibility(state, actorId, targetCivId).ok ? { ok: true } : deny('not-available');
    case 'petition_independence':
      return hasActiveVassalage(state, actorId, targetCivId) && canPetitionIndependence(state, actorId)
        ? { ok: true } : deny('not-available');
    case 'release_vassal':
    case 'defend_vassal':
      return hasActiveVassalage(state, targetCivId, actorId) ? { ok: true } : deny('not-available');
    case 'reabsorb_breakaway':
      return canReabsorbBreakaway(state, actorId, targetCivId) ? { ok: true } : deny('not-available');
    case 'demand_tribute': {
      // #1334: the tribute rule owns its own legality (it needs the demander's viewer-safe intel, not just a diplomacy ledger).
      const tribute = getTributeDemandEligibility(state, actorId, targetCivId);
      return tribute.ok ? { ok: true } : deny(tribute.reason);
    }
    case 'demand_withdrawal': {
      // #1766: the border-confrontation rule owns its own legality, including what the approached civ can actually see.
      const confrontation = getBorderConfrontationEligibility(state, actorId, targetCivId);
      return confrontation.ok ? { ok: true } : deny(confrontation.reason);
    }
    case 'invite_to_league': case 'join_embargo': case 'leave_league':
    case 'petition_league': case 'propose_embargo': case 'propose_league':
    default:
      // Embargo / league actions: removed from the offer surface in #998 / #1030 and never had an execution path.
      return deny('not-available');
  }
}

/**
 * The actions `actorId` is offered against `targetCivId`: the offer table filtered by the executor's own
 * eligibility, so a button is shown exactly when pressing it can do something (offered ⇒ executable).
 */
export function getAvailableDiplomaticActions(
  state: GameState,
  actorId: string,
  targetCivId: string,
): DiplomaticAction[] {
  return OFFERED_DIPLOMATIC_ACTIONS.filter(action => resolveDiplomaticAction(state, actorId, targetCivId, action).ok);
}

export type DiplomaticActionResult = Result<{ state: GameState }, DiplomaticActionDenialReason, { state: GameState }>;

/**
 * Executes a diplomatic action after re-running `resolveDiplomaticAction` against the current state (#1221).
 *
 * `ok: false` means the action was mechanically unavailable: `state` is the input, untouched, and `reason`
 * has copy in `DIPLOMATIC_ACTION_DENIAL_MESSAGES`. `ok: true` means the action was legal and was carried out
 * as far as the other side allows: an AI that declines a legal treaty or peace proposal still returns
 * `ok: true` with the state it left (the decline is announced by its own event). Callers that need to tell
 * "done" from "declined" compare states, exactly as before.
 */
export function applyDiplomaticAction(
  state: GameState,
  actorId: string,
  targetCivId: string,
  action: DiplomaticAction,
  bus: EventBus,
): DiplomaticActionResult {
  const eligibility = resolveDiplomaticAction(state, actorId, targetCivId, action);
  if (!eligibility.ok) return { ok: false, state, reason: eligibility.reason };

  const target = requireIndex(state.civilizations, targetCivId);
  const done = (next: GameState): DiplomaticActionResult => ({ ok: true, state: next });

  switch (action) {
    case 'offer_vassalage':
      return done(proposeVassalage(state, actorId, targetCivId, bus));
    case 'petition_independence':
      return done(proposeIndependence(state, actorId, targetCivId, bus));
    case 'release_vassal':
      return done(releaseVassal(state, actorId, targetCivId, bus));
    case 'defend_vassal':
      return done(defendVassal(state, actorId, targetCivId, bus));
    case 'declare_war': {
      const next = declareMajorWar(state, actorId, targetCivId, bus);
      if (next !== state) bus.emit('diplomacy:war-declared', { attackerId: actorId, defenderId: targetCivId, opponentKind: resolveOpponentKind(targetCivId) });
      return done(next);
    }
    case 'request_peace':
      return done(proposeTreatyAgreement(state, actorId, targetCivId, 'peace', bus));
    case 'non_aggression_pact':
    case 'trade_agreement':
    case 'open_borders':
    case 'alliance':
    case 'legacy_pact':
    case 'arms_control_pact':
      return done(proposeTreatyAgreement(state, actorId, targetCivId, action, bus));
    case 'demand_tribute': {
      const demand = announced(bus, demandTribute(state, actorId, targetCivId));
      if (!demand.ok) return { ok: false, state, reason: demand.reason };
      // A human target answers later through the request flow; an AI answers now from its own perception.
      if (target.isHuman) return done(demand.state);
      const answered = decideTributeAsAI(demand.state, targetCivId, actorId).accepted
        ? announced(bus, acceptTributeDemand(demand.state, targetCivId, demand.request.id))
        : announced(bus, refuseTributeDemand(demand.state, targetCivId, demand.request.id));
      return done(answered.ok ? answered.state : demand.state);
    }
    case 'demand_withdrawal': {
      const demand = announced(bus, demandWithdrawal(state, actorId, targetCivId));
      if (!demand.ok) return { ok: false, state, reason: demand.reason };
      // A human target answers later through the request flow; an AI answers now from its own perception.
      if (target.isHuman) return done(demand.state);
      const answered = decideBorderWithdrawalAsAI(demand.state, targetCivId, actorId).accepted
        ? announced(bus, acceptWithdrawalDemand(demand.state, targetCivId, demand.request.id))
        : announced(bus, refuseWithdrawalDemand(demand.state, targetCivId, demand.request.id));
      return done(answered.ok ? answered.state : demand.state);
    }
    case 'reabsorb_breakaway': {
      const cityId = target.breakaway?.originCityId;
      const nextState = tryReabsorbBreakaway(state, actorId, targetCivId, bus);
      if (cityId) {
        bus.emit('faction:breakaway-reabsorbed', {
          civId: targetCivId,
          ownerId: actorId,
          cityId,
          how: 'offer',
        });
      }
      return done(nextState);
    }
    case 'invite_to_league': case 'join_embargo': case 'leave_league':
    case 'petition_league': case 'propose_embargo': case 'propose_league':
    default:
      // Unreachable: `resolveDiplomaticAction` denies every action without an execution path.
      return { ok: false, state, reason: 'not-available' };
  }
}

/** Why accepting a pending request did nothing. Copy never names a civilization. */
export type DiplomaticRequestDenialReason = 'request-not-found' | 'request-no-longer-valid';

export const DIPLOMATIC_REQUEST_DENIAL_MESSAGES: Record<DiplomaticRequestDenialReason, string> = {
  'request-not-found': 'That proposal is no longer there.',
  'request-no-longer-valid': 'That proposal is no longer valid, so nothing was signed.',
};

export type DiplomaticRequestResult = Result<{ state: GameState }, DiplomaticRequestDenialReason, { state: GameState }>;

/**
 * Accepts a pending request addressed to `actingCivId`.
 *
 * `ok: false` leaves the state exactly as it was. In particular a stale or no-longer-committable accept is NOT
 * quietly turned into a rejection (which used to remove the request and read to the controller as success,
 * #1221): it is a typed refusal, no decline event is sent, and the player can still decline the request
 * themselves. A request past its time-to-live is removed by the per-turn prune, not here.
 */
export function acceptDiplomaticRequest(
  state: GameState,
  actingCivId: string,
  requestId: string,
  bus: EventBus,
): DiplomaticRequestResult {
  const refuse = (reason: DiplomaticRequestDenialReason): DiplomaticRequestResult => ({ ok: false, state, reason });
  const accepted = (next: GameState): DiplomaticRequestResult => ({ ok: true, state: next });
  const request = (state.pendingDiplomacyRequests ?? []).find(candidate => candidate.id === requestId);
  if (!request || request.toCivId !== actingCivId) return refuse('request-not-found');
  if (!isDiplomaticRequestLive(state, request)) return refuse('request-no-longer-valid');

  const actor = state.civilizations[request.fromCivId];
  const target = state.civilizations[request.toCivId];
  if (!actor || !target) return refuse('request-no-longer-valid');

  if (request.type === 'independence') {
    const result = resolveIndependence(state, request.fromCivId, request.toCivId, true, bus);
    return result === state ? refuse('request-no-longer-valid') : accepted(result);
  }

  if (request.type === 'tribute') {
    const result = announced(bus, acceptTributeDemand(state, actingCivId, requestId));
    return result.ok ? accepted(result.state) : refuse('request-no-longer-valid');
  }

  if (request.type === 'withdrawal') {
    const result = announced(bus, acceptWithdrawalDemand(state, actingCivId, requestId));
    return result.ok ? accepted(result.state) : refuse('request-no-longer-valid');
  }

  if (request.type === 'treaty') {
    if (!request.treatyType || request.treatyType === 'tribute') return refuse('request-no-longer-valid');
    const committed = request.treatyType === 'vassalage'
      ? commitVassalageAgreement(state, request.fromCivId, request.toCivId, bus)
      : published(bus, commitTreatyAgreement(state, request.fromCivId, request.toCivId, request.treatyType));
    return committed === state ? refuse('request-no-longer-valid') : accepted(committed);
  }

  if (request.type !== 'peace'
    || !getCivilizationLiveness(state, request.fromCivId).living
    || !getCivilizationLiveness(state, request.toCivId).living
    || actor.diplomacy.vassalage.overlord || target.diplomacy.vassalage.overlord
    || !isAtWar(actor.diplomacy, request.toCivId) || !isAtWar(target.diplomacy, request.fromCivId)) {
    return refuse('request-no-longer-valid');
  }

  bus.emit('diplomacy:peace-made', { civA: request.fromCivId, civB: request.toCivId });
  const peaced = makeMajorPeace(state, request.fromCivId, request.toCivId, bus);
  return accepted(cancelInvalidNetworkPlans({
    ...peaced,
    pendingDiplomacyRequests: (peaced.pendingDiplomacyRequests ?? []).filter(
      candidate => !isWarResolutionRequestPair(candidate, request.fromCivId, request.toCivId),
    ),
  }).state);
}

export function rejectDiplomaticRequest(
  state: GameState,
  actingCivId: string,
  requestId: string,
  bus?: EventBus,
): GameState {
  const request = (state.pendingDiplomacyRequests ?? []).find(candidate => candidate.id === requestId);
  if (!request || request.toCivId !== actingCivId) {
    return state;
  }

  if (!isDiplomaticRequestLive(state, request)) return removeDiplomaticRequest(state, requestId);

  if (request.type === 'independence') {
    if (!bus) return removeDiplomaticRequest(state, requestId);
    const result = resolveIndependence(state, request.fromCivId, request.toCivId, false, bus);
    return result === state ? removeDiplomaticRequest(state, requestId) : result;
  }

  // #1334: an *explicit* refusal of a tribute demand costs relations (once) and is recorded; a call with no bus is an
  // internal drop (an expired or invalid request) and has no diplomatic consequence.
  if (request.type === 'tribute') {
    if (!bus) return removeDiplomaticRequest(state, requestId);
    const refused = announced(bus, refuseTributeDemand(state, actingCivId, requestId));
    return refused.ok ? refused.state : state;
  }

  // #1766: an explicit refusal of a withdrawal demand costs relations once and is recorded; an internal drop with no
  // bus (an expired or structurally invalid demand) carries no diplomatic consequence.
  if (request.type === 'withdrawal') {
    if (!bus) return removeDiplomaticRequest(state, requestId);
    const refused = announced(bus, refuseWithdrawalDemand(state, actingCivId, requestId));
    return refused.ok ? refused.state : state;
  }

  // #901: an *explicit* decline (caller passed a bus) of a treaty proposal
  // notifies the original proposer. Internal `acceptDiplomaticRequest`
  // fall-throughs for a lapsed/invalid request pass no bus and stay silent --
  // those did not "decline" anything.
  if (bus && request.type === 'treaty' && request.treatyType) {
    bus.emit('diplomacy:treaty-declined', {
      proposerCivId: request.fromCivId,
      targetCivId: request.toCivId,
      treaty: request.treatyType,
    });
  }
  if (bus && request.type === 'settlement') {
    bus.emit('diplomacy:settlement-declined', { proposerCivId: request.fromCivId, targetCivId: request.toCivId });
  }

  return {
    ...state,
    pendingDiplomacyRequests: (state.pendingDiplomacyRequests ?? []).filter(candidate => candidate.id !== requestId),
  };
}
