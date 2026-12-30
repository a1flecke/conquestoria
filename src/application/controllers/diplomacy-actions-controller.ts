import { announced, publish, published } from '@/kernel/event-bus';
/**
 * Owns the diplomacy, minor-civ, and crisis-interaction handlers that mutate
 * state on behalf of the player's diplomacy panel and city/city-overview
 * panels (#787 phase 10b-a): `handleDiplomaticAction`,
 * `handleAcceptPeaceRequest`, `handleRejectPeaceRequest`,
 * `handleAcceptTreatyProposal`, `handleDeclineTreatyProposal`,
 * `handleBreakTreaty`, `handleGiftGold`, `handleSponsorFestival`,
 * `handleMinorCivReparations`, `handleSendAid`, `handleMinorCivWarPeace`,
 * `handleAppeaseFaction`, `handleConcedeToMovement`, `handleEstablishRoute`.
 *
 * Most of these end by calling `openDiplomacyPanel()` to refresh the open
 * panel with post-mutation state -- that function belongs to
 * `PanelActionsController` (phase 10b-b/c/d), so it arrives here as an
 * injected dep rather than a direct import, avoiding a forward reference
 * regardless of which sub-phase lands first. `handleAppeaseFaction` and
 * `handleConcedeToMovement` are the exception: they return `GameState` and
 * let their caller (the city panel or city-overview panel) decide whether
 * and how to re-render -- preserve that return-value contract verbatim,
 * `createCityPanel`'s `onAppeaseFaction`/`onConcedeToMovement` callbacks
 * depend on it.
 *
 * Everything this file calls that is a pure `@/systems/*` or `@/adapters/ui/*` helper
 * is imported directly, matching the precedent set by every prior controller
 * in this arc. Only concrete platform services, sibling controllers, and the
 * main.ts-local `openDiplomacyPanel` function are threaded through as deps.
 */
import type { EventBus } from '@/kernel/event-bus';
import type { GameSession, SaveRepository } from '@/application/ports';
import type { PanelViews } from '@/application/panel-views-port';
import type { SelectionController } from '@/application/controllers/selection-controller';
import type { GameState } from '@/core/types';
import type { DiplomaticAction, SettlementTerm, TreatyType, WarGoalKind } from '@/core/types/diplomacy';
import { isAtWar, requireMajorCiv } from '@/domain/civs';
import { CONSENT_TREATY_TYPES, getPendingIndependenceRequestForPair, isDiplomaticRequestLive } from '@/systems/diplomacy-requests';
import {
  acceptDiplomaticRequest,
  applyDiplomaticAction,
  DIPLOMATIC_ACTION_DENIAL_MESSAGES,
  DIPLOMATIC_REQUEST_DENIAL_MESSAGES,
  rejectDiplomaticRequest,
} from '@/systems/diplomacy-system';
import { breakTreaty } from '@/systems/diplomacy-treaties';
import { accessLossNotices } from '@/domain/units';
import { getVassalageEligibility } from '@/systems/diplomacy-vassal-rules';
import { declareWarGoal, canDeclareWarGoal } from '@/systems/war-goal-system';
import { proposeSettlement, acceptSettlementOffer } from '@/systems/settlement-system';
import { TREATY_LABELS } from '@/application/notification-routes/diplomacy-routes';
import { appeaseFaction, concedeToMovement } from '@/systems/faction-commands';
import { establishQuestAwareRoute } from '@/systems/quest-aware-trade-system';
import { getTradeRouteAssignmentReadiness, TRADE_ROUTE_DENIAL_MESSAGES } from '@/systems/trade-route-contract';
import { emitMinorCivQuestTransitions } from '@/systems/quest-chain-system';
import {
  performMinorCivFestival,
  performMinorCivGift,
  performMinorCivReparations,
  setMinorCivWarState,
} from '@/systems/minor-civ-actions';
import { applyOpportunisticWarPenaltyIfCrisisStruck, applySendAid, canSendAid } from '@/systems/crisis-interaction-system';
import { getMarketProcurementPolicy, setMarketProcurementPolicy } from '@/systems/resource-market-offers';
import { emitMinorCivLeagueNotices } from '@/systems/minor-civ-league-presentation';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import { applyReabsorbBreakawayAction } from '@/systems/breakaway-system';
import { saveTradeRouteChange } from './trade-route-save';

export interface DiplomacyActionsController {
  handleDiplomaticAction(targetCivId: string, action: DiplomaticAction): void;
  handleAcceptPeaceRequest(requestId: string): void;
  handleRejectPeaceRequest(requestId: string): void;
  handleAcceptTreatyProposal(requestId: string): void;
  handleDeclineTreatyProposal(requestId: string): void;
  handleBreakTreaty(civId: string, treatyType: TreatyType): void;
  handleGiftGold(mcId: string): void;
  handleSponsorFestival(mcId: string): void;
  handleMinorCivReparations(mcId: string): void;
  handleSendAid(crisisId: string): void;
  handleMinorCivWarPeace(mcId: string, currentlyAtWar: boolean): void;
  handleAppeaseFaction(cityId: string): GameState;
  handleConcedeToMovement(cityId: string): GameState;
  handleEstablishRoute(caravanId: string): void;
  handleDeclareWarGoal(targetCivId: string, kind: WarGoalKind, targetCityId?: string): void;
  handleProposeSettlement(targetCivId: string, terms: SettlementTerm[]): void;
  handleAcceptSettlementOffer(requestId: string): void;
  handleRejectSettlementOffer(requestId: string): void;
}

export interface DiplomacyActionsControllerDeps {
  readonly session: GameSession;
  readonly saves: Pick<SaveRepository, 'autoSave'>;
  readonly bus: EventBus;
  readonly selectionController: Pick<SelectionController, 'selectUnit'>;
  readonly uiLayer: HTMLDivElement;
  /** #2056 B4: the trade-route chooser a caravan's Establish Route opens. */
  readonly panelViews: Pick<PanelViews, 'diplomacyTrade'>;
  readonly showNotification: (message: string, type?: 'info' | 'success' | 'warning') => void;
  /** `PanelActionsController`'s function (phase 10b-b/c/d) -- injected to avoid a forward reference. */
  readonly openDiplomacyPanel: () => void;
}

// Bilateral treaty actions that route through the #901 propose -> consent ->
// commit lifecycle; an AI recipient can refuse any of these outright. Shares
// `CONSENT_TREATY_TYPES` with the diplomacy panel (same string values).
const CONSENT_TREATY_ACTIONS = new Set<string>(CONSENT_TREATY_TYPES);

export function createDiplomacyActionsController(deps: DiplomacyActionsControllerDeps): DiplomacyActionsController {
  function handleDiplomaticAction(targetCivId: string, action: DiplomaticAction): void {
    const cp = deps.session.getState().currentPlayer;
    const before = deps.session.getState();
    const targetWasHuman = before.civilizations[targetCivId]?.isHuman === true;
    // #1221: the executor re-checks the same eligibility the panel was built from. A refusal is typed and carries
    // copy; the panel is rebuilt so a stale button disappears instead of staying clickable.
    const attempt = announced(
      deps.bus,
      action === 'reabsorb_breakaway'
        ? applyReabsorbBreakawayAction(before, cp, targetCivId)
        : applyDiplomaticAction(before, cp, targetCivId, action),
    );
    if (!attempt.ok) {
      const awaitingAnswer = attempt.reason === 'treaty-proposal-pending' || attempt.reason === 'independence-petition-pending';
      const severity = awaitingAnswer ? 'info' : 'warning';
      deps.showNotification(DIPLOMATIC_ACTION_DENIAL_MESSAGES[attempt.reason], severity);
      deps.openDiplomacyPanel();
      return;
    }
    const after = deps.session.batch(() => {
      deps.session.commit(reconcileMinorCivLeagues(attempt.state));
      if (action === 'declare_war' && deps.session.getState() !== before) {
        deps.session.commit(published(deps.bus, applyOpportunisticWarPenaltyIfCrisisStruck(deps.session.getState(), cp, targetCivId)));
      }
      const settled = deps.session.getState();
      emitMinorCivLeagueNotices(before, settled, deps.bus);
      return settled;
    });
    deps.openDiplomacyPanel();

    // #901: bilateral treaties/peace now route through propose -> consent ->
    // commit. `applyDiplomaticAction` returns the same state object when nothing
    // happened. The acting player's immediate feedback must match what the panel
    // now shows: a proposal queued for a human, an AI's same-turn accept/decline,
    // or a refusal from the shared eligibility check above. The *other*
    // party's notification is delivered recipient-scoped from the routing events
    // (treaty-proposed / treaty-accepted), never from here.
    const resolved = after !== before;
    const targetName = after.civilizations[targetCivId]?.name ?? 'They';

    if (action === 'offer_vassalage' || action === 'petition_independence') {
      const pending = action === 'petition_independence'
        ? getPendingIndependenceRequestForPair(after, cp, targetCivId)
        : (after.pendingDiplomacyRequests ?? []).some(r =>
          r.fromCivId === cp && r.toCivId === targetCivId && r.treatyType === 'vassalage');
      if (pending) deps.showNotification(`Awaiting ${targetName}'s decision.`, 'info');
      else if (!resolved && (targetWasHuman
        || (action === 'offer_vassalage' && !getVassalageEligibility(before, cp, targetCivId).ok))) {
        deps.showNotification('This proposal is no longer available.', 'warning');
      }
      // AI decisions use recipient-scoped events, including refusal.
    } else if (action === 'release_vassal' || action === 'defend_vassal') {
      if (!resolved) deps.showNotification('This action is no longer available.', 'warning');
    } else if (action === 'request_peace') {
      const stillAtWar = isAtWar(after.civilizations[cp]?.diplomacy ?? requireMajorCiv(before.civilizations, cp, 'handleDiplomaticAction').diplomacy, targetCivId);
      if (!resolved) {
        deps.showNotification(`${targetName} is unwilling to make peace.`, 'warning');
      } else if (!stillAtWar) {
        deps.showNotification(`Peace made with ${targetName}.`, 'success');
      } else {
        deps.showNotification(`Peace requested from ${targetName}.`, 'info');
      }
    } else if (action === 'demand_tribute') {
      // The acting player's own feedback: a pending demand for a human target, or the AI's same-turn answer. The other
      // party's notice is delivered recipient-scoped from the tribute-* routing events, never from here.
      const queued = (after.pendingDiplomacyRequests ?? []).some(r => r.type === 'tribute' && r.fromCivId === cp && r.toCivId === targetCivId);
      if (queued) deps.showNotification(`Tribute demand sent to ${targetName}. Awaiting their answer.`, 'info');
      else if (!resolved) deps.showNotification('That demand is no longer available.', 'warning');
    } else if (CONSENT_TREATY_ACTIONS.has(action)) {
      const label = TREATY_LABELS[action as TreatyType];
      if (resolved && targetWasHuman) {
        deps.showNotification(`${label} proposed to ${targetName}.`, 'info');
      } else if (resolved) {
        // AI target accepted this turn -- the diplomacy:treaty-accepted routing
        // event already tells the acting player "<Target> accepted the <label>."
      } else {
        deps.showNotification(`${targetName} declined the ${label}.`, 'warning');
      }
    } else {
      deps.showNotification(`Diplomatic action: ${action.replace(/_/g, ' ')}`, 'info');
    }
  }

  function handleAcceptPeaceRequest(requestId: string): void {
    const before = deps.session.getState();
    const accepted = announced(deps.bus, acceptDiplomaticRequest(before, before.currentPlayer, requestId));
    if (!accepted.ok) {
      // #1221: a stale accept used to fall through to a silent rejection and still announce "Peace accepted."
      deps.showNotification(DIPLOMATIC_REQUEST_DENIAL_MESSAGES[accepted.reason], 'warning');
      deps.openDiplomacyPanel();
      return;
    }
    const acceptedState = reconcileMinorCivLeagues(accepted.state);
    deps.session.commit(acceptedState);
    emitMinorCivLeagueNotices(before, acceptedState, deps.bus);
    deps.openDiplomacyPanel();
    deps.showNotification('Peace accepted.', 'success');
  }

  function handleRejectPeaceRequest(requestId: string): void {
    deps.session.commit(rejectDiplomaticRequest(deps.session.getState(), deps.session.getState().currentPlayer, requestId).state);
    deps.openDiplomacyPanel();
    deps.showNotification('Peace request rejected.', 'info');
  }

  function respondToProposal(requestId: string, accept: boolean): void {
    const before = deps.session.getState();
    const request = before.pendingDiplomacyRequests?.find(r => r.id === requestId && r.toCivId === before.currentPlayer);
    const accepted = accept ? announced(deps.bus, acceptDiplomaticRequest(before, before.currentPlayer, requestId)) : null;
    if (accepted && !accepted.ok) {
      deps.showNotification(DIPLOMATIC_REQUEST_DENIAL_MESSAGES[accepted.reason], 'warning');
      deps.openDiplomacyPanel();
      return;
    }
    const after = reconcileMinorCivLeagues(
      accepted ? accepted.state : published(deps.bus, rejectDiplomaticRequest(before, before.currentPlayer, requestId, true)),
    );
    deps.session.commit(after);
    emitMinorCivLeagueNotices(before, after, deps.bus);
    deps.openDiplomacyPanel();
    const panel = deps.uiLayer.querySelector<HTMLElement>('#diplomacy-panel');
    if (panel) { panel.tabIndex = -1; panel.focus(); }
    if (request?.type === 'tribute') {
      // #1334: a tribute answer has its own truth, not the treaty check below (which would misreport it).
      const terms = request.tribute;
      const live = isDiplomaticRequestLive(before, request);
      const contract = after.civilizations[request.toCivId]?.diplomacy.treaties.some(t => t.type === 'tribute' && t.civB === request.fromCivId);
      if (!live || (accept && !contract) || (!accept && after === before)) deps.showNotification('This demand is no longer available.', 'warning');
      else if (accept && terms) deps.showNotification(`You agreed to pay ${terms.goldPerRound} gold per round for ${terms.rounds} rounds.`, 'success');
      else deps.showNotification('Demand refused. Relations worsened; no war was declared.', 'info');
      return;
    }
    const live = request && isDiplomaticRequestLive(before, request);
    const vassalage = request?.treatyType === 'vassalage';
    const petition = request?.type === 'independence';
    const valid = live && (accept
      ? petition ? after.civilizations[request.fromCivId]?.diplomacy.vassalage.overlord !== request.toCivId && after !== before
        : after.civilizations[request.toCivId]?.diplomacy.treaties.some(t => t.type === request.treatyType
          && (t.civA === request.fromCivId || t.civB === request.fromCivId))
      : petition ? after.civilizations[request.fromCivId]?.diplomacy.vassalage.overlord !== request.toCivId && after !== before : after !== before);
    if (!valid) deps.showNotification('This proposal is no longer available.', 'warning');
    else if (!vassalage && !petition) deps.showNotification(accept ? 'Treaty signed.' : 'Proposal declined.', accept ? 'success' : 'info');
    else if (!accept && !petition) deps.showNotification('Proposal declined.', 'info');
    // Successful vassalage/petition outcomes already notify each party once via the bus.
  }

  function handleAcceptTreatyProposal(requestId: string): void { respondToProposal(requestId, true); }
  function handleDeclineTreatyProposal(requestId: string): void { respondToProposal(requestId, false); }

  function handleBreakTreaty(civId: string, treatyType: TreatyType): void {
    if (treatyType === 'vassalage' || treatyType === 'tribute') return;
    const actorId = deps.session.getState().currentPlayer;
    const actor = deps.session.getState().civilizations[actorId];
    const target = deps.session.getState().civilizations[civId];
    if (!actor || !target) return;
    const beforeBreak = deps.session.getState();
    deps.session.commit({
      ...beforeBreak,
      civilizations: {
        ...beforeBreak.civilizations,
        [actorId]: { ...actor, diplomacy: breakTreaty(actor.diplomacy, civId, treatyType, beforeBreak.turn) },
        [civId]: { ...target, diplomacy: breakTreaty(target.diplomacy, actorId, treatyType, beforeBreak.turn) },
      },
    });
    // #871: breaking Open Borders / an alliance ends passage; tell whoever has units inside.
    publish(deps.bus, accessLossNotices(beforeBreak, deps.session.getState()));
    deps.openDiplomacyPanel();
    deps.showNotification(`${TREATY_LABELS[treatyType]} broken with ${target.name}.`, 'warning');
  }

  function handleGiftGold(mcId: string): void {
    const result = performMinorCivGift(deps.session.getState(), deps.session.getState().currentPlayer, mcId);
    if (!result.ok) {
      deps.showNotification(result.reason ?? 'Gift unavailable.', 'warning');
      return;
    }
    deps.session.commit(result.state);
    emitMinorCivQuestTransitions(deps.bus, result.transitions);
    deps.showNotification('Gift delivered.', 'info');
    deps.openDiplomacyPanel();
  }

  function handleSponsorFestival(mcId: string): void {
    const result = performMinorCivFestival(deps.session.getState(), deps.session.getState().currentPlayer, mcId);
    if (!result.ok) {
      deps.showNotification(result.reason ?? 'Festival unavailable.', 'warning');
      return;
    }
    deps.session.commit(result.state);
    emitMinorCivQuestTransitions(deps.bus, result.transitions);
    deps.showNotification('Festival sponsored.', 'success');
    deps.openDiplomacyPanel();
  }

  function handleMinorCivReparations(mcId: string): void {
    const before = deps.session.getState();
    const result = performMinorCivReparations(before, before.currentPlayer, mcId);
    if (!result.ok) {
      deps.showNotification(result.reason ?? 'Reparations unavailable.', 'warning');
      return;
    }
    deps.session.commit(result.state);
    emitMinorCivLeagueNotices(before, result.state, deps.bus);
    deps.showNotification('Reparations paid.', 'success');
    deps.openDiplomacyPanel();
  }

  function handleSendAid(crisisId: string): void {
    const check = canSendAid(deps.session.getState(), deps.session.getState().currentPlayer, crisisId);
    if (!check.ok) {
      deps.showNotification('Send Aid unavailable.', 'warning');
      return;
    }
    deps.session.commit(published(deps.bus, applySendAid(deps.session.getState(), deps.session.getState().currentPlayer, crisisId)));
    deps.showNotification('Aid sent.', 'success');
    deps.openDiplomacyPanel();
  }

  function handleMinorCivWarPeace(mcId: string, currentlyAtWar: boolean): void {
    const before = deps.session.getState();
    const result = announced(deps.bus, setMinorCivWarState(before, before.currentPlayer, mcId, !currentlyAtWar));
    if (!result.ok) return;
    deps.session.commit(result.state);
    emitMinorCivLeagueNotices(before, result.state, deps.bus);
    emitMinorCivQuestTransitions(deps.bus, result.transitions);
    deps.showNotification(currentlyAtWar ? 'Peace with city-state' : 'War declared on city-state!', currentlyAtWar ? 'success' : 'warning');
    deps.openDiplomacyPanel();
  }

  function handleAppeaseFaction(cityId: string): GameState {
    const targetCity = deps.session.getState().cities[cityId];
    if (!targetCity) return deps.session.getState();
    const result = appeaseFaction(deps.session.getState(), cityId, deps.session.getState().currentPlayer);
    if (!result.ok) {
      deps.showNotification(result.message, 'warning');
      return deps.session.getState();
    }
    deps.session.commit(result.state);
    deps.showNotification(result.message, 'success');
    return deps.session.getState();
  }

  function handleConcedeToMovement(cityId: string): GameState {
    const targetCity = deps.session.getState().cities[cityId];
    if (!targetCity) return deps.session.getState();
    const result = concedeToMovement(deps.session.getState(), cityId, deps.session.getState().currentPlayer);
    if (!result.ok) {
      deps.showNotification(result.message, 'warning');
      return deps.session.getState();
    }
    deps.session.commit(result.state);
    deps.bus.emit('faction:unrest-resolved', { cityId, owner: deps.session.getState().currentPlayer });
    deps.bus.emit('faction:concession-made', { cityId, owner: deps.session.getState().currentPlayer, concessionType: 'charter' });
    deps.showNotification(result.message, 'success');
    return deps.session.getState();
  }

  // Trade Routes Overhaul (#553 MR4/4) — extracted so the City panel's Trade Routes
  // section and selected-unit-info's Establish Route button trigger the exact same code
  // path (per ui-panels.md's Extracted UI Flows rule), not two copies that could drift.
  function handleEstablishRoute(caravanId: string): void {
    const state = deps.session.getState();
    const readiness = getTradeRouteAssignmentReadiness(state, caravanId, state.currentPlayer);
    if (!readiness.ok) {
      deps.showNotification(TRADE_ROUTE_DENIAL_MESSAGES[readiness.reason], 'warning');
      return;
    }
    const openingViewerId = state.currentPlayer;
    const openingPlaythroughId = state.playthroughId;
    type RouteDecisionState = 'pending' | 'settled';
    let decisionState: RouteDecisionState = 'pending';
    deps.panelViews.diplomacyTrade.establishRoute(deps.uiLayer, state, caravanId, (toCityId, originCityId, mode, draft) => {
      if (decisionState !== 'pending') return;
      decisionState = 'settled';
      // #1500 MR03: the executor returns a typed refusal instead of throwing, so a stale chooser
      // callback (war declared, slot taken, off-turn) shows the entitled reason and mutates nothing.
      const before = deps.session.getState();
      if (before.currentPlayer !== openingViewerId || before.playthroughId !== openingPlaythroughId) return;
      const routeResult = establishQuestAwareRoute(
        before,
        caravanId,
        toCityId,
        {
          automated: false,
          originCityId,
          mode,
          procurement: draft
            ? { ...draft.procurement, detourRounds: draft.detourRounds }
            : undefined,
        },
      );
      if (!routeResult.ok) {
        deps.showNotification(TRADE_ROUTE_DENIAL_MESSAGES[routeResult.reason], 'warning');
        return;
      }
      let next = routeResult.state;
      if (draft && (draft.roundBudget !== undefined || draft.treasuryFloor !== undefined)) {
        const { roundBudget: currentBudget, ...policy } = getMarketProcurementPolicy(next, before.currentPlayer);
        const roundBudget = draft.roundBudget === null ? undefined : draft.roundBudget ?? currentBudget;
        next = setMarketProcurementPolicy(next, before.currentPlayer, {
          ...policy,
          ...(roundBudget !== undefined ? { roundBudget } : {}),
          treasuryFloor: draft.treasuryFloor ?? policy.treasuryFloor,
        });
      }
      deps.session.commit(next);
      emitMinorCivQuestTransitions(deps.bus, routeResult.questTransitions);
      deps.bus.emit('trade:route-created', { route: routeResult.route });
      deps.selectionController.selectUnit(caravanId);
      saveTradeRouteChange(deps, deps.session.getState(), 'Trade route established.', 'success');
    });
  }

  // #988: state a purpose for an ongoing war. A no-op (canDeclareWarGoal fails)
  // gets a plain "no longer available" notice -- same convention as every
  // other proposal above -- rather than a silent failure.
  function handleDeclareWarGoal(targetCivId: string, kind: WarGoalKind, targetCityId?: string): void {
    const before = deps.session.getState();
    const cp = before.currentPlayer;
    if (!canDeclareWarGoal(before, cp, targetCivId, kind, targetCityId).ok) {
      deps.showNotification('That war goal is no longer available.', 'warning');
      return;
    }
    deps.session.commit(declareWarGoal(before, cp, targetCivId, kind, targetCityId, before.turn));
    deps.openDiplomacyPanel();
  }

  // #988: the real negotiated-peace path -- typed terms bundled with the war's
  // end, executed atomically or not at all. Mirrors handleDiplomaticAction's
  // request_peace branch for player feedback.
  function handleProposeSettlement(targetCivId: string, terms: SettlementTerm[]): void {
    const before = deps.session.getState();
    const cp = before.currentPlayer;
    const targetWasHuman = before.civilizations[targetCivId]?.isHuman === true;
    const targetName = before.civilizations[targetCivId]?.name ?? 'They';
    const relationship = before.civilizations[cp]?.diplomacy.relationships[targetCivId] ?? 0;
    const after = published(deps.bus, proposeSettlement(before, cp, targetCivId, terms, { relationship }));
    deps.session.commit(after);
    emitMinorCivLeagueNotices(before, after, deps.bus);
    deps.openDiplomacyPanel();
    const resolved = after !== before;
    const stillAtWar = isAtWar(after.civilizations[cp]?.diplomacy ?? requireMajorCiv(before.civilizations, cp, 'handleProposeSettlement').diplomacy, targetCivId);
    if (!resolved) {
      deps.showNotification(`${targetName} rejected the terms, or the offer was no longer legal.`, 'warning');
    } else if (!stillAtWar) {
      deps.showNotification(`Settlement signed with ${targetName}.`, 'success');
    } else if (targetWasHuman) {
      deps.showNotification(`Settlement offer sent to ${targetName}.`, 'info');
    }
  }

  function handleAcceptSettlementOffer(requestId: string): void {
    const before = deps.session.getState();
    const result = acceptSettlementOffer(before, before.currentPlayer, requestId);
    if (!result.ok) return;
    deps.session.commit(result.state);
    publish(deps.bus, result.events);
    emitMinorCivLeagueNotices(before, result.state, deps.bus);
    deps.openDiplomacyPanel();
    deps.showNotification('Settlement accepted.', 'success');
  }

  function handleRejectSettlementOffer(requestId: string): void {
    deps.session.commit(published(deps.bus, rejectDiplomaticRequest(deps.session.getState(), deps.session.getState().currentPlayer, requestId, true)));
    deps.openDiplomacyPanel();
    deps.showNotification('Settlement offer rejected.', 'info');
  }

  return {
    handleDiplomaticAction,
    handleAcceptPeaceRequest,
    handleRejectPeaceRequest,
    handleAcceptTreatyProposal,
    handleDeclineTreatyProposal,
    handleBreakTreaty,
    handleGiftGold,
    handleSponsorFestival,
    handleMinorCivReparations,
    handleSendAid,
    handleMinorCivWarPeace,
    handleAppeaseFaction,
    handleConcedeToMovement,
    handleEstablishRoute,
    handleDeclareWarGoal,
    handleProposeSettlement,
    handleAcceptSettlementOffer,
    handleRejectSettlementOffer,
  };
}
