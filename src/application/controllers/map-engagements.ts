/**
 * Tap engagements that need a confirmation or hand-off (#1243), split out of
 * `map-interaction-controller.ts`: foreign-city / city-state war entry, minor-civ
 * assault and the busy-worker move warning. Bodies are moved verbatim.
 */
import type { ImprovementType } from '@/core/types/resources';
import { announced } from '@/kernel/event-bus';
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { describeFailedCityAssault } from '@/application/city-assault-flow';
import { beginConfirmedForeignCityEntry } from '@/application/map-intents/foreign-city-entry-flow';
import { MINOR_CIV_DEFINITIONS } from '@/systems/minor-civ-definitions';
import { setMinorCivWarState } from '@/systems/minor-civ-actions';
import { emitMinorCivQuestTransitions } from '@/systems/quest-chain-system';
import { getImprovementDisplayName } from '@/domain/resources';
import { confirmBusyWorkerMove } from '@/application/map-intents/worker-movement-flow';
import type { MapInteractionControllerDeps } from './map-interaction-shared';

type EngagementDecisionState = 'active' | 'resolved';

function bindEngagementContext(session: MapInteractionControllerDeps['session']): {
  readonly viewerId: string;
  readonly isSameContext: () => boolean;
} {
  const opened = session.getState();
  const viewerId = opened.currentPlayer;
  const openedTurn = opened.turn;
  const openedPlaythroughId = opened.playthroughId;
  return {
    viewerId,
    isSameContext: () => {
      const live = session.getState();
      return live.currentPlayer === viewerId
        && live.turn === openedTurn
        && live.playthroughId === openedPlaythroughId;
    },
  };
}

export function confirmWarOnCity(deps: MapInteractionControllerDeps, intent: { readonly attackerId: string; readonly cityId: string; readonly defenderId: string }): void {
  const { session, selection, selectionController, bus, uiLayer } = deps;
  const selectedId = intent.attackerId;
  const context = bindEngagementContext(session);
  const city = session.getState().cities[intent.cityId];
  const defender = session.getState().civilizations[intent.defenderId];
  let decisionState: EngagementDecisionState = 'active';
  const claim = (): boolean => {
    if (decisionState !== 'active') return false;
    decisionState = 'resolved';
    return true;
  };
  deps.panelViews.mapEngagements.foreignCityEntry(uiLayer, {
    cityName: city?.name ?? 'this city',
    defenderName: defender?.name ?? intent.defenderId,
    onConfirm: () => {
      if (!claim()) return;
      if (!context.isSameContext()) return;
      const begun = beginConfirmedForeignCityEntry(session.getState(), selectedId, intent.cityId, bus);
      session.commit(begun.state);
      if (!begun.ok) {
        deps.showNotification(
          describeFailedCityAssault(begun),
          'warning',
        );
        return;
      }
      selection.setPendingIntent({ kind: 'city-capture', choice: begun.pending });
      const captureCity = session.getState().cities[intent.cityId];
      if (captureCity) {
        let captureState: EngagementDecisionState = 'active';
        const resolveCapture = (action: 'occupy' | 'raze'): void => {
          if (captureState !== 'active') return;
          captureState = 'resolved';
          if (!context.isSameContext()) return;
          deps.finalizePendingCityCaptureChoice(action);
        };
        deps.panelViews.mapEngagements.cityCapture(uiLayer, {
          cityName: captureCity.name,
          occupiedPopulation: begun.pending.occupiedPopulation,
          razeGold: begun.pending.razeGold,
          onOccupy: () => resolveCapture('occupy'),
          onRaze: () => resolveCapture('raze'),
        });
      }
      deps.audio.playCue('tap');
    },
    onCancel: () => {
      if (!claim()) return;
      if (!context.isSameContext()) return;
      selectionController.selectUnit(selectedId);
    },
  });
  return;
}

export function confirmWarOnMinorCiv(deps: MapInteractionControllerDeps, intent: { readonly attackerId: string; readonly cityId: string; readonly minorCivId: string }, coord: HexCoord): void {
  const { session, selectionController, bus, uiLayer } = deps;
  const selectedId = intent.attackerId;
  const context = bindEngagementContext(session);
  const city = session.getState().cities[intent.cityId];
  const minor = session.getState().minorCivs[intent.minorCivId];
  const definition = MINOR_CIV_DEFINITIONS.find(candidate => candidate.id === minor?.definitionId);
  let decisionState: EngagementDecisionState = 'active';
  const claim = (): boolean => {
    if (decisionState !== 'active') return false;
    decisionState = 'resolved';
    return true;
  };
  deps.panelViews.mapEngagements.foreignCityEntry(uiLayer, {
    cityName: city?.name ?? 'this city-state',
    defenderName: definition?.name ?? 'the city-state',
    onConfirm: () => {
      if (!claim()) return;
      if (!context.isSameContext()) return;
      const war = announced(bus, setMinorCivWarState(session.getState(), context.viewerId, intent.minorCivId, true));
      if (!war.ok) return;
      // Publishes immediately: a declared war changes how a foreign stack picks its
      // lead sprite on the canvas (unit-map-presentation's chooseLead reads
      // atWarWith), and executeMinorCivConquest below can return early with no
      // refresh of its own (#787 phase 14, #1015).
      session.commit(war.state);
      emitMinorCivQuestTransitions(bus, war.transitions);
      deps.executeMinorCivConquest(selectedId, coord, intent.minorCivId, intent.cityId);
    },
    onCancel: () => {
      if (!claim()) return;
      if (!context.isSameContext()) return;
      selectionController.selectUnit(selectedId);
    },
  });
  return;
}

export function assaultMinorCiv(deps: MapInteractionControllerDeps, intent: { readonly attackerId: string; readonly coord: HexCoord; readonly minorCivId: string; readonly cityId: string }): void {
  const { session, selectionController } = deps;
  const mc = session.getState().minorCivs[intent.minorCivId];
  if (mc && !mc.isDestroyed) {
    deps.executeMinorCivConquest(intent.attackerId, intent.coord, intent.minorCivId, intent.cityId);
  } else {
    deps.audio.playCue('tap');
    selectionController.scheduleSelectNextUnit();
  }
  return;
}

export function confirmBusyWorkerTap(deps: MapInteractionControllerDeps, intent: { readonly unitId: string; readonly coord: HexCoord }): void {
  const { session, selectionController, bus, uiLayer } = deps;
  const selectedId = intent.unitId;
  const context = bindEngagementContext(session);
  const task = session.getState().units[selectedId]?.workerTask;
  const taskTile = task ? session.getState().map.tiles[hexKey(task.coord)] : undefined;
  const isRoadTask = task?.action === 'build_road';
  let decisionState: EngagementDecisionState = 'active';
  const claim = (): boolean => {
    if (decisionState !== 'active') return false;
    decisionState = 'resolved';
    return true;
  };
  deps.panelViews.mapEngagements.workerTaskWarning(uiLayer, {
    improvementName: task
      ? (isRoadTask ? 'Road' : getImprovementDisplayName(task.action as ImprovementType))
      : 'Improvement',
    turnsLeft: (isRoadTask ? taskTile?.roadTurnsLeft : taskTile?.improvementTurnsLeft) ?? 1,
    onCancel: () => {
      if (!claim()) return;
      if (!context.isSameContext()) return;
      selectionController.selectUnit(selectedId);
    },
    onConfirm: () => {
      if (!claim()) return;
      if (!context.isSameContext()) return;
      selectionController.executeAnimatedUnitMove(selectedId, () => {
        const moveResult = confirmBusyWorkerMove(session.getState(), selectedId, intent.coord, {
          actor: 'player',
          civId: context.viewerId,
          bus,
        });
        if (moveResult.ok) session.commit(moveResult.state);
        return moveResult;
      });
      deps.audio.playCue('tap');
    },
  });
  return;
}
