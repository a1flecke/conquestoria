/**
 * World-threat / unit-command panel openers (#1242), split out of the
 * monolithic `panel-actions-controller.ts`. Covers Pirate waters, the pirate
 * headquarters assault, and the Autonomy network intent/network panels — the
 * "act on the wider world" surfaces. (Espionage is its own peer group,
 * `espionage-panel-actions-controller.ts`.)
 *
 * No behaviour change: same panels, same publication (`session.commit`), same
 * copy. `openPirateWaters`/`openPirateHeadquartersAssault` and
 * `openNetworkIntentPanel`/`openNetworkPanel` call each other within this
 * group; there are no peer-controller cross-calls, so the `cross` handle is
 * accepted only for factory symmetry with the other groups.
 */
import { publish } from '@/kernel/event-bus';
import { getPirateWatersPresentation } from '@/systems/pirate-presentation';
import type { PirateActionResult } from '@/systems/pirate-actions';
import { confirmPirateHeadquartersAssault, preparePirateHeadquartersAssault } from '@/application/map-intents/pirate-headquarters-assault';
import { dispatchPlayerCrisisChoiceCommand } from './command-diplomacy-crisis-dispatch';
import {
  assignNetworkPlan,
  beginAutonomySurge,
  cancelNetworkPlan,
  holdNetworkPlan,
  isAutonomyActivated,
  requestAutonomyPosture,
  retargetNetworkPlan,
} from '@/domain/networks';
import { getNetworkPanelModel } from '@/application/view-models/network-panel-model';
import { canDonateToContest, donateToContest, getOpenGrandContest, GRAND_CONTEST_REFUSAL_COPY } from '@/systems/grand-contest-actions';
import { buildGrandContestPanelView } from '@/systems/grand-contest-presentation';
import { GRAND_CONTEST_PANEL_ID } from '@/application/panel-dom-ids';
import type { PanelActionsCommonDeps, PanelActionsCrossCalls } from './panel-actions-shared';

export interface WorldThreatPanelActionsController {
  openPirateWaters(focus?: { factionId?: string; historyId?: string }): void;
  openPirateHeadquartersAssault(factionId: string, unitId: string): void;
  openNetworkIntentPanel(sourceUnitId: string): void;
  openNetworkPanel(): void;
  openGrandContestPanel(): void;
}

export function createWorldThreatPanelActionsController(
  deps: PanelActionsCommonDeps,
  cross: PanelActionsCrossCalls,
): WorldThreatPanelActionsController {
  const views = deps.panelViews.worldThreat;
  interface ActivePirateWatersSession {
    readonly panel: HTMLElement | undefined;
    readonly observer: MutationObserver | null;
  }
  let activePirateWaters: ActivePirateWatersSession | null = null;
  let pirateWatersGeneration = 0;
  let activePirateAssaultPanel: HTMLElement | undefined;
  let activeNetworkIntentPanel: HTMLElement | undefined;
  let activeNetworkPanel: HTMLElement | undefined;

  function clearPirateWatersObserver(): void {
    activePirateWaters?.observer?.disconnect();
    activePirateWaters = null;
  }

  function closePirateWaters(): void {
    pirateWatersGeneration++;
    const current = activePirateWaters;
    clearPirateWatersObserver();
    current?.panel?.remove();
    deps.getElementById('pirate-waters-panel')?.remove();
    deps.renderLoop.setSelectedPirateFactionId(null);
    deps.audio.stopPirateAmbience('panel-closed');
  }

  function openPirateWaters(focus?: { factionId?: string; historyId?: string }): void {
    if (focus?.factionId) {
      deps.selection.setPirateSelection(focus.factionId, null);
    } else if (focus?.historyId) {
      deps.selection.setPirateSelection(null, focus.historyId);
    }
    const opened = deps.session.getState();
    const viewerId = opened.currentPlayer;
    const playthroughId = opened.playthroughId;

    const renderPanel = (): void => {
      const state = deps.session.getState();
      if (state.currentPlayer !== viewerId || state.playthroughId !== playthroughId) {
        if (activePirateWaters) closePirateWaters();
        return;
      }
      const base = getPirateWatersPresentation(state, viewerId);
      if (!base.available) {
        if (activePirateWaters) closePirateWaters();
        return;
      }
      const renderGeneration = ++pirateWatersGeneration;
      const isRenderCurrent = (): boolean => {
        if (pirateWatersGeneration !== renderGeneration) return false;
        const live = deps.session.getState();
        return live.currentPlayer === viewerId && live.playthroughId === playthroughId;
      };
      const guardCurrent = (): boolean => {
        if (isRenderCurrent()) return true;
        if (pirateWatersGeneration === renderGeneration) closePirateWaters();
        return false;
      };
      const { factionId: selectedPirateFactionId, historyId: selectedPirateHistoryId } = deps.selection.getPirateSelection();
      const factionId = selectedPirateFactionId && base.factions.some(faction => faction.factionId === selectedPirateFactionId)
        ? selectedPirateFactionId
        : base.factions[0]?.factionId;
      let historyId = selectedPirateHistoryId && base.history.some(entry => entry.id === selectedPirateHistoryId)
        ? selectedPirateHistoryId
        : undefined;
      if (!historyId && selectedPirateFactionId && !base.factions.some(faction => faction.factionId === selectedPirateFactionId)) {
        historyId = [...base.history].reverse().find(entry => entry.factionId === selectedPirateFactionId)?.id;
        deps.selection.setPirateSelection(selectedPirateFactionId, historyId ?? null);
      }
      if (!historyId) deps.selection.setPirateSelection(factionId ?? null, deps.selection.getPirateSelection().historyId);
      deps.renderLoop.setSelectedPirateFactionId(historyId ? null : (factionId ?? null));
      if (historyId || !factionId) deps.audio.stopPirateAmbience('focus-changed');
      else void deps.audio.startPirateHeadquartersAmbience(factionId);
      const presentation = {
        ...base,
        ...(factionId && !historyId ? { selectedFactionId: factionId } : {}),
        ...(historyId ? { selectedHistoryId: historyId } : {}),
      };
      // Disconnect any previous detach observer before re-rendering replaces the
      // DOM node so switching factions/history does not fire external-close cleanup.
      clearPirateWatersObserver();
      views.pirateWaters(deps.uiLayer, presentation, {
        onClose: () => {
          if (pirateWatersGeneration !== renderGeneration) return;
          closePirateWaters();
        },
        onSelectFaction: nextFactionId => {
          if (!guardCurrent()) return;
          deps.selection.setPirateSelection(nextFactionId, null);
          renderPanel();
        },
        onSelectHistory: nextHistoryId => {
          if (!guardCurrent()) return;
          deps.selection.setPirateSelection(null, nextHistoryId);
          renderPanel();
        },
        onFocus: target => {
          if (!guardCurrent()) return;
          deps.focusPirateTarget(target);
        },
        onPayTribute: faction => {
          if (!guardCurrent()) return;
          const dispatched = dispatchPlayerCrisisChoiceCommand(deps, {
            choice: { kind: 'pay-pirate-tribute', factionId: faction },
          });
          const result: PirateActionResult = {
            ok: dispatched.ok,
            state: dispatched.state,
            reason: dispatched.ok ? null : dispatched.message,
            ...(dispatched.goldCost !== undefined ? { cost: dispatched.goldCost } : {}),
            events: dispatched.ok ? [...(dispatched.pirateEvents ?? [])] : [],
          };
          deps.applyPirateActionResult(result, 'Pirate tribute paid.');
          renderPanel();
          return result;
        },
        onHireFlotilla: (faction, targetId) => {
          if (!guardCurrent()) return;
          const dispatched = dispatchPlayerCrisisChoiceCommand(deps, {
            choice: { kind: 'hire-pirate-flotilla', factionId: faction, targetCivId: targetId },
          });
          const result: PirateActionResult = {
            ok: dispatched.ok,
            state: dispatched.state,
            reason: dispatched.ok ? null : dispatched.message,
            ...(dispatched.goldCost !== undefined ? { cost: dispatched.goldCost } : {}),
            events: dispatched.ok ? [...(dispatched.pirateEvents ?? [])] : [],
          };
          deps.applyPirateActionResult(result, 'Pirate flotilla hired.');
          renderPanel();
          return result;
        },
        onOpenAssault: faction => {
          if (!guardCurrent()) return;
          const selectedUnitId = deps.selection.getSelectedUnitId();
          if (selectedUnitId) {
            const pending = preparePirateHeadquartersAssault(deps.session.getState(), faction, selectedUnitId);
            if (pending.preview.available) {
              openPirateHeadquartersAssault(faction, selectedUnitId);
              return;
            }
          }
          const target = base.factions.find(entry => entry.factionId === faction)?.focusTarget;
          if (target) deps.focusPirateTarget(target);
          deps.showNotification('Select an adjacent available naval combat unit to assault this enclave.', 'info');
        },
      });
      if (pirateWatersGeneration !== renderGeneration) return;
      const panel = deps.uiLayer.querySelector<HTMLElement>('#pirate-waters-panel') ?? undefined;
      let observer: MutationObserver | null = null;
      if (panel && typeof MutationObserver === 'function') {
        observer = new MutationObserver(() => {
          if (pirateWatersGeneration !== renderGeneration) return;
          if (!deps.uiLayer.contains(panel)) {
            closePirateWaters();
          }
        });
        observer.observe(deps.uiLayer, { childList: true });
      }
      activePirateWaters = { panel, observer };
    };

    renderPanel();
  }

  function openPirateHeadquartersAssault(factionId: string, unitId: string): void {
    const opened = deps.session.getState();
    const openingViewerId = opened.currentPlayer;
    const openingTurn = opened.turn;
    const openingPlaythroughId = opened.playthroughId;
    const pending = preparePirateHeadquartersAssault(opened, factionId, unitId);
    if (!pending.preview.available) {
      deps.showNotification(pending.preview.reason ?? 'This enclave cannot be assaulted now.', 'warning');
      return;
    }
    activePirateAssaultPanel?.remove();
    activePirateAssaultPanel = undefined;
    let assaultState: 'active' | 'resolved' = 'active';
    let panel: HTMLElement | undefined;
    const closeAssaultPanel = (): void => {
      panel?.remove();
      if (activePirateAssaultPanel === panel) activePirateAssaultPanel = undefined;
    };
    panel = views.pirateHeadquartersAssault(deps.uiLayer, pending, {
      onCancel: () => {
        if (assaultState !== 'active') return;
        assaultState = 'resolved';
        closeAssaultPanel();
      },
      onConfirm: () => {
        if (assaultState !== 'active') return;
        assaultState = 'resolved';
        const live = deps.session.getState();
        if (
          live.currentPlayer !== openingViewerId
          || live.turn !== openingTurn
          || live.playthroughId !== openingPlaythroughId
        ) {
          closeAssaultPanel();
          return;
        }
        const result = confirmPirateHeadquartersAssault(live, pending);
        if (!result.ok) {
          closeAssaultPanel();
          deps.showNotification(result.reason ?? 'The assault is no longer available.', 'warning');
          if (deps.session.getState().units[unitId]) deps.selectionController.selectUnit(unitId);
          return;
        }
        deps.renderLoop.applyPirateHeadquartersAssaultVisual(factionId, unitId, {
          destroyed: Boolean(result.destroyed),
          attackerSurvived: Boolean(result.state.units[unitId]),
        });
        if (result.destroyed) {
          deps.bus.emit('pirate:headquarters-destroyed', {
            factionId,
            viewerIds: [deps.session.getState().currentPlayer],
          });
        }
        deps.session.commit(result.state);
        closeAssaultPanel();
        deps.audio.playCue('combat');
        const bountyAwarded = result.events.find(event => event.type === 'faction-destroyed')?.bountyAwarded ?? 0;
        deps.showNotification(
          result.destroyed
            ? `Pirate enclave destroyed. Bounty awarded: ${bountyAwarded} gold.`
            : `Pirate enclave damaged for ${result.damageToHeadquarters ?? 0} integrity.`,
          result.destroyed ? 'success' : 'info',
        );
        if (deps.session.getState().units[unitId]) deps.selectionController.selectUnit(unitId);
        else deps.selectionController.deselectUnit();
        openPirateWaters({ factionId });
      },
    });
    activePirateAssaultPanel = panel;
  }

  function openNetworkIntentPanel(sourceUnitId: string): void {
    const opened = deps.session.getState();
    const source = opened.units[sourceUnitId];
    const ownerCivId = opened.currentPlayer;
    const openingPlaythroughId = opened.playthroughId;
    if (!source || source.owner !== ownerCivId || !isAutonomyActivated(opened, ownerCivId)) {
      deps.showNotification('This unit cannot coordinate the network right now.', 'warning');
      return;
    }
    if (source.type === 'drone_controller') {
      // Formation targets are generated and previewed by the same full Network
      // panel used for city plans, so the controller never receives a UI-only
      // legality shortcut.
      openNetworkPanel();
      return;
    }
    if (source.type !== 'cyber_unit') {
      deps.showNotification('Only a Cyber Unit or Drone Controller can coordinate the network.', 'warning');
      return;
    }

    activeNetworkIntentPanel?.remove();
    activeNetworkIntentPanel = undefined;
    let panel: HTMLElement | undefined;
    const close = () => {
      panel?.remove();
      if (activeNetworkIntentPanel === panel) activeNetworkIntentPanel = undefined;
    };
    const stillCurrent = (): boolean => {
      const live = deps.session.getState();
      return live.currentPlayer === ownerCivId
        && live.playthroughId === openingPlaythroughId
        && live.units[sourceUnitId]?.owner === ownerCivId;
    };
    panel = views.networkIntent(opened, ownerCivId, sourceUnitId, {
      onAssign: (definitionId, cityId) => {
        if (!stillCurrent()) {
          close();
          return;
        }
        const current = Object.values(deps.session.getState().autonomyByCiv?.[ownerCivId]?.plans ?? {})
          .find(plan => plan.sourceUnitId === sourceUnitId);
        const stateForAssignment = current && current.definitionId !== definitionId
          ? holdNetworkPlan(deps.session.getState(), ownerCivId, sourceUnitId).state
          : deps.session.getState();
        const result = current && current.definitionId === definitionId
          ? retargetNetworkPlan(deps.session.getState(), ownerCivId, current.id, { kind: 'city', cityId })
          : assignNetworkPlan(stateForAssignment, {
            ownerCivId,
            sourceUnitId,
            definitionId,
            target: { kind: 'city', cityId },
          });
        if (!result.validation.ok) {
          deps.showNotification('That network intent is no longer available. Choose another target.', 'warning');
          close();
          openNetworkIntentPanel(sourceUnitId);
          return;
        }
        deps.session.commit(result.state);
        close();
        deps.selectionController.selectUnit(sourceUnitId);
        const cityName = deps.session.getState().cities[cityId]?.name ?? 'the city';
        deps.showNotification(`${definitionId === 'harden' ? 'Harden' : 'Exploit'} assigned to ${cityName}.`, 'success');
      },
      onHold: () => {
        if (!stillCurrent()) {
          close();
          return;
        }
        const result = holdNetworkPlan(deps.session.getState(), ownerCivId, sourceUnitId);
        deps.session.commit(result.state);
        close();
        deps.selectionController.selectUnit(sourceUnitId);
        deps.showNotification('Cyber Unit is holding.', 'info');
      },
      onClose: close,
    });
    activeNetworkIntentPanel = panel;
    deps.uiLayer.appendChild(panel);
  }

  function openNetworkPanel(): void {
    const opened = deps.session.getState();
    const civId = opened.currentPlayer;
    const openingPlaythroughId = opened.playthroughId;
    if (!isAutonomyActivated(opened, civId)) return;
    const stillCurrent = (): boolean => {
      const live = deps.session.getState();
      return live.currentPlayer === civId && live.playthroughId === openingPlaythroughId;
    };
    const rerender = () => {
      activeNetworkPanel?.remove();
      activeNetworkPanel = undefined;
      if (!stillCurrent()) return;
      let panel: HTMLElement | undefined;
      const close = () => {
        panel?.remove();
        if (activeNetworkPanel === panel) activeNetworkPanel = undefined;
      };
      panel = views.network(getNetworkPanelModel(deps.session.getState(), civId), {
        onAssign: request => {
          if (!stillCurrent()) { close(); return; }
          const result = assignNetworkPlan(deps.session.getState(), request);
          if (!result.validation.ok) {
            deps.showNotification('That plan is no longer available.', 'warning');
            rerender();
            return;
          }
          deps.session.commit(result.state);
          deps.showNotification('Network plan assigned.', 'success');
          rerender();
        },
        onCancel: planId => {
          if (!stillCurrent()) { close(); return; }
          deps.session.commit(cancelNetworkPlan(deps.session.getState(), civId, planId).state);
          rerender();
        },
        onSurge: planId => {
          if (!stillCurrent()) { close(); return; }
          const result = beginAutonomySurge(deps.session.getState(), civId, planId);
          if (!result.validation.ok) deps.showNotification('Surge is unavailable while the network recovers or cools down.', 'warning');
          else {
            deps.session.commit(result.state);
            deps.bus.emit('network:audio-cue', { cue: 'surge', viewerIds: [civId] });
            deps.showNotification('Network Surge confirmed.', 'success');
          }
          rerender();
        },
        onPosture: posture => {
          if (!stillCurrent()) { close(); return; }
          deps.session.commit(requestAutonomyPosture(deps.session.getState(), civId, posture));
          rerender();
        },
        onClose: close,
      });
      activeNetworkPanel = panel;
      deps.uiLayer.appendChild(panel);
    };
    rerender();
  }

  void cross; // symmetry with the other group factories (no peer cross-calls)

  /**
   * #1693: the open Grand Contest for the current seat. A gift goes through `donateToContest` (the same contract the
   * AI uses), is published with `session.commit`, and the panel re-opens so the seat's bar moves at once.
   */
  function openGrandContestPanel(): void {
    const render = (): void => {
      const state = deps.session.getState();
      const viewerId = state.currentPlayer;
      const view = buildGrandContestPanelView(state, viewerId);
      const contest = getOpenGrandContest(state);
      if (!view || !contest) {
        deps.getElementById(GRAND_CONTEST_PANEL_ID)?.remove();
        return;
      }
      const currentDonationState = () => {
        const live = deps.session.getState();
        const open = getOpenGrandContest(live);
        return live.currentPlayer === viewerId
          && live.turn === state.turn
          && live.playthroughId === state.playthroughId
          && open?.id === contest.id
          && open.edition === contest.edition
          ? live
          : undefined;
      };
      views.grandContest(deps.uiLayer, view, {
        checkDonation: amount => {
          const live = currentDonationState();
          return live ? canDonateToContest(live, viewerId, amount) : { ok: false, reason: 'no-open-contest' };
        },
        onDonate: amount => {
          const live = currentDonationState();
          if (!live) return;
          const result = donateToContest(live, viewerId, amount);
          if (!result.ok) {
            deps.showNotification(GRAND_CONTEST_REFUSAL_COPY[result.reason], 'warning');
            return;
          }
          publish(deps.bus, result.events);
          deps.session.commit(result.state);
          deps.showNotification(`You gave ${amount} gold to the ${view.contestName}.`, 'success');
          render();
        },
        onClose: () => {},
      });
    };
    render();
  }

  return {
    openPirateWaters,
    openPirateHeadquartersAssault,
    openNetworkIntentPanel,
    openNetworkPanel,
    openGrandContestPanel,
  };
}
