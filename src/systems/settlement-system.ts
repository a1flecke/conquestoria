import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import type { GameState } from '@/core/types';
import type { SettlementTerm } from '@/core/types/diplomacy';
import { getCivilizationLiveness, getOwnedCityCount, isAtWar } from '@/domain/civs';
import { getPendingWarResolutionRequestForPair, isDiplomaticRequestLive, removeWarResolutionRequestsForPair } from '@/systems/diplomacy-requests';
import { makeMajorPeace, type DiplomaticRequestResult } from '@/systems/diplomacy-system';
import { getVassalageEligibility } from '@/systems/diplomacy-vassal-rules';
import { commitVassalageAgreement, releaseVassal } from '@/systems/diplomacy-vassalage';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import { transferCapturedCityOwnership } from '@/systems/city-capture-system';
import { cancelInvalidNetworkPlans } from '@/domain/networks';
import { evaluateSettlementConsent } from '@/systems/settlement-consent';
import { withSettlementSigned } from '@/systems/war-history-system';

export type SettlementEligibility = Result<object, string>;

/**
 * Validates one term against `state` as if peace had already been made
 * between the two negotiating civs -- see {@link validateSettlementOffer},
 * which is the only caller that should construct that hypothetical state.
 * Exported separately so a caller that already has a post-peace state (or is
 * validating a single edited term in a UI) does not have to re-derive it.
 */
export function validateSettlementTerm(
  state: GameState,
  proposerCivId: string,
  recipientCivId: string,
  term: SettlementTerm,
): SettlementEligibility {
  const parties = new Set([proposerCivId, recipientCivId]);
  switch (term.kind) {
    case 'transfer_city': {
      if (!term.cityId || !term.fromCivId || !term.toCivId) {
        return { ok: false, reason: 'Incomplete city transfer term.' };
      }
      if (!parties.has(term.fromCivId) || !parties.has(term.toCivId) || term.fromCivId === term.toCivId) {
        return { ok: false, reason: 'A city transfer must be between the two negotiating civilizations.' };
      }
      if (state.civilizations[term.fromCivId]?.isEliminated || state.civilizations[term.toCivId]?.isEliminated) {
        return { ok: false, reason: 'Both civilizations must still be active.' };
      }
      const city = state.cities[term.cityId];
      if (!city || city.owner !== term.fromCivId) {
        return { ok: false, reason: 'That city is not held by the ceding civilization.' };
      }
      return { ok: true };
    }
    case 'reparations': {
      if (!term.fromCivId || !term.toCivId || term.goldAmount === undefined || !Number.isSafeInteger(term.goldAmount) || term.goldAmount <= 0) {
        return { ok: false, reason: 'Incomplete reparations term.' };
      }
      if (!parties.has(term.fromCivId) || !parties.has(term.toCivId) || term.fromCivId === term.toCivId) {
        return { ok: false, reason: 'Reparations must be between the two negotiating civilizations.' };
      }
      if (state.civilizations[term.fromCivId]?.isEliminated || state.civilizations[term.toCivId]?.isEliminated) {
        return { ok: false, reason: 'Both civilizations must still be active.' };
      }
      const payer = state.civilizations[term.fromCivId];
      if (!payer || !Number.isFinite(payer.gold) || payer.gold < term.goldAmount) {
        return { ok: false, reason: 'The paying civilization cannot afford this.' };
      }
      return { ok: true };
    }
    case 'vassalize': {
      if (!term.vassalId || !term.overlordId) {
        return { ok: false, reason: 'Incomplete vassalization term.' };
      }
      if (!parties.has(term.vassalId) || !parties.has(term.overlordId) || term.vassalId === term.overlordId) {
        return { ok: false, reason: 'Vassalization must be between the two negotiating civilizations.' };
      }
      return getVassalageEligibility(state, term.vassalId, term.overlordId);
    }
    case 'release_vassal': {
      if (!term.vassalId) return { ok: false, reason: 'Incomplete vassal-release term.' };
      const vassal = state.civilizations[term.vassalId];
      const overlordId = vassal?.diplomacy.vassalage.overlord;
      if (!vassal || !overlordId || vassal.isEliminated || state.civilizations[overlordId]?.isEliminated) {
        return { ok: false, reason: 'That civilization is not a vassal of the other negotiating party.' };
      }
      if (!parties.has(term.vassalId) || !parties.has(overlordId)) {
        return { ok: false, reason: 'That civilization is not a vassal of the other negotiating party.' };
      }
      return { ok: true };
    }
  }
}

/**
 * Validates a whole settlement offer, including bilateral war state and the
 * #1054 rule that a vassal's foreign policy belongs to its overlord. Every
 * term is checked against a state where peace has *already* been made between
 * the two parties -- a term like `vassalize` is only legal once the war it is
 * ending is over, and execution applies peace first for the same reason (see
 * {@link executeSettlement}). A partial failure returns the first illegal
 * term's reason; the whole offer is rejected, never applied piecemeal.
 */
export function validateSettlementOffer(
  state: GameState,
  proposerCivId: string,
  recipientCivId: string,
  terms: readonly SettlementTerm[],
): SettlementEligibility {
  const proposer = state.civilizations[proposerCivId];
  const recipient = state.civilizations[recipientCivId];
  if (!proposer || !recipient || proposerCivId === recipientCivId
    || !getCivilizationLiveness(state, proposerCivId).living
    || !getCivilizationLiveness(state, recipientCivId).living) {
    return { ok: false, reason: 'Both civilizations must exist.' };
  }
  if (proposer.diplomacy.vassalage.overlord || recipient.diplomacy.vassalage.overlord) {
    return { ok: false, reason: 'A vassal\'s foreign policy belongs to its overlord.' };
  }
  if (!isAtWar(proposer.diplomacy, recipientCivId) || !isAtWar(recipient.diplomacy, proposerCivId)) {
    return { ok: false, reason: 'A settlement conference requires an active war between these civilizations.' };
  }
  const postPeaceState = makeMajorPeace(state, proposerCivId, recipientCivId).state;
  // Reserve each payer's starting gold once. Incoming payments cannot fund
  // another term, so affordability is independent of the order of the offer.
  const remaining = new Map([[proposerCivId, proposer.gold], [recipientCivId, recipient.gold]]);
  const transferredCityIds = new Set<string>();
  const releasedVassalIds = new Set<string>();
  const cityCountByCiv = new Map([
    [proposerCivId, getOwnedCityCount(postPeaceState, proposerCivId)],
    [recipientCivId, getOwnedCityCount(postPeaceState, recipientCivId)],
  ]);
  const vassalizeTerms: SettlementTerm[] = [];
  for (const term of terms) {
    const result = validateSettlementTerm(postPeaceState, proposerCivId, recipientCivId, term);
    if (!result.ok) return result;
    if (term.kind === 'transfer_city' && term.cityId && term.fromCivId && term.toCivId) {
      if (transferredCityIds.has(term.cityId)) {
        return { ok: false, reason: 'That city is already included in this settlement.' };
      }
      transferredCityIds.add(term.cityId);
      cityCountByCiv.set(term.fromCivId, (cityCountByCiv.get(term.fromCivId) ?? 0) - 1);
      cityCountByCiv.set(term.toCivId, (cityCountByCiv.get(term.toCivId) ?? 0) + 1);
    } else if (term.kind === 'reparations' && term.fromCivId && term.goldAmount) {
      const available = remaining.get(term.fromCivId) ?? 0;
      if (!Number.isFinite(available) || term.goldAmount > available) return { ok: false, reason: 'The paying civilization cannot afford this.' };
      remaining.set(term.fromCivId, available - term.goldAmount);
    } else if (term.kind === 'vassalize') {
      if (vassalizeTerms.length > 0) {
        return { ok: false, reason: 'A settlement can include at most one vassalization term.' };
      }
      vassalizeTerms.push(term);
    } else if (term.kind === 'release_vassal' && term.vassalId) {
      if (releasedVassalIds.has(term.vassalId)) {
        return { ok: false, reason: 'That vassal is already included in this settlement.' };
      }
      releasedVassalIds.add(term.vassalId);
    }
  }
  for (const term of vassalizeTerms) {
    if (term.vassalId && (cityCountByCiv.get(term.vassalId) ?? 0) <= 0) {
      return { ok: false, reason: 'Both civilizations must still have a city.' };
    }
    if (term.overlordId && (cityCountByCiv.get(term.overlordId) ?? 0) <= 0) {
      return { ok: false, reason: 'Both civilizations must still have a city.' };
    }
  }
  return { ok: true };
}

function applySettlementTerm(state: GameState, term: SettlementTerm, turn: number): CommandOutcome<GameState> {
  switch (term.kind) {
    case 'transfer_city':
      return { state: transferCapturedCityOwnership(state, term.cityId!, term.toCivId!, turn), events: [] };
    case 'reparations': {
      const payer = state.civilizations[term.fromCivId!];
      const payee = state.civilizations[term.toCivId!];
      if (!payer || !payee) return { state, events: [] };
      const safePayerGold = Number.isFinite(payer.gold) ? Math.max(0, payer.gold) : 0;
      const safePayeeGold = Number.isFinite(payee.gold) ? Math.max(0, payee.gold) : 0;
      const safeAmount = typeof term.goldAmount === 'number' && Number.isFinite(term.goldAmount)
        ? Math.max(0, Math.min(safePayerGold, term.goldAmount))
        : 0;
      return {
        state: {
          ...state,
          civilizations: {
            ...state.civilizations,
            [term.fromCivId!]: { ...payer, gold: safePayerGold - safeAmount },
            [term.toCivId!]: { ...payee, gold: safePayeeGold + safeAmount },
          },
        },
        events: [],
      };
    }
    case 'vassalize': {
      const committed = commitVassalageAgreement(state, term.vassalId!, term.overlordId!);
      return { state: reconcileMinorCivLeagues(committed.state), events: committed.events };
    }
    case 'release_vassal': {
      const overlordId = state.civilizations[term.vassalId!]?.diplomacy.vassalage.overlord;
      if (!overlordId) return { state, events: [] };
      return releaseVassal(state, overlordId, term.vassalId!);
    }
  }
}

/**
 * The single executor for a negotiated peace. Validates the whole offer
 * first (see {@link validateSettlementOffer}); an illegal offer is a no-op
 * (returns `state` unchanged) -- there is no partial application. On success:
 * peace is made first (clearing both sides' war goals against each other and
 * freeing any dragged-in vassals per #1054), then every term is applied via
 * its own canonical transition, in order.
 */
export function executeSettlement(
  state: GameState,
  proposerCivId: string,
  recipientCivId: string,
  terms: readonly SettlementTerm[],
  turn: number,
): CommandOutcome<GameState> {
  if (!validateSettlementOffer(state, proposerCivId, recipientCivId, terms).ok) return { state, events: [] };
  const events: PendingEvent[] = [];
  // #991 / #1014: the settlement is logged BEFORE the peace transition so the war
  // concludes 'settled', not 'white-peace'. `withSettlementSigned` owns that order:
  // it runs this transition itself, after logging.
  let next = withSettlementSigned(
    state,
    proposerCivId,
    recipientCivId,
    terms.length,
    turn,
    withEvent => {
      const peace = makeMajorPeace(withEvent, proposerCivId, recipientCivId);
      events.push(...peace.events);
      return peace.state;
    },
  );
  for (const term of terms) {
    const applied = applySettlementTerm(next, term, turn);
    next = applied.state;
    events.push(...applied.events);
  }
  events.push({ type: 'diplomacy:settlement-signed', data: { civA: proposerCivId, civB: recipientCivId, termCount: terms.length } });
  return { state: next, events };
}

function buildPendingSettlementOfferId(fromCivId: string, toCivId: string, turn: number): string {
  return `settlement:${fromCivId}:${toCivId}:${turn}`;
}

/** Human recipient: queue it for their review, like {@link import('./diplomacy-system').enqueuePeaceRequest}. */
export function enqueueSettlementOffer(
  state: GameState,
  fromCivId: string,
  toCivId: string,
  terms: readonly SettlementTerm[],
): CommandOutcome<GameState> {
  if (
    fromCivId === toCivId || !Number.isFinite(state.turn)
    || !getCivilizationLiveness(state, fromCivId).living
    || !getCivilizationLiveness(state, toCivId).living
  ) {
    return { state, events: [] };
  }
  if (getPendingWarResolutionRequestForPair(state, fromCivId, toCivId)) {
    return { state, events: [] };
  }
  const { pendingDiplomacyRequests } = removeWarResolutionRequestsForPair(state, fromCivId, toCivId);
  const next: GameState = {
    ...state,
    pendingDiplomacyRequests: [
      ...(pendingDiplomacyRequests ?? []),
      {
        id: buildPendingSettlementOfferId(fromCivId, toCivId, state.turn),
        type: 'settlement',
        terms: [...terms],
        fromCivId,
        toCivId,
        turnIssued: state.turn,
      },
    ],
  };
  return { state: next, events: [{ type: 'diplomacy:settlement-proposed', data: { fromCivId, toCivId, termCount: terms.length } }] };
}

/**
 * The single entry point for proposing a negotiated peace, mirroring
 * `proposeTreatyAgreement`'s 'peace' branch: a human recipient gets it queued
 * for review; an AI recipient consents or declines synchronously via
 * {@link evaluateSettlementConsent}, using only its own relationship and
 * (optional) perceived relative strength -- never omniscient knowledge of the
 * terms' true cost to the proposer.
 */
export function proposeSettlement(
  state: GameState,
  fromCivId: string,
  toCivId: string,
  terms: readonly SettlementTerm[],
  aiConsentContext?: { relationship: number; targetVisibleStrength?: number; proposerVisibleStrength?: number },
): CommandOutcome<GameState> {
  const target = state.civilizations[toCivId];
  if (!target) return { state, events: [] };
  if (!validateSettlementOffer(state, fromCivId, toCivId, terms).ok) return { state, events: [] };
  if (target.isHuman) return enqueueSettlementOffer(state, fromCivId, toCivId, terms);

  const consent = evaluateSettlementConsent({
    recipientCivId: toCivId,
    terms,
    relationship: aiConsentContext?.relationship ?? 0,
    targetVisibleStrength: aiConsentContext?.targetVisibleStrength,
    proposerVisibleStrength: aiConsentContext?.proposerVisibleStrength,
  });
  if (!consent.accepted) {
    return {
      state,
      events: [{ type: 'diplomacy:settlement-declined', data: { proposerCivId: fromCivId, targetCivId: toCivId, reason: consent.reason } }],
    };
  }
  const settled = executeSettlement(state, fromCivId, toCivId, terms, state.turn);
  if (settled.state === state) return { state, events: settled.events };
  return {
    state: cancelInvalidNetworkPlans(removeWarResolutionRequestsForPair(settled.state, fromCivId, toCivId)).state,
    events: settled.events,
  };
}

/** Accept a live offer. Only the separate decline command can turn a refusal into a diplomatic rejection. */
export function acceptSettlementOffer(
  state: GameState,
  actingCivId: string,
  requestId: string,
): DiplomaticRequestResult {
  const request = (state.pendingDiplomacyRequests ?? []).find(candidate => candidate.id === requestId);
  if (!request || request.type !== 'settlement' || request.toCivId !== actingCivId) {
    return { ok: false, state, reason: 'request-not-found', events: [] };
  }
  if (!isDiplomaticRequestLive(state, request)) {
    return { ok: false, state, reason: 'request-no-longer-valid', events: [] };
  }

  const settled = executeSettlement(state, request.fromCivId, request.toCivId, request.terms ?? [], state.turn);
  if (settled.state === state) return { ok: false, state, reason: 'request-no-longer-valid', events: [] };
  return {
    ok: true,
    state: cancelInvalidNetworkPlans(
      removeWarResolutionRequestsForPair(settled.state, request.fromCivId, request.toCivId),
    ).state,
    events: settled.events,
  };
}
