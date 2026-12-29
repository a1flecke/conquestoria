/**
 * Diplomacy / trade panel openers (#1242), split out of the monolithic
 * `panel-actions-controller.ts`. Covers the Diplomacy and Marketplace panels.
 *
 * Depends only on the shared ports.
 */
import { setCommerceResourcePolicy } from '@/systems/resource-market-offers';
import { setFuelConservationPolicy } from '@/domain/resources';
import { controlTradeRoute, createPanelMountProbe, type PanelActionsCommonDeps } from './panel-actions-shared';
import { createBorderConfrontationActionsController } from './border-confrontation-actions-controller';

export interface DiplomacyTradePanelActionsController {
  openDiplomacyPanel(focusMinorCivId?: string): void;
  openMarketplacePanel(): void;
}

export function createDiplomacyTradePanelActionsController(
  deps: PanelActionsCommonDeps,
): DiplomacyTradePanelActionsController {
  const views = deps.panelViews.diplomacyTrade;
  interface ActiveMarketplaceSession {
    readonly viewerId: string;
    readonly playthroughId: string | undefined;
    panel: HTMLElement | null;
    isMounted: () => boolean;
    unsubscribe: () => void;
  }

  let marketplaceSession: ActiveMarketplaceSession | null = null;
  // #1766: a dedicated controller, so the border-confrontation feature does not expand the shared diplomacy
  // controller. It only needs ports this controller already has.
  const borderConfrontation = createBorderConfrontationActionsController({
    session: deps.session,
    bus: deps.bus,
    showNotification: deps.showNotification,
    openDiplomacyPanel: () => openDiplomacyPanel(),
  });

  function closeMarketplacePanel(): void {
    const active = marketplaceSession;
    marketplaceSession = null;
    active?.unsubscribe();
    active?.panel?.remove();
    deps.getElementById('marketplace-panel')?.remove();
  }

  function isMarketplaceSessionCurrent(sessionRecord: ActiveMarketplaceSession): boolean {
    if (marketplaceSession !== sessionRecord) return false;
    const live = deps.session.getState();
    return live.currentPlayer === sessionRecord.viewerId
      && live.playthroughId === sessionRecord.playthroughId;
  }

  function renderMarketplacePanel(
    sessionRecord: ActiveMarketplaceSession,
  ): { readonly panel: HTMLElement | null; readonly isMounted: () => boolean } {
    const previous = sessionRecord.panel ?? deps.getElementById('marketplace-panel');
    const scrollTop = previous?.scrollTop ?? 0;
    previous?.remove();
    const guardCurrent = (): boolean => {
      if (isMarketplaceSessionCurrent(sessionRecord)) return true;
      if (marketplaceSession === sessionRecord) closeMarketplacePanel();
      return false;
    };
    const panel = views.marketplace(deps.uiLayer, deps.session.getState(), {
      onClose: () => {
        if (marketplaceSession !== sessionRecord) return;
        closeMarketplacePanel();
      },
      onSelectUnit: (unitId) => {
        if (!guardCurrent()) return;
        closeMarketplacePanel();
        deps.selectionController.selectUnit(unitId);
        const unit = deps.session.getState().units[unitId];
        if (unit) deps.renderLoop.camera.centerOn(unit.position);
      },
      onRouteControl: (routeId, action) => {
        if (!guardCurrent()) return;
        controlTradeRoute(deps, routeId, action);
      },
      onSetResourcePolicy: policy => {
        if (!guardCurrent()) return;
        deps.session.commit(setCommerceResourcePolicy(deps.session.getState(), policy));
      },
      onSetFuelConservation: policy => {
        if (!guardCurrent()) return;
        const state = deps.session.getState();
        deps.session.commit(setFuelConservationPolicy(state, state.currentPlayer, policy));
      },
    }) ?? null;
    if (panel) panel.scrollTop = scrollTop;
    return { panel, isMounted: createPanelMountProbe(deps.uiLayer, panel) };
  }

  function openDiplomacyPanel(focusMinorCivId?: string): void {
    deps.hud.closeDrawer();
    deps.getElementById('diplomacy-panel')?.remove();
    views.diplomacy(deps.uiLayer, deps.session.getState(), {
      focusMinorCivId,
      onAction: deps.diplomacyActions.handleDiplomaticAction,
      onAcceptPeaceRequest: deps.diplomacyActions.handleAcceptPeaceRequest,
      onRejectPeaceRequest: deps.diplomacyActions.handleRejectPeaceRequest,
      onAcceptTreatyProposal: deps.diplomacyActions.handleAcceptTreatyProposal,
      onDeclineTreatyProposal: deps.diplomacyActions.handleDeclineTreatyProposal,
      onBreakTreaty: deps.diplomacyActions.handleBreakTreaty,
      onGiftGold: deps.diplomacyActions.handleGiftGold,
      onSponsorFestival: deps.diplomacyActions.handleSponsorFestival,
      onMinorCivReparations: deps.diplomacyActions.handleMinorCivReparations,
      onMinorCivWarPeace: deps.diplomacyActions.handleMinorCivWarPeace,
      onSendAid: deps.diplomacyActions.handleSendAid,
      onDeclareWarGoal: deps.diplomacyActions.handleDeclareWarGoal,
      onProposeSettlement: deps.diplomacyActions.handleProposeSettlement,
      onAcceptSettlementOffer: deps.diplomacyActions.handleAcceptSettlementOffer,
      onRejectSettlementOffer: deps.diplomacyActions.handleRejectSettlementOffer,
      onDemandWithdrawal: borderConfrontation.handleDemandWithdrawal,
      onAcceptWithdrawalDemand: borderConfrontation.handleAcceptWithdrawalDemand,
      onRefuseWithdrawalDemand: borderConfrontation.handleRefuseWithdrawalDemand,
      onClose: () => {},
    });
  }

  function openMarketplacePanel(): void {
    deps.hud.closeDrawer();
    closeMarketplacePanel();
    const opened = deps.session.getState();
    const sessionRecord: ActiveMarketplaceSession = {
      viewerId: opened.currentPlayer,
      playthroughId: opened.playthroughId,
      panel: null,
      isMounted: () => false,
      unsubscribe: () => {},
    };
    marketplaceSession = sessionRecord;
    const initial = renderMarketplacePanel(sessionRecord);
    if (marketplaceSession !== sessionRecord) {
      initial.panel?.remove();
      return;
    }
    sessionRecord.panel = initial.panel;
    sessionRecord.isMounted = initial.isMounted;
    sessionRecord.unsubscribe = deps.session.subscribe(next => {
      if (marketplaceSession !== sessionRecord) return;
      if (
        !sessionRecord.isMounted()
        || next.currentPlayer !== sessionRecord.viewerId
        || next.playthroughId !== sessionRecord.playthroughId
      ) {
        closeMarketplacePanel();
        return;
      }
      const rendered = renderMarketplacePanel(sessionRecord);
      if (marketplaceSession !== sessionRecord) {
        rendered.panel?.remove();
        return;
      }
      sessionRecord.panel = rendered.panel;
      sessionRecord.isMounted = rendered.isMounted;
    });
  }

  return { openDiplomacyPanel, openMarketplacePanel };
}
