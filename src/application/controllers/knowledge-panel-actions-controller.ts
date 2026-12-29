/**
 * Knowledge / reference panel openers (#1242), split out of the monolithic
 * `panel-actions-controller.ts`. Covers the pacing-debug overlay, Bestiary,
 * Hall of Fame, Wonder atlas, Notification log, Council, and Tech panels —
 * the "read and learn about the world" surfaces plus the Council/Tech action
 * callbacks.
 *
 * No behaviour change: same panels, same publication (`session.commit`), same
 * copy. Cross-use-case openers (City, Wonder, Diplomacy) go through
 * `PanelActionsCrossCalls` so this module never imports a peer controller.
 */
import { getTechById } from '@/domain/research';
import type { CouncilCardAction } from '@/core/types/council';
import { getBestiaryEntriesForPlayer } from '@/systems/beast-presentation';
import { getHallOfFameForViewer } from '@/systems/great-general-hall-of-fame';
import { buildGrandContestMedalCase } from '@/systems/grand-contest-presentation';
import { getNotificationsForPlayer } from '@/core/notification-log';
import { markNotificationRead, resolvePirateNotificationReview } from '@/application/notifications/pirate-notification-listeners';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { getLegendaryWonderEligibility } from '@/systems/legendary-wonder-system';
import { enqueueResearch, moveQueuedResearch, removeQueuedResearch } from '@/systems/planning-system';
import { chooseEventChainOption } from '@/systems/event-chain-choices';
import { parseEventChainCardId } from '@/systems/event-chain-presentation';
import { findReadyScoutUnitId } from '@/systems/scout-readiness';
import type { PanelActionsCommonDeps, PanelActionsCrossCalls } from './panel-actions-shared';
import { withMajorCiv } from '@/domain/civs';

export interface KnowledgePanelActionsController {
  openPacingDebugPanel(): void;
  openBestiary(): void;
  openHallOfFame(): void;
  openWonderAtlas(initialWonderId?: string): void;
  openNotificationLog(): void;
  openCouncilPanel(): void;
  openTechPanel(): void;
}

export function createKnowledgePanelActionsController(
  deps: PanelActionsCommonDeps,
  cross: PanelActionsCrossCalls,
): KnowledgePanelActionsController {
  const views = deps.panelViews.knowledge;
  let activeNotificationLogCleanup: (() => void) | null = null;
  let councilGeneration = 0;
  let techGeneration = 0;
  /**
   * The pacing-debug opener self-removes any prior instance from `uiLayer`,
   * so the router's own DOM-derived `isOpen`/`close` need no extra bookkeeping
   * here (#787 phase 5).
   */
  function openPacingDebugPanel(): void {
    const state = deps.session.getStateIfPresent();
    if (state) views.pacingDebug(deps.uiLayer, state);
  }

  function openBestiary(): void {
    views.bestiary(deps.uiLayer, getBestiaryEntriesForPlayer(deps.session.getState(), deps.session.getState().currentPlayer), {
      onClose: () => {},
      slayerNameFor: (civId) => deps.session.getState().civilizations[civId]?.name ?? civId,
      art: deps.art,
    });
  }

  function openHallOfFame(): void {
    const state = deps.session.getState();
    views.hallOfFame(
      deps.uiLayer,
      getHallOfFameForViewer(state, state.currentPlayer),
      { onClose: () => {} },
      buildGrandContestMedalCase(state, state.currentPlayer),
    );
  }

  function openWonderAtlas(initialWonderId?: string): void {
    deps.hud.closeDrawer();
    deps.audio.stopNaturalWonderAmbient('codex-page-hidden');
    views.wonderAtlas(deps.uiLayer, deps.session.getState(), {
      initialWonderId,
      onViewOnMap: coord => {
        deps.renderLoop.camera.centerOn(coord);
      },
      onOpenCity: cityId => {
        const city = deps.session.getState().cities[cityId];
        if (city) cross.openCityPanelForCity(city);
      },
      onNaturalWonderPageShown: wonderId => {
        void deps.audio.startNaturalWonderCodexAmbient(wonderId);
      },
      onNaturalWonderPageHidden: () => {
        deps.audio.stopNaturalWonderAmbient('codex-page-hidden');
      },
      onNaturalWonderReplay: wonderId => {
        void deps.audio.playNaturalWonderReplay(wonderId);
      },
      onClose: () => {},
    });
  }

  /**
   * The "close if already open" behavior moved to `router.toggle('notification-log')`
   * (#787 phase 5) -- `isOpen`/`close` are DOM-derived, so this only needs to
   * build and append the panel now.
   */
  function openNotificationLog(): void {
    activeNotificationLogCleanup?.();
    const state = deps.session.getStateIfPresent();
    const openingViewerId = state?.currentPlayer;
    const openingPlaythroughId = state?.playthroughId;
    const entries = state
      ? getNotificationsForPlayer(state.notificationLog ?? {}, state.currentPlayer)
      : [];

    type OutsideDismissState =
      | { readonly kind: 'arming'; readonly timer: ReturnType<typeof setTimeout> }
      | { readonly kind: 'armed'; readonly handler: (event: Event) => void }
      | { readonly kind: 'closed' };

    let closed = false;
    let outsideDismiss: OutsideDismissState = { kind: 'closed' };
    const disarmOutsideDismiss = (): void => {
      if (outsideDismiss.kind === 'arming') {
        clearTimeout(outsideDismiss.timer);
      } else if (outsideDismiss.kind === 'armed') {
        document.removeEventListener('click', outsideDismiss.handler);
      }
      outsideDismiss = { kind: 'closed' };
    };
    const closePanel = (): void => {
      if (closed) return;
      closed = true;
      disarmOutsideDismiss();
      if (activeNotificationLogCleanup === closePanel) {
        activeNotificationLogCleanup = null;
      }
      panel.remove();
    };
    const guardNotificationSession = (): boolean => {
      if (closed || activeNotificationLogCleanup !== closePanel) return false;
      const live = deps.session.getStateIfPresent();
      if (!live || live.currentPlayer !== openingViewerId || live.playthroughId !== openingPlaythroughId) {
        closePanel();
        return false;
      }
      return true;
    };

    const panel = views.notificationLog(entries, {
      currentTurn: state?.turn,
      onClose: closePanel,
      onFocusTarget: target => {
        if (!guardNotificationSession()) return;
        closePanel();
        deps.focusNotificationTarget(target);
      },
      onOpenCity: (cityId) => {
        if (!guardNotificationSession()) return;
        closePanel();
        const city = deps.session.getStateIfPresent()?.cities[cityId];
        if (city) cross.openCityPanelForCity(city);
      },
      onOpenWonderCity: action => {
        if (!guardNotificationSession()) return;
        const current = deps.session.getStateIfPresent();
        const city = current?.cities[action.cityId];
        const definition = getLegendaryWonderDefinition(action.wonderId);
        if (!current || !city || !definition || city.owner !== current.currentPlayer
          || !getLegendaryWonderEligibility(current, current.currentPlayer, city.id, definition).buildable) {
          deps.showNotification('That wonder is no longer available in this city.', 'warning');
          return;
        }
        closePanel();
        cross.openWonderPanelForCityId(city.id);
      },
      onMarkRead: notificationId => {
        if (!guardNotificationSession()) return;
        const live = deps.session.getStateIfPresent();
        if (!live) return;
        deps.session.commit(markNotificationRead(live, live.currentPlayer, notificationId));
      },
      onReviewPirate: review => {
        if (!guardNotificationSession()) return;
        const live = deps.session.getStateIfPresent();
        if (!live) return;
        const resolved = resolvePirateNotificationReview(live, live.currentPlayer, review);
        closePanel();
        if (resolved?.kind === 'active') cross.openPirateWaters({ factionId: resolved.factionId });
        if (resolved?.kind === 'history') cross.openPirateWaters({ historyId: resolved.historyId });
      },
    });

    activeNotificationLogCleanup = closePanel;
    deps.uiLayer.appendChild(panel);
    const wasConnected = panel.isConnected;
    const isStillMounted = (): boolean => (wasConnected ? panel.isConnected : deps.uiLayer.contains(panel));

    const timer = setTimeout(() => {
      if (outsideDismiss.kind !== 'arming' || outsideDismiss.timer !== timer) return;
      if (!isStillMounted()) {
        if (activeNotificationLogCleanup === closePanel) {
          activeNotificationLogCleanup = null;
        }
        closed = true;
        outsideDismiss = { kind: 'closed' };
        return;
      }
      const handler = (event: Event) => {
        if (!isStillMounted() || !panel.contains(event.target as Node)) {
          closePanel();
        }
      };
      outsideDismiss = { kind: 'armed', handler };
      document.addEventListener('click', handler);
    }, 100);
    outsideDismiss = { kind: 'arming', timer };
  }

  function openCouncilPanel(): void {
    deps.hud.closeDrawer();
    const opening = deps.session.getState();
    const viewerId = opening.currentPlayer;
    const playthroughId = opening.playthroughId;
    const generation = ++councilGeneration;
    const closeIfCurrent = (): void => {
      if (councilGeneration !== generation) return;
      councilGeneration++;
      deps.getElementById('council-panel')?.remove();
    };
    const guardCouncilSession = (): boolean => {
      if (councilGeneration !== generation) return false;
      const live = deps.session.getState();
      if (live.currentPlayer !== viewerId || live.playthroughId !== playthroughId) {
        closeIfCurrent();
        return false;
      }
      return true;
    };
    views.council(deps.uiLayer, opening, {
      onClose: closeIfCurrent,
      onTalkLevelChange: (level) => {
        if (!guardCouncilSession()) return;
        deps.session.commit({ ...deps.session.getState(), settings: { ...deps.session.getState().settings, councilTalkLevel: level } });
        void deps.saves.saveSettings(deps.session.getState().settings);
      },
      onCardAction: (cardId, action) => {
        if (!guardCouncilSession()) return;
        const parsed = parseEventChainCardId(cardId);
        if (parsed) {
          const state = deps.session.getState();
          const result = chooseEventChainOption(state, parsed.chainId, parsed.optionId, state.currentPlayer, deps.bus);
          if (!result.ok) {
            deps.showNotification(result.message, 'warning');
            return;
          }
          deps.session.commit(result.state);
          deps.showNotification('Decision recorded.', 'success');
          openCouncilPanel(); // re-render: the chosen card's whole option set must disappear (#787 "panel rerender after interaction")
          return;
        }
        if (!action) return; // no typed action either (see council-panel.ts's callback doc comment)
        dispatchCouncilCardAction(action, closeIfCurrent);
      },
    });
  }

  /** Dispatches a non-event-chain `CouncilCard.action` (see `council-system.ts`'s
   * `CouncilCardAction` doc comment) -- the survey-frontier/food-warning/quest/wonder
   * card action wiring. Each branch removes the council panel before opening the next
   * one so the two full-height overlays never stack. */
  function dispatchCouncilCardAction(action: CouncilCardAction, closeCouncil: () => void): void {
    switch (action.kind) {
      case 'scout': {
        const state = deps.session.getState();
        // The same predicate the Council used to offer this card (scout-readiness.ts).
        const candidateId = findReadyScoutUnitId(state, state.currentPlayer);
        if (!candidateId) {
          deps.showNotification('No units are ready to scout right now.', 'info');
          return;
        }
        closeCouncil();
        deps.selectionController.startAutoExplore(candidateId);
        return;
      }
      case 'open-city': {
        const city = deps.session.getState().cities[action.cityId];
        if (!city || city.owner !== deps.session.getState().currentPlayer) {
          deps.showNotification('That city is no longer available.', 'warning');
          return;
        }
        closeCouncil();
        cross.openCityPanelForCity(city);
        return;
      }
      case 'open-quest': {
        closeCouncil();
        cross.openDiplomacyPanel(action.minorCivId);
        return;
      }
      case 'open-wonder': {
        if (!deps.session.getState().cities[action.cityId]) {
          deps.showNotification('That city is no longer available.', 'warning');
          return;
        }
        closeCouncil();
        cross.openWonderPanelForCityId(action.cityId);
        return;
      }
      case 'open-tech': {
        closeCouncil();
        openTechPanel();
        return;
      }
      case 'open-diplomacy': {
        closeCouncil();
        cross.openDiplomacyPanel();
        return;
      }
      case 'open-governance': {
        closeCouncil();
        deps.router.open('governance');
        return;
      }
      case 'open-victory-progress': {
        closeCouncil();
        deps.router.open('victory-progress');
        return;
      }
      default: {
        // Compile-time exhaustiveness: a new CouncilCardAction kind cannot ship without a branch here.
        const unhandled: never = action;
        return unhandled;
      }
    }
  }

  function openTechPanel(): void {
    deps.hud.closeDrawer();
    const opening = deps.session.getState();
    const viewerId = opening.currentPlayer;
    const playthroughId = opening.playthroughId;
    const generation = ++techGeneration;
    const guardTechSession = (): boolean => {
      if (techGeneration !== generation) return false;
      const live = deps.session.getState();
      if (live.currentPlayer !== viewerId || live.playthroughId !== playthroughId) {
        techGeneration++;
        return false;
      }
      return true;
    };
    views.tech(deps.uiLayer, opening, {
      onQueueResearch: (techId) => {
        if (!guardTechSession()) return;
        const civ = deps.currentCiv();
        let nextTechState;
        try {
          nextTechState = enqueueResearch(civ.techState, techId);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Queue limit reached';
          deps.showNotification(message, 'warning');
          return;
        }
        deps.session.commit(withMajorCiv(deps.session.getState(), deps.session.getState().currentPlayer, current => ({ ...current, techState: nextTechState })));
        deps.showNotification(`Queued research: ${getTechById(techId)?.name ?? techId}`, 'info');
        // Return fresh state so the open panel reopens from the committed object,
        // not the pre-click reference it captured (#915).
        return deps.session.getState();
      },
      onMoveQueuedResearch: (fromIndex, toIndex) => {
        if (!guardTechSession()) return;
        const civ = deps.currentCiv();
        const nextTechState = moveQueuedResearch(civ.techState, fromIndex, toIndex);
        if (nextTechState !== civ.techState) {
          deps.session.commit(withMajorCiv(deps.session.getState(), deps.session.getState().currentPlayer, current => ({ ...current, techState: nextTechState })));
        }
        return deps.session.getState();
      },
      onRemoveQueuedResearch: (index) => {
        if (!guardTechSession()) return;
        const civ = deps.currentCiv();
        const nextTechState = removeQueuedResearch(civ.techState, index);
        if (nextTechState !== civ.techState) {
          deps.session.commit(withMajorCiv(deps.session.getState(), deps.session.getState().currentPlayer, current => ({ ...current, techState: nextTechState })));
        }
        return deps.session.getState();
      },
      onClose: () => {
        if (techGeneration === generation) techGeneration++;
      },
    });
  }

  return {
    openPacingDebugPanel,
    openBestiary,
    openHallOfFame,
    openWonderAtlas,
    openNotificationLog,
    openCouncilPanel,
    openTechPanel,
  };
}
