/**
 * GameState-level vassalage commands: propose/commit, independence, release,
 * overlord defence and the per-turn vassalage tick. Depends on the war module
 * (never the reverse) and on the pure rules in `diplomacy-vassal-rules.ts`.
 */
import type { GameState } from '@/core/types';
import type { DiplomacyState } from '@/core/types/diplomacy';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import { evaluateVassalageConsent } from '@/systems/treaty-consent';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { getCivilizationLiveness, getRelationship, requireMajorCiv, resolveCivDefinition } from '@/domain/civs';
import { withDiplomacy } from '@/systems/diplomacy-state';
import { applyTreachery } from '@/systems/diplomacy-treachery';
import {
  enqueueTreatyProposal,
  getPendingIndependenceRequestForPair,
  hasPendingTreatyProposalBetween,
  isIndependenceRequestForPair,
  pruneExpiredDiplomaticRequests,
} from '@/systems/diplomacy-requests';
import {
  acceptVassalage,
  canPetitionIndependence,
  endVassalage,
  endVassalageUnilateral,
  getVassalageEligibility,
  getVassalageMilitaryCount,
  hasActiveVassalage,
  petitionIndependence,
  processProtectionTimers,
} from '@/systems/diplomacy-vassal-rules';
import { accessLossNotices } from '@/systems/territorial-access';
import { addWarPair, applyVassalageWarConsequences, resolveOpponentKind } from '@/systems/diplomacy-war';

export function proposeVassalage(state: GameState, vassalId: string, overlordId: string): CommandOutcome<GameState> {
  if (!getVassalageEligibility(state, vassalId, overlordId).ok) return { state, events: [] };
  const current = pruneExpiredDiplomaticRequests(state);
  if (hasPendingTreatyProposalBetween(current, vassalId, overlordId, 'vassalage')) return { state: current, events: [] };
  const overlord = requireMajorCiv(current.civilizations, overlordId, 'proposeVassalage');
  if (overlord.isHuman) return enqueueTreatyProposal(current, vassalId, overlordId, 'vassalage', -1);
  const consent = evaluateVassalageConsent({
    relationship: getRelationship(overlord.diplomacy, vassalId),
    diplomacyFocus: resolveCivDefinition(current, overlord.civType)?.personality.diplomacyFocus ?? 0.5,
    militaryCount: getVassalageMilitaryCount(current, overlordId),
    vassalCount: overlord.diplomacy.vassalage.vassals.length,
    // Strategic-load signal — major-civ wars only. A city-state war shouldn't
    // make an AI overlord refuse a vassal for "strategic-caution" (#1041).
    warCount: majorCivWarOpponentIds(overlord.diplomacy.atWarWith).length,
  });
  if (consent.accepted) return commitVassalageAgreement(current, vassalId, overlordId);
  // #1090: reason was previously always dropped -- routeTreatyDeclined always rendered the
  // same generic sentence regardless of why the overlord actually refused.
  return {
    state: current,
    events: [{ type: 'diplomacy:treaty-declined', data: { proposerCivId: vassalId, targetCivId: overlordId, treaty: 'vassalage', reason: consent.reason } }],
  };
}

/** Only called after a recipient decision; applies all low-level outputs together. */
export function commitVassalageAgreement(state: GameState, vassalId: string, overlordId: string): CommandOutcome<GameState> {
  if (!getVassalageEligibility(state, vassalId, overlordId).ok) return { state, events: [] };
  const vassal = requireMajorCiv(state.civilizations, vassalId, 'commitVassalageAgreement');
  const overlord = requireMajorCiv(state.civilizations, overlordId, 'commitVassalageAgreement');
  const result = acceptVassalage(vassal.diplomacy, overlord.diplomacy, vassalId, overlordId, state.turn, state.defensiveLeagues);
  const next = {
    ...state,
    civilizations: {
      ...state.civilizations,
      [vassalId]: { ...vassal, diplomacy: result.vassalState },
      [overlordId]: { ...overlord, diplomacy: result.overlordState },
    },
    defensiveLeagues: result.leagueUpdates ?? state.defensiveLeagues,
    pendingDiplomacyRequests: (state.pendingDiplomacyRequests ?? []).filter(request =>
      !(request.type === 'treaty' && request.treatyType === 'vassalage'
        && (request.fromCivId === vassalId || request.toCivId === vassalId))),
  };
  const withObligations = applyVassalageWarConsequences(state, next);
  return {
    state: withObligations.state,
    events: [
      ...withObligations.events,
      { type: 'diplomacy:treaty-accepted', data: { civA: vassalId, civB: overlordId, treaty: 'vassalage' } },
    ],
  };
}

export function getIndependencePetitionEligibility(
  state: GameState,
  vassalId: string,
  overlordId: string,
): Result<object, 'not-available' | 'independence-petition-pending'> {
  if (!Number.isInteger(state.turn) || state.turn < 0
    || state.civilizations[vassalId]?.diplomacy.vassalage.overlord !== overlordId
    || !canPetitionIndependence(state, vassalId)) return { ok: false, reason: 'not-available' };
  if (getPendingIndependenceRequestForPair(state, vassalId, overlordId)) {
    return { ok: false, reason: 'independence-petition-pending' };
  }
  return { ok: true };
}

export function proposeIndependence(state: GameState, vassalId: string, overlordId: string): CommandOutcome<GameState> {
  if (!getIndependencePetitionEligibility(state, vassalId, overlordId).ok) return { state, events: [] };
  const overlord = requireMajorCiv(state.civilizations, overlordId, 'proposeIndependence');
  if (!overlord.isHuman) {
    const accepted = (resolveCivDefinition(state, overlord.civType)?.personality.diplomacyFocus ?? 0.5) > 0.5;
    return resolveIndependence(state, vassalId, overlordId, accepted);
  }
  const otherRequests = (state.pendingDiplomacyRequests ?? []).filter(
    request => !isIndependenceRequestForPair(request, vassalId, overlordId),
  );
  return {
    state: {
      ...state,
      pendingDiplomacyRequests: [...otherRequests, {
        id: `independence:${vassalId}:${overlordId}:${state.turn}`, type: 'independence',
        fromCivId: vassalId, toCivId: overlordId, turnIssued: state.turn,
      }],
    },
    events: [{ type: 'diplomacy:independence-requested', data: { vassalId, overlordId } }],
  };
}

function applyVassalageEnd(state: GameState, vassalId: string, overlordId: string,
  vassalDip: DiplomacyState, overlordDip?: DiplomacyState): GameState {
  let next = withDiplomacy(state, vassalId, vassalDip);
  if (overlordDip && next.civilizations[overlordId]) next = withDiplomacy(next, overlordId, overlordDip);
  return { ...next, pendingDiplomacyRequests: (next.pendingDiplomacyRequests ?? []).filter(request =>
    !((request.type === 'independence' || request.treatyType === 'vassalage')
      && ((request.fromCivId === vassalId && request.toCivId === overlordId)
        || (request.fromCivId === overlordId && request.toCivId === vassalId)))) };
}

export function resolveIndependence(state: GameState, vassalId: string, overlordId: string, accepted: boolean): CommandOutcome<GameState> {
  if (!hasActiveVassalage(state, vassalId, overlordId) || !canPetitionIndependence(state, vassalId)) return { state, events: [] };
  const result = petitionIndependence(requireMajorCiv(state.civilizations, vassalId, 'resolveIndependence').diplomacy,
    requireMajorCiv(state.civilizations, overlordId, 'resolveIndependence').diplomacy, vassalId, overlordId, accepted);
  if (!accepted) {
    // Independence war ends incompatible bilateral treaties as well as the vassalage link.
    result.vassalState = { ...result.vassalState, treaties: result.vassalState.treaties.filter(t => t.civA !== overlordId && t.civB !== overlordId) };
    result.overlordState = { ...result.overlordState, treaties: result.overlordState.treaties.filter(t => t.civA !== vassalId && t.civB !== vassalId) };
  }
  const ended = applyVassalageEnd(state, vassalId, overlordId, result.vassalState, result.overlordState);
  const events: PendingEvent[] = [];
  // The pure petition rule already wrote bilateral hostility. Route that pair
  // through the canonical owner as well to earn its historical declaration.
  let next = ended;
  if (!accepted) {
    const warPair = addWarPair(ended, vassalId, overlordId, false);
    const obligations = applyVassalageWarConsequences(state, warPair.state);
    events.push(...warPair.events, ...obligations.events);
    next = obligations.state;
  }
  events.push({ type: 'diplomacy:independence-petition', data: { vassalId, overlordId, accepted } });
  events.push({ type: 'diplomacy:vassalage-ended', data: { vassalId, overlordId, reason: accepted ? 'independence' : 'war' } });
  events.push(...accessLossNotices(state, next)); // #871 (a refused petition is war, which keeps passage open)
  return { state: next, events };
}

export function releaseVassal(state: GameState, overlordId: string, vassalId: string): CommandOutcome<GameState> {
  if (!hasActiveVassalage(state, vassalId, overlordId)) return { state, events: [] };
  const result = endVassalage(requireMajorCiv(state.civilizations, vassalId, 'releaseVassal').diplomacy, requireMajorCiv(state.civilizations, overlordId, 'releaseVassal').diplomacy, vassalId, overlordId);
  const next = applyVassalageEnd(state, vassalId, overlordId, result.vassalState, applyTreachery(result.overlordState, 'vassalage'));
  return {
    state: next,
    events: [
      { type: 'diplomacy:vassalage-ended', data: { vassalId, overlordId, reason: 'released' } },
      ...accessLossNotices(state, next), // #871: vassal/overlord passage ends with the link
    ],
  };
}

export function defendVassal(state: GameState, overlordId: string, vassalId: string): CommandOutcome<GameState> {
  if (!hasActiveVassalage(state, vassalId, overlordId)) return { state, events: [] };
  let next = state;
  const events: PendingEvent[] = [];
  const vassalCiv = requireMajorCiv(state.civilizations, vassalId, 'defendVassal');
  for (const timer of vassalCiv.diplomacy.vassalage.protectionTimers) {
    const enemyId = timer.attackerCivId;
    const vassalAtWarWithEnemy = vassalCiv.diplomacy.atWarWith.includes(enemyId)
      || Boolean(state.civilizations[enemyId]?.diplomacy.atWarWith.includes(vassalId))
      || Boolean(state.minorCivs[enemyId]?.diplomacy.atWarWith.includes(vassalId));
    if (
      enemyId === overlordId
      || !vassalAtWarWithEnemy
      || !getCivilizationLiveness(next, enemyId).living
    ) continue;
    const updated = addWarPair(next, overlordId, enemyId, false);
    events.push(...updated.events);
    if (updated.state !== next) {
      events.push({ type: 'diplomacy:war-declared', data: { attackerId: overlordId, defenderId: enemyId, opponentKind: resolveOpponentKind(enemyId) } });
    }
    next = updated.state;
  }
  const obligations = applyVassalageWarConsequences(state, next);
  events.push(...obligations.events);
  return { state: obligations.state, events };
}

export function processVassalageTurn(state: GameState): CommandOutcome<GameState> {
  let next = state;
  const events: PendingEvent[] = [];
  for (const vassalId of Object.keys(state.civilizations).sort()) {
    let civ = requireMajorCiv(next.civilizations, vassalId, 'processVassalageTurn');
    const overlordId = civ.diplomacy.vassalage.overlord;
    if (!overlordId) continue;
    const overlord = next.civilizations[overlordId];
    if (!getCivilizationLiveness(next, vassalId).living) {
      next = applyVassalageEnd(next, vassalId, overlordId, endVassalageUnilateral(civ.diplomacy, vassalId, overlordId), overlord ? endVassalage(civ.diplomacy, overlord.diplomacy, vassalId, overlordId).overlordState : undefined);
      continue;
    }
    if (!overlord || !getCivilizationLiveness(next, overlordId).living) {
      next = applyVassalageEnd(next, vassalId, overlordId, endVassalageUnilateral(civ.diplomacy, vassalId, overlordId), overlord ? endVassalage(civ.diplomacy, overlord.diplomacy, vassalId, overlordId).overlordState : undefined);
      events.push({ type: 'diplomacy:vassalage-ended', data: { vassalId, overlordId, reason: 'overlord_eliminated' } });
      continue;
    }
    if (!overlord.isHuman) {
      const defended = defendVassal(next, overlordId, vassalId);
      next = defended.state;
      events.push(...defended.events);
    }
    civ = requireMajorCiv(next.civilizations, vassalId, 'processVassalageTurn');
    const liveOverlord = requireMajorCiv(next.civilizations, overlordId, 'processVassalageTurn');
    const timers = civ.diplomacy.vassalage.protectionTimers.filter(timer => {
      const attackerId = timer.attackerCivId;
      const vassalAtWar = civ.diplomacy.atWarWith.includes(attackerId)
        || Boolean(next.civilizations[attackerId]?.diplomacy.atWarWith.includes(vassalId))
        || Boolean(next.minorCivs[attackerId]?.diplomacy.atWarWith.includes(vassalId));
      const overlordAtWar = liveOverlord.diplomacy.atWarWith.includes(attackerId)
        || Boolean(next.civilizations[attackerId]?.diplomacy.atWarWith.includes(overlordId))
        || Boolean(next.minorCivs[attackerId]?.diplomacy.atWarWith.includes(overlordId));
      return getCivilizationLiveness(next, attackerId).living && vassalAtWar && !overlordAtWar;
    });
    const ticked = processProtectionTimers({ ...civ.diplomacy, vassalage: { ...civ.diplomacy.vassalage, protectionTimers: timers } });
    next = withDiplomacy(next, vassalId, ticked);
    for (const timer of timers) {
      if (!Number.isFinite(timer.turnsRemaining) || timer.turnsRemaining <= 1) {
        events.push({ type: 'diplomacy:protection-failed', data: { overlordId, vassalId, attackerId: timer.attackerCivId } });
      }
    }
    if (ticked.vassalage.protectionScore <= 20) {
      const result = endVassalage(ticked, requireMajorCiv(next.civilizations, overlordId, 'processVassalageTurn').diplomacy, vassalId, overlordId);
      next = applyVassalageEnd(next, vassalId, overlordId, result.vassalState, result.overlordState);
      events.push({ type: 'diplomacy:vassalage-ended', data: { vassalId, overlordId, reason: 'auto_breakaway' } });
    } else if (!civ.isHuman) {
      const proposed = proposeIndependence(next, vassalId, overlordId);
      next = proposed.state;
      events.push(...proposed.events);
    }
  }
  events.push(...accessLossNotices(state, next)); // #871: overlord eliminated / auto-breakaway end passage
  return { state: next, events };
}
