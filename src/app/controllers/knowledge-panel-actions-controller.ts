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
import { getTechById } from '@/systems/tech-system';
import type { CouncilCardAction } from '@/core/types/council';
import { createPacingDebugPanel } from '@/ui/pacing-debug-panel';
import { getBestiaryEntriesForPlayer } from '@/systems/beast-presentation';
import { createBestiaryPanel } from '@/ui/bestiary-panel';
import { getHallOfFameForViewer } from '@/systems/great-general-hall-of-fame';
import { createHallOfFamePanel } from '@/ui/hall-of-fame-panel';
import { buildGrandContestMedalCase } from '@/systems/grand-contest-presentation';
import { createWonderAtlasPanel } from '@/ui/wonder-atlas-panel';
import { createNotificationLogPanel } from '@/ui/notification-log-panel';
import { getNotificationsForPlayer } from '@/core/notification-log';
import { markNotificationRead, resolvePirateNotificationReview } from '@/ui/pirate-notification-listeners';
import { getLegendaryWonderDefinition } from '@/systems/legendary-wonder-definitions';
import { getLegendaryWonderEligibility } from '@/systems/legendary-wonder-system';
import { createCouncilPanel } from '@/ui/council-panel';
import { createTechPanel } from '@/ui/tech-panel';
import { enqueueResearch, moveQueuedResearch, removeQueuedResearch } from '@/systems/planning-system';
import { saveSettings } from '@/storage/save-manager';
import { chooseEventChainOption } from '@/systems/event-chain-choices';
import { parseEventChainCardId } from '@/systems/event-chain-presentation';
import { findReadyScoutUnitId } from '@/systems/scout-readiness';
import type { PanelActionsCommonDeps, PanelActionsCrossCalls } from './panel-actions-shared';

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
  /**
   * `createPacingDebugPanel` self-removes any prior instance from `uiLayer`,
   * so the router's own DOM-derived `isOpen`/`close` need no extra bookkeeping
   * here (#787 phase 5).
   */
  function openPacingDebugPanel(): void {
    const state = deps.session.getStateIfPresent();
    if (state) createPacingDebugPanel(deps.uiLayer, state);
  }

  function openBestiary(): void {
    createBestiaryPanel(deps.uiLayer, getBestiaryEntriesForPlayer(deps.session.getState(), deps.session.getState().currentPlayer), {
      onClose: () => {},
      slayerNameFor: (civId) => deps.session.getState().civilizations[civId]?.name ?? civId,
    });
  }

  function openHallOfFame(): void {
    const state = deps.session.getState();
    createHallOfFamePanel(
      deps.uiLayer,
      getHallOfFameForViewer(state, state.currentPlayer),
      { onClose: () => {} },
      buildGrandContestMedalCase(state, state.currentPlayer),
    );
  }

  function openWonderAtlas(initialWonderId?: string): void {
    deps.hud.closeDrawer();
    deps.audio.stopNaturalWonderAmbient('codex-page-hidden');
    createWonderAtlasPanel(deps.uiLayer, deps.session.getState(), {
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
    const state = deps.session.getStateIfPresent();
    const entries = state
      ? getNotificationsForPlayer(state.notificationLog ?? {}, state.currentPlayer)
      : [];
    const panel = createNotificationLogPanel(entries, {
      currentTurn: state?.turn,
      onClose: () => panel.remove(),
      onFocusTarget: target => {
        panel.remove();
        deps.focusNotificationTarget(target);
      },
      onOpenCity: (cityId) => {
        panel.remove();
        const city = deps.session.getStateIfPresent()?.cities[cityId];
        if (city) cross.openCityPanelForCity(city);
      },
      onOpenWonderCity: action => {
        const current = deps.session.getStateIfPresent();
        const city = current?.cities[action.cityId];
        const definition = getLegendaryWonderDefinition(action.wonderId);
        if (!current || !city || !definition || city.owner !== current.currentPlayer
          || !getLegendaryWonderEligibility(current, current.currentPlayer, city.id, definition).buildable) {
          deps.showNotification('That wonder is no longer available in this city.', 'warning');
          return;
        }
        panel.remove();
        cross.openWonderPanelForCityId(city.id);
      },
      onMarkRead: notificationId => {
        deps.session.commit(markNotificationRead(deps.session.getState(), deps.session.getState().currentPlayer, notificationId));
      },
      onReviewPirate: review => {
        const resolved = resolvePirateNotificationReview(deps.session.getState(), deps.session.getState().currentPlayer, review);
        panel.remove();
        if (resolved?.kind === 'active') cross.openPirateWaters({ factionId: resolved.factionId });
        if (resolved?.kind === 'history') cross.openPirateWaters({ historyId: resolved.historyId });
      },
    });

    deps.uiLayer.appendChild(panel);

    setTimeout(() => {
      const handler = (e: Event) => {
        if (!panel.contains(e.target as Node)) {
          panel.remove();
          document.removeEventListener('click', handler);
        }
      };
      document.addEventListener('click', handler);
    }, 100);
  }

  function openCouncilPanel(): void {
    deps.hud.closeDrawer();
    createCouncilPanel(deps.uiLayer, deps.session.getState(), {
      onClose: () => {
        deps.getElementById('council-panel')?.remove();
      },
      onTalkLevelChange: (level) => {
        deps.session.commit({ ...deps.session.getState(), settings: { ...deps.session.getState().settings, councilTalkLevel: level } });
        void saveSettings(deps.session.getState().settings);
      },
      onCardAction: (cardId, action) => {
        const parsed = parseEventChainCardId(cardId);
        if (parsed) {
          const state = deps.session.getState();
          const result = chooseEventChainOption(state, parsed.chainId, parsed.optionId, state.currentPlayer, deps.bus);
          if (!result.success) {
            deps.showNotification(result.message, 'warning');
            return;
          }
          deps.session.commit(result.state);
          deps.showNotification('Decision recorded.', 'success');
          openCouncilPanel(); // re-render: the chosen card's whole option set must disappear (#787 "panel rerender after interaction")
          return;
        }
        if (!action) return; // no typed action either (see council-panel.ts's callback doc comment)
        dispatchCouncilCardAction(action);
      },
    });
  }

  /** Dispatches a non-event-chain `CouncilCard.action` (see `council-system.ts`'s
   * `CouncilCardAction` doc comment) -- the survey-frontier/food-warning/quest/wonder
   * card action wiring. Each branch removes the council panel before opening the next
   * one so the two full-height overlays never stack. */
  function dispatchCouncilCardAction(action: CouncilCardAction): void {
    switch (action.kind) {
      case 'scout': {
        const state = deps.session.getState();
        // The same predicate the Council used to offer this card (scout-readiness.ts).
        const candidateId = findReadyScoutUnitId(state, state.currentPlayer);
        if (!candidateId) {
          deps.showNotification('No units are ready to scout right now.', 'info');
          return;
        }
        deps.getElementById('council-panel')?.remove();
        deps.selectionController.startAutoExplore(candidateId);
        return;
      }
      case 'open-city': {
        const city = deps.session.getState().cities[action.cityId];
        if (!city || city.owner !== deps.session.getState().currentPlayer) {
          deps.showNotification('That city is no longer available.', 'warning');
          return;
        }
        deps.getElementById('council-panel')?.remove();
        cross.openCityPanelForCity(city);
        return;
      }
      case 'open-quest': {
        deps.getElementById('council-panel')?.remove();
        cross.openDiplomacyPanel(action.minorCivId);
        return;
      }
      case 'open-wonder': {
        if (!deps.session.getState().cities[action.cityId]) {
          deps.showNotification('That city is no longer available.', 'warning');
          return;
        }
        deps.getElementById('council-panel')?.remove();
        cross.openWonderPanelForCityId(action.cityId);
        return;
      }
      case 'open-tech': {
        deps.getElementById('council-panel')?.remove();
        openTechPanel();
        return;
      }
      case 'open-diplomacy': {
        deps.getElementById('council-panel')?.remove();
        cross.openDiplomacyPanel();
        return;
      }
      case 'open-governance': {
        deps.getElementById('council-panel')?.remove();
        deps.router.open('governance');
        return;
      }
      case 'open-victory-progress': {
        deps.getElementById('council-panel')?.remove();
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
    createTechPanel(deps.uiLayer, deps.session.getState(), {
      onQueueResearch: (techId) => {
        const civ = deps.currentCiv();
        let nextTechState;
        try {
          nextTechState = enqueueResearch(civ.techState, techId);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Queue limit reached';
          deps.showNotification(message, 'warning');
          return;
        }
        deps.session.commit({
          ...deps.session.getState(),
          civilizations: { ...deps.session.getState().civilizations, [deps.session.getState().currentPlayer]: { ...civ, techState: nextTechState } },
        });
        deps.showNotification(`Queued research: ${getTechById(techId)?.name ?? techId}`, 'info');
        // Return fresh state so the open panel reopens from the committed object,
        // not the pre-click reference it captured (#915).
        return deps.session.getState();
      },
      onMoveQueuedResearch: (fromIndex, toIndex) => {
        const civ = deps.currentCiv();
        const nextTechState = moveQueuedResearch(civ.techState, fromIndex, toIndex);
        if (nextTechState !== civ.techState) {
          deps.session.commit({
            ...deps.session.getState(),
            civilizations: {
              ...deps.session.getState().civilizations,
              [deps.session.getState().currentPlayer]: { ...civ, techState: nextTechState },
            },
          });
        }
        return deps.session.getState();
      },
      onRemoveQueuedResearch: (index) => {
        const civ = deps.currentCiv();
        const nextTechState = removeQueuedResearch(civ.techState, index);
        if (nextTechState !== civ.techState) {
          deps.session.commit({
            ...deps.session.getState(),
            civilizations: {
              ...deps.session.getState().civilizations,
              [deps.session.getState().currentPlayer]: { ...civ, techState: nextTechState },
            },
          });
        }
        return deps.session.getState();
      },
      onClose: () => {},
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
