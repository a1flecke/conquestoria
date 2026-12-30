import { requireIndex } from '@/kernel/record-entry';
/**
 * The turn-1 homeland choice panel (#1837, phase C): opens it for the viewing seat while a choice is live, applies a
 * pick through `confirmHomeland` (the one executor) and the session, and removes the panel the moment the choice is
 * over (a city founded, the turn ended, the seat changed). Depends only on port types and a camera slice.
 */
import { EventBus } from '@/kernel/event-bus';
import type { GameSession, MapRenderer } from '@/application/ports';
import type { PanelViews } from '@/application/panel-views-port';
import { getActiveHomelandChoice } from '@/engine/worldgen/start-placement-system';
import { dispatchPlayerCrisisChoiceCommand } from './command-diplomacy-crisis-dispatch';

export interface HomelandPanelControllerDeps {
  readonly session: GameSession;
  readonly uiLayer: HTMLElement;
  readonly panelViews: Pick<PanelViews, 'turnFlow'>;
  readonly getElementById: (id: string) => HTMLElement | null;
  readonly renderLoop: { readonly camera: Pick<MapRenderer['camera'], 'centerOn'> };
  readonly showNotification: (message: string, type?: 'info' | 'success' | 'warning') => void;
}

export interface HomelandPanelController {
  /** Open the panel for the viewing seat; false (and nothing shown) when it has no live choice. */
  openHomelandChoiceIfActive(): boolean;
  /** The automatic offer on turn 1: opens once per seat, and only when nothing required is blocking the screen. */
  offerHomelandChoiceOnce(): boolean;
}

const PANEL_ID = 'homeland-panel';

export function createHomelandPanelController(deps: HomelandPanelControllerDeps): HomelandPanelController {
  const { session, uiLayer } = deps;

  /** The seat and playthrough the open panel was drawn for: another seat's or campaign's choice is never shown. */
  let shownFor: { readonly civId: string; readonly playthroughId: string | undefined } | null = null;

  function close(): void {
    deps.getElementById(PANEL_ID)?.remove();
    shownFor = null;
  }

  function render(): boolean {
    const state = session.getState();
    const civId = state.currentPlayer;
    const playthroughId = state.playthroughId;
    const choice = getActiveHomelandChoice(state, civId);
    if (!choice) {
      close();
      return false;
    }
    shownFor = { civId, playthroughId };
    type HomelandDecisionState = 'pending' | 'settled';
    let decisionState: HomelandDecisionState = 'pending';
    deps.panelViews.turnFlow.homelandChoice(uiLayer, choice, {
      onChoose: (index) => {
        if (decisionState !== 'pending') return;
        decisionState = 'settled';
        const live = session.getState();
        if (live.currentPlayer !== civId || live.playthroughId !== playthroughId) {
          close();
          return;
        }
        const result = dispatchPlayerCrisisChoiceCommand(
          { session, bus: new EventBus() },
          { choice: { kind: 'confirm-homeland', optionIndex: index } },
        );
        if (!result.ok) {
          deps.showNotification(result.message, 'warning');
          render();
          return;
        }
        deps.renderLoop.camera.centerOn(result.homelandOptionCoord ?? requireIndex(choice.options, index).coord);
        render();
      },
      onClose: () => {
        decisionState = 'settled';
        if (shownFor?.civId === civId && shownFor.playthroughId === playthroughId) shownFor = null;
      },
    });
    return true;
  }

  // The choice ends with the first city, the turn, a campaign change, or a change of seat: the panel must not outlive
  // it, and must never be left up for a different viewer or campaign even when that viewer has a choice of their own.
  session.subscribe(state => {
    if (!deps.getElementById(PANEL_ID)) return;
    if (
      !shownFor
      || state.currentPlayer !== shownFor.civId
      || state.playthroughId !== shownFor.playthroughId
      || !getActiveHomelandChoice(state, state.currentPlayer)
    ) {
      close();
    }
  });

  // The automatic offer is made once per seat per campaign, so a player who closed the panel is not nagged by every
  // later refresh of the required-choice flow, while starting a new campaign in the same session still offers it (#1900).
  const offered = new Set<string>();
  function offerHomelandChoiceOnce(): boolean {
    const state = session.getState();
    const civId = state.currentPlayer;
    const offerKey = `${state.playthroughId ?? state.gameId ?? ''}:${civId}`;
    if (offered.has(offerKey)) return false;
    const opened = render();
    if (opened) offered.add(offerKey);
    return opened;
  }

  return { openHomelandChoiceIfActive: render, offerHomelandChoiceOnce };
}
