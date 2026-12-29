/**
 * Long-press inspection (#1243), split out of `map-interaction-controller.ts`:
 * `handleHexLongPress` and the territory-inspection-panel lifecycle (with its
 * natural-wonder ambient). Normalizes wrapped coordinates at its own input boundary.
 */
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { wrapHexCoord } from '@/kernel/hex-utils';
import { resolveNaturalWonderAudioFocus } from '@/application/map-intents/natural-wonder-audio-focus';
import { getVisibility } from '@/domain/visibility';
import type { MapInteractionControllerDeps } from './map-interaction-shared';

export function createMapLongPress(deps: MapInteractionControllerDeps): { handleHexLongPress(rawCoord: HexCoord): void } {
  const { session, selectionController, audio, uiLayer } = deps;

  interface ActiveTerritoryInspectionSession {
    panel: HTMLElement | null;
    readonly hasNaturalWonderAudio: boolean;
    observer: MutationObserver | null;
  }

  let activeInspection: ActiveTerritoryInspectionSession | null = null;

  function teardownActiveInspection(stopAudio: boolean): void {
    const current = activeInspection;
    activeInspection = null;
    if (current) {
      current.observer?.disconnect();
      if (stopAudio && current.hasNaturalWonderAudio) {
        audio.stopNaturalWonderAmbient('panel-closed');
      }
      current.panel?.remove();
    }
    deps.getElementById('territory-inspection-panel')?.remove();
  }

  function openTerritoryInspectionPanel(coord: HexCoord): void {
    const audioFocus = resolveNaturalWonderAudioFocus(session.getState(), session.getState().currentPlayer, coord);
    // Switching from a Natural Wonder tile to a non-wonder tile must stop the
    // previous wonder's looping ambience; switching to another wonder hands off
    // directly to startNaturalWonderMapFocusAmbient below.
    teardownActiveInspection(!audioFocus);
    if (audioFocus) void audio.startNaturalWonderMapFocusAmbient(audioFocus.wonderId);
    const inspectionSession: ActiveTerritoryInspectionSession = {
      panel: null,
      hasNaturalWonderAudio: Boolean(audioFocus),
      observer: null,
    };
    activeInspection = inspectionSession;
    const panel = deps.panelViews.mapEngagements.territoryInspection(session.getState(), coord, session.getState().currentPlayer, () => {
      if (activeInspection !== inspectionSession) return;
      closeTerritoryInspectionPanel();
    });
    if (activeInspection !== inspectionSession) {
      panel.remove();
      return;
    }
    inspectionSession.panel = panel;
    uiLayer.appendChild(panel);
    if (typeof MutationObserver === 'function' && uiLayer.contains(panel)) {
      const observer = new MutationObserver(() => {
        if (activeInspection !== inspectionSession) return;
        if (!uiLayer.contains(panel)) {
          teardownActiveInspection(true);
        }
      });
      observer.observe(uiLayer, { childList: true });
      inspectionSession.observer = observer;
    }
  }

  function closeTerritoryInspectionPanel(): void {
    const hadSession = activeInspection !== null;
    teardownActiveInspection(true);
    if (!hadSession) {
      audio.stopNaturalWonderAmbient('panel-closed');
    }
  }

  function handleHexLongPress(rawCoord: HexCoord): void {
    const coord = session.getState().map.wrapsHorizontally
      ? wrapHexCoord(rawCoord, session.getState().map.width)
      : rawCoord;
    const tile = session.getState().map.tiles[hexKey(coord)];
    if (!tile) return;

    const vis = deps.currentCiv().visibility;

    const visibility = getVisibility(vis, coord);

    if (visibility === 'unexplored') {
      closeTerritoryInspectionPanel();
      deps.showNotification('Unexplored territory');
      return;
    }

    if (visibility === 'fog') {
      openTerritoryInspectionPanel(coord);
      return;
    }

    const unitAtHex = Object.values(session.getState().units).find(unit =>
      unit.owner === session.getState().currentPlayer
        && unit.position.q === coord.q
        && unit.position.r === coord.r,
    );
    if (unitAtHex) {
      closeTerritoryInspectionPanel();
      selectionController.selectUnit(unitAtHex.id);
      selectionController.openUnitContextMenu(unitAtHex.id);
      return;
    }

    openTerritoryInspectionPanel(coord);
  }

  return { handleHexLongPress };
}
