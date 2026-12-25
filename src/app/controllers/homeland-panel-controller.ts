import { requireIndex } from '@/systems/record-entry';
/**
 * The turn-1 homeland choice panel (#1837, phase C): opens it for the viewing seat while a choice is live, applies a
 * pick through `confirmHomeland` (the one executor) and the session, and removes the panel the moment the choice is
 * over (a city founded, the turn ended, the seat changed). Depends only on port types and a camera slice.
 */
import type { GameSession, MapRenderer } from '@/app/ports';
import type { PanelViews } from '@/app/panel-views-port';
import { confirmHomeland, getActiveHomelandChoice } from '@/systems/start-placement-system';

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

  /** The seat the open panel was drawn for: another seat's choice is never shown to a different viewer. */
  let shownFor: string | null = null;

  function close(): void {
    deps.getElementById(PANEL_ID)?.remove();
    shownFor = null;
  }

  function render(): boolean {
    const state = session.getState();
    const civId = state.currentPlayer;
    const choice = getActiveHomelandChoice(state, civId);
    if (!choice) {
      close();
      return false;
    }
    shownFor = civId;
    deps.panelViews.turnFlow.homelandChoice(uiLayer, choice, {
      onChoose: (index) => {
        if (session.getState().currentPlayer !== civId) {
          close();
          return;
        }
        const result = confirmHomeland(session.getState(), civId, index);
        if (!result.ok) {
          deps.showNotification(result.message, 'warning');
          render();
          return;
        }
        session.commit(result.state);
        deps.renderLoop.camera.centerOn(requireIndex(choice.options, index).coord);
        render();
      },
      onClose: () => {
        if (shownFor === civId) shownFor = null;
      },
    });
    return true;
  }

  // The choice ends with the first city, the turn, or a change of seat: the panel must not outlive it, and must never
  // be left up for a different viewer even when that viewer has a choice of their own.
  session.subscribe(state => {
    if (!deps.getElementById(PANEL_ID)) return;
    if (state.currentPlayer !== shownFor || !getActiveHomelandChoice(state, state.currentPlayer)) close();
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
