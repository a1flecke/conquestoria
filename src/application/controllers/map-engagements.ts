/**
 * Tap engagements that need a confirmation or hand-off (#1243), split out of
 * `map-interaction-controller.ts`: foreign-city / city-state war entry, minor-civ
 * assault and the busy-worker move warning. Bodies are moved verbatim.
 */
import type { ImprovementType } from '@/core/types/resources';
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { describeFailedCityAssault } from '@/application/city-assault-flow';
import type { MajorCityAssaultFailureReason } from '@/systems/city-capture-system';
import { MINOR_CIV_DEFINITIONS } from '@/domain/civs';
import { getImprovementDisplayName } from '@/domain/resources';
import { dispatchPlayerDiplomacyCommand } from './command-diplomacy-crisis-dispatch';
import { dispatchPlayerMoveCommand } from './command-move-dispatch';
import { dispatchPlayerUnitActionCommand } from './command-unit-action-dispatch';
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
      const liveCity = session.getState().cities[intent.cityId];
      if (!liveCity) return;
      const liveAttacker = session.getState().civilizations[session.getState().currentPlayer];
      if (liveAttacker && !liveAttacker.diplomacy.atWarWith.includes(liveCity.owner)) {
        dispatchPlayerDiplomacyCommand({ session, bus }, {
          action: { kind: 'diplomatic-action', targetCivId: liveCity.owner, action: 'declare_war' },
        });
      }
      const begun = dispatchPlayerUnitActionCommand({ session, bus }, {
        action: { kind: 'begin-city-assault', attackerId: selectedId, cityId: intent.cityId },
      });
      if (!begun.ok) {
        deps.showNotification(
          describeFailedCityAssault({ reason: begun.reason as MajorCityAssaultFailureReason }),
          'warning',
        );
        return;
      }
      const pending = begun.outcome.pendingCityCapture;
      if (!pending) {
        deps.showNotification(
          describeFailedCityAssault({
            reason: begun.outcome.assaultFailureReason ?? 'repelled-by-city-defense',
            attackerHpLost: begun.outcome.attackerHpLost,
          }),
          'warning',
        );
        return;
      }
      selection.setPendingIntent({ kind: 'city-capture', choice: pending });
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
          occupiedPopulation: pending.occupiedPopulation,
          razeGold: pending.razeGold,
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
      const war = dispatchPlayerDiplomacyCommand(
        { session, bus },
        { action: { kind: 'minor-civ-war-peace', minorCivId: intent.minorCivId, atWar: true } },
      );
      if (!war.ok) return;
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
      const moveResult = selectionController.executeAnimatedUnitMove(selectedId, () =>
        dispatchPlayerMoveCommand({ session, bus }, {
          unitId: selectedId,
          to: intent.coord,
          abandonWorkerTask: true,
        }));
      if (moveResult.ok) {
        deps.audio.playCue('tap');
      }
    },
  });
  return;
}
