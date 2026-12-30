import type { EventBus } from '@/kernel/event-bus';
import type { GameSession, SaveRepository } from '@/application/ports';
import type { PanelViews } from '@/application/panel-views-port';
import type { SelectionController } from '@/application/controllers/selection-controller';
import type { GameState } from '@/core/types';
import type { DiplomaticAction, SettlementTerm, TreatyType, WarGoalKind } from '@/core/types/diplomacy';
import { isAtWar, requireMajorCiv } from '@/domain/civs';
import { CONSENT_TREATY_TYPES, getPendingIndependenceRequestForPair, isDiplomaticRequestLive } from '@/systems/diplomacy-requests';
import { getVassalageEligibility } from '@/systems/diplomacy-vassal-rules';
import { TREATY_LABELS } from '@/application/notification-routes/diplomacy-routes';
import { establishQuestAwareRoute } from '@/systems/quest-aware-trade-system';
import { getTradeRouteAssignmentReadiness, TRADE_ROUTE_DENIAL_MESSAGES } from '@/systems/trade-route-contract';
import { emitMinorCivQuestTransitions } from '@/systems/quest-chain-system';
import { getMarketProcurementPolicy, setMarketProcurementPolicy } from '@/systems/resource-market-offers';
import {
  dispatchPlayerCrisisChoiceCommand,
  dispatchPlayerDiplomacyCommand,
} from './command-diplomacy-crisis-dispatch';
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
    const before = deps.session.getState();
    const cp = before.currentPlayer;
    const targetWasHuman = before.civilizations[targetCivId]?.isHuman === true;
    const attempt = dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'diplomatic-action', targetCivId, action },
    });
    if (!attempt.ok) {
      const awaitingAnswer = attempt.reason === 'treaty-proposal-pending' || attempt.reason === 'independence-petition-pending';
      const severity = awaitingAnswer ? 'info' : 'warning';
      deps.showNotification(attempt.message, severity);
      deps.openDiplomacyPanel();
      return;
    }
    const after = deps.session.getState();
    deps.openDiplomacyPanel();

    const resolved = attempt.resolved;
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
    const accepted = dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'accept-request', requestId },
    });
    if (!accepted.ok) {
      deps.showNotification(accepted.message, 'warning');
      deps.openDiplomacyPanel();
      return;
    }
    deps.openDiplomacyPanel();
    deps.showNotification('Peace accepted.', 'success');
  }

  function handleRejectPeaceRequest(requestId: string): void {
    const rejected = dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'reject-request', requestId, explicit: false },
    });
    deps.openDiplomacyPanel();
    if (!rejected.ok) {
      deps.showNotification(rejected.message, 'warning');
      return;
    }
    deps.showNotification('Peace request rejected.', 'info');
  }

  function respondToProposal(requestId: string, accept: boolean): void {
    const before = deps.session.getState();
    const request = before.pendingDiplomacyRequests?.find(r => r.id === requestId && r.toCivId === before.currentPlayer);
    const result = dispatchPlayerDiplomacyCommand(deps, {
      action: accept
        ? { kind: 'accept-request', requestId }
        : { kind: 'reject-request', requestId, explicit: true },
    });
    if (!result.ok) {
      deps.showNotification(result.message, 'warning');
      deps.openDiplomacyPanel();
      const panel = deps.uiLayer.querySelector<HTMLElement>('#diplomacy-panel');
      if (panel) { panel.tabIndex = -1; panel.focus(); }
      return;
    }
    const after = deps.session.getState();
    deps.openDiplomacyPanel();
    const panel = deps.uiLayer.querySelector<HTMLElement>('#diplomacy-panel');
    if (panel) { panel.tabIndex = -1; panel.focus(); }
    if (request?.type === 'tribute') {
      const terms = request.tribute;
      const live = isDiplomaticRequestLive(before, request);
      const contract = after.civilizations[request.toCivId]?.diplomacy.treaties.some(t => t.type === 'tribute' && t.civB === request.fromCivId);
      if (!live || (accept && !contract) || (!accept && !result.resolved)) deps.showNotification('This demand is no longer available.', 'warning');
      else if (accept && terms) deps.showNotification(`You agreed to pay ${terms.goldPerRound} gold per round for ${terms.rounds} rounds.`, 'success');
      else deps.showNotification('Demand refused. Relations worsened; no war was declared.', 'info');
      return;
    }
    const live = request && isDiplomaticRequestLive(before, request);
    const vassalage = request?.treatyType === 'vassalage';
    const petition = request?.type === 'independence';
    const valid = live && (accept
      ? petition ? after.civilizations[request.fromCivId]?.diplomacy.vassalage.overlord !== request.toCivId && result.resolved
        : after.civilizations[request.toCivId]?.diplomacy.treaties.some(t => t.type === request.treatyType
          && (t.civA === request.fromCivId || t.civB === request.fromCivId))
      : petition ? after.civilizations[request.fromCivId]?.diplomacy.vassalage.overlord !== request.toCivId && result.resolved : result.resolved);
    if (!valid) deps.showNotification('This proposal is no longer available.', 'warning');
    else if (!vassalage && !petition) deps.showNotification(accept ? 'Treaty signed.' : 'Proposal declined.', accept ? 'success' : 'info');
    else if (!accept && !petition) deps.showNotification('Proposal declined.', 'info');
    // Successful vassalage/petition outcomes already notify each party once via the bus.
  }

  function handleAcceptTreatyProposal(requestId: string): void { respondToProposal(requestId, true); }
  function handleDeclineTreatyProposal(requestId: string): void { respondToProposal(requestId, false); }

  function handleBreakTreaty(civId: string, treatyType: TreatyType): void {
    const targetName = deps.session.getState().civilizations[civId]?.name;
    const result = dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'break-treaty', targetCivId: civId, treatyType },
    });
    if (!result.ok) return;
    deps.openDiplomacyPanel();
    deps.showNotification(`${TREATY_LABELS[treatyType]} broken with ${targetName ?? 'them'}.`, 'warning');
  }

  function handleGiftGold(mcId: string): void {
    const result = dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'minor-civ-gift', minorCivId: mcId },
    });
    if (!result.ok) {
      deps.showNotification(result.message, 'warning');
      return;
    }
    deps.showNotification('Gift delivered.', 'info');
    deps.openDiplomacyPanel();
  }

  function handleSponsorFestival(mcId: string): void {
    const result = dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'minor-civ-festival', minorCivId: mcId },
    });
    if (!result.ok) {
      deps.showNotification(result.message, 'warning');
      return;
    }
    deps.showNotification('Festival sponsored.', 'success');
    deps.openDiplomacyPanel();
  }

  function handleMinorCivReparations(mcId: string): void {
    const result = dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'minor-civ-reparations', minorCivId: mcId },
    });
    if (!result.ok) {
      deps.showNotification(result.message, 'warning');
      return;
    }
    deps.showNotification('Reparations paid.', 'success');
    deps.openDiplomacyPanel();
  }

  function handleSendAid(crisisId: string): void {
    const result = dispatchPlayerCrisisChoiceCommand(deps, {
      choice: { kind: 'send-aid', crisisId },
    });
    if (!result.ok) {
      deps.showNotification('Send Aid unavailable.', 'warning');
      return;
    }
    deps.showNotification('Aid sent.', 'success');
    deps.openDiplomacyPanel();
  }

  function handleMinorCivWarPeace(mcId: string, currentlyAtWar: boolean): void {
    const result = dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'minor-civ-war-peace', minorCivId: mcId, atWar: !currentlyAtWar },
    });
    if (!result.ok) return;
    deps.showNotification(currentlyAtWar ? 'Peace with city-state' : 'War declared on city-state!', currentlyAtWar ? 'success' : 'warning');
    deps.openDiplomacyPanel();
  }

  function handleAppeaseFaction(cityId: string): GameState {
    const targetCity = deps.session.getState().cities[cityId];
    if (!targetCity) return deps.session.getState();
    const result = dispatchPlayerCrisisChoiceCommand(deps, {
      choice: { kind: 'appease-faction', cityId },
    });
    if (!result.ok) {
      deps.showNotification(result.message, 'warning');
      return deps.session.getState();
    }
    deps.showNotification(result.message, 'success');
    return deps.session.getState();
  }

  function handleConcedeToMovement(cityId: string): GameState {
    const targetCity = deps.session.getState().cities[cityId];
    if (!targetCity) return deps.session.getState();
    const result = dispatchPlayerCrisisChoiceCommand(deps, {
      choice: { kind: 'concede-movement', cityId },
    });
    if (!result.ok) {
      deps.showNotification(result.message, 'warning');
      return deps.session.getState();
    }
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

  function handleDeclareWarGoal(targetCivId: string, kind: WarGoalKind, targetCityId?: string): void {
    const result = dispatchPlayerDiplomacyCommand(deps, {
      action: {
        kind: 'declare-war-goal',
        targetCivId,
        goalKind: kind,
        ...(targetCityId !== undefined ? { targetCityId } : {}),
      },
    });
    if (!result.ok) {
      deps.showNotification('That war goal is no longer available.', 'warning');
      return;
    }
    deps.openDiplomacyPanel();
  }

  function handleProposeSettlement(targetCivId: string, terms: SettlementTerm[]): void {
    const before = deps.session.getState();
    const cp = before.currentPlayer;
    const targetWasHuman = before.civilizations[targetCivId]?.isHuman === true;
    const targetName = before.civilizations[targetCivId]?.name ?? 'They';
    const relationship = before.civilizations[cp]?.diplomacy.relationships[targetCivId] ?? 0;
    const proposed = dispatchPlayerDiplomacyCommand(deps, {
      action: {
        kind: 'propose-settlement',
        targetCivId,
        terms,
        aiConsentContext: { relationship },
      },
    });
    deps.openDiplomacyPanel();
    if (!proposed.ok) {
      deps.showNotification(`${targetName} rejected the terms, or the offer was no longer legal.`, 'warning');
      return;
    }
    const after = deps.session.getState();
    const stillAtWar = isAtWar(after.civilizations[cp]?.diplomacy ?? requireMajorCiv(before.civilizations, cp, 'handleProposeSettlement').diplomacy, targetCivId);
    if (!proposed.resolved) {
      deps.showNotification(`${targetName} rejected the terms, or the offer was no longer legal.`, 'warning');
    } else if (!stillAtWar) {
      deps.showNotification(`Settlement signed with ${targetName}.`, 'success');
    } else if (targetWasHuman) {
      deps.showNotification(`Settlement offer sent to ${targetName}.`, 'info');
    }
  }

  function handleAcceptSettlementOffer(requestId: string): void {
    const result = dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'accept-settlement', requestId },
    });
    if (!result.ok) return;
    deps.openDiplomacyPanel();
    deps.showNotification('Settlement accepted.', 'success');
  }

  function handleRejectSettlementOffer(requestId: string): void {
    const result = dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'reject-request', requestId, explicit: true },
    });
    deps.openDiplomacyPanel();
    if (!result.ok) {
      deps.showNotification(result.message, 'warning');
      return;
    }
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
