/**
 * Player unit actions (#1243), split out of `player-action-controller.ts`: unit turn flow,
 * worker action, preach, rest, war-state guard, upgrade and found-city. Bodies verbatim.
 */
import type { UnitType } from '@/core/types/unit-type';
import type { WorkerActionType } from '@/core/types/resources';
import { createUnitTurnFlow, type UnitTurnFlow } from './unit-turn-flow';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { classifyOwner, isMajorCivOwner } from '@/kernel/owner-kind';
import { dispatchPlayerDiplomacyCommand } from './command-diplomacy-crisis-dispatch';
import { dispatchPlayerFoundCityCommand } from './command-move-dispatch';
import { dispatchPlayerUnitActionCommand } from './command-unit-action-dispatch';
import type { PlayerActionController, PlayerActionControllerDeps } from './player-action-shared';

export interface PlayerUnitActions {
  getUnitTurnFlow: PlayerActionController['getUnitTurnFlow'];
  performWorkerAction: PlayerActionController['performWorkerAction'];
  performPreach: PlayerActionController['performPreach'];
  ensurePlayerWarState: PlayerActionController['ensurePlayerWarState'];
  restAction: PlayerActionController['restAction'];
  executeUpgrade: PlayerActionController['executeUpgrade'];
  foundCityAction: PlayerActionController['foundCityAction'];
}

export function createPlayerUnitActions(deps: PlayerActionControllerDeps): PlayerUnitActions {
  function getUnitTurnFlow(): UnitTurnFlow {
    return createUnitTurnFlow({
      uiLayer: deps.uiLayer,
      views: deps.panelViews.unitTurn,
      getState: () => deps.session.getState(),
      commit: nextState => { deps.session.commit(nextState); },
      batch: fn => deps.session.batch(fn),
      dispatchUnitAction: action => dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, { action }),
      getSelectedUnitId: () => deps.selection.getSelectedUnitId(),
      selectUnit: deps.selectionController.selectUnit,
      deselectUnit: deps.selectionController.deselectUnit,
      selectNextUnit: deps.selectionController.selectNextUnit,
      centerOn: coord => deps.renderLoop.camera.centerOn(coord),
      refreshVisibility: deps.selectionController.refreshCurrentPlayerVisibility,
      showNotification: deps.showNotification,
      setBlockingOverlay: deps.setBlockingOverlay,
      endTurn: options => { void deps.turnFlow.endTurn(options); },
      bus: deps.bus,
    });
  }

  function performWorkerAction(action: WorkerActionType): void {
    const selectedUnitId = deps.selection.getSelectedUnitId();
    if (!selectedUnitId) return;

    const result = dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: { kind: 'worker-action', unitId: selectedUnitId, action },
    });
    if (!result.ok) return;

    if (result.outcome.unitConsumed || result.outcome.workerLost || !deps.session.getState().units[selectedUnitId]) {
      deps.selectionController.deselectUnit();
    } else {
      deps.selectionController.selectUnit(selectedUnitId);
    }

    deps.showNotification(result.outcome.message ?? '', result.outcome.workerLost ? 'warning' : 'info');
  }

  // #592 MR5: preach action. Mirrors performWorkerAction's state-apply + rerender pattern,
  // but adds a non-destructive confirmation dialog when the missionary is consumed on its
  // last charge -- the deletion has already happened inside preach() by this point, so the
  // dialog is an acknowledgment, not a gate (hideCancel: true, no undo possible).
  function performPreach(unitId: string, cityId: string): void {
    const state = deps.session.getState();
    const unit = state.units[unitId];
    if (unit?.type !== 'missionary' || unit.owner !== state.currentPlayer) return;
    const result = dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: { kind: 'preach', unitId, cityId },
    });
    if (!result.ok) {
      deps.showNotification(result.message ?? 'Preach is no longer available.', 'warning');
      return;
    }

    const cityName = state.cities[cityId]?.name ?? cityId;
    const message = result.outcome.converted
      ? `${cityName} has converted to your faith!`
      : `You preached in ${cityName}.`;

    if (result.outcome.unitConsumed) {
      deps.selectionController.deselectUnit();
      // #787 phase 12 (#794): same existing-panel guard as unit-turn-flow.ts's
      // showDeleteUnitConfirmation -- both call sites share this panel/overlay id.
      if (deps.uiLayer.querySelector('#unit-delete-confirmation-panel')) return;
      type PreachAckState = 'pending' | 'settled';
      let ackState: PreachAckState = 'pending';
      const closePreachConfirmation = (): void => {
        if (ackState !== 'pending') return;
        ackState = 'settled';
        deps.uiLayer.querySelector('#unit-delete-confirmation-panel')?.remove();
        deps.setBlockingOverlay(null);
      };
      deps.setBlockingOverlay('unit-delete-confirmation');
      deps.panelViews.unitTurn.unitDeleteConfirmation(deps.uiLayer, {
        unitName: UNIT_DEFINITIONS[unit.type].name,
        title: 'Missionary Used Up',
        bodyText: `${message} That was its last charge, so the missionary is gone.`,
        confirmLabel: 'OK',
        hideCancel: true,
        tone: 'neutral',
        onConfirm: closePreachConfirmation,
        onCancel: closePreachConfirmation,
      });
    } else {
      deps.selectionController.selectUnit(unitId);
      deps.showNotification(message, result.outcome.converted ? 'success' : 'info');
    }
  }

  function ensurePlayerWarState(targetCivId: string): void {
    // #1755 (P1): a city-state's land needs the same war an attack on its city does (`confirmWarOnMinorCiv`).
    // A refusal (a vassal's overlord controls war) leaves the state at peace, and the pillage executor then
    // refuses with `not-at-war`.
    if (classifyOwner(targetCivId) === 'minor') {
      dispatchPlayerDiplomacyCommand(deps, {
        action: { kind: 'minor-civ-war-peace', minorCivId: targetCivId, atWar: true },
      });
      return;
    }
    const targetCiv = deps.session.getState().civilizations[targetCivId];
    if (!targetCiv || targetCiv.isEliminated || !isMajorCivOwner(targetCivId)) return;

    const cp = deps.session.getState().currentPlayer;
    const attackerCiv = deps.currentCiv();
    const alreadyAtWar = attackerCiv.diplomacy.atWarWith.includes(targetCivId)
      || targetCiv.diplomacy.atWarWith.includes(cp);
    if (alreadyAtWar) return;

    dispatchPlayerDiplomacyCommand(deps, {
      action: { kind: 'diplomatic-action', targetCivId, action: 'declare_war' },
    });
  }

  function restAction(): void {
    const selectedUnitId = deps.selection.getSelectedUnitId();
    if (!selectedUnitId) return;
    const unitBefore = deps.session.getState().units[selectedUnitId];
    const rest = dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: { kind: 'rest', unitId: selectedUnitId },
    });
    if (!rest.ok) {
      if (rest.message && rest.message !== rest.reason) deps.showNotification(rest.message, 'warning');
      return;
    }
    const unitType = rest.state.units[selectedUnitId]?.type ?? unitBefore?.type ?? 'warrior';
    deps.showNotification(`${UNIT_DEFINITIONS[unitType].name} is resting and will heal +15 HP next turn`, 'info');
    deps.selectionController.deselectUnit();
  }

  function executeUpgrade(unitId: string, targetType: UnitType): boolean {
    const result = dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: { kind: 'upgrade', unitId, targetType },
    });
    return result.ok;
  }

  function foundCityAction(): void {
    const selectedUnitId = deps.selection.getSelectedUnitId();
    if (!selectedUnitId) return;
    const unit = deps.session.getState().units[selectedUnitId];
    if (!unit || unit.type !== 'settler') return;

    const founded = dispatchPlayerFoundCityCommand(
      { session: deps.session, bus: deps.bus },
      { settlerId: selectedUnitId },
    );
    if (!founded.ok) {
      deps.showNotification(founded.message, 'warning');
      return;
    }

    deps.selectionController.deselectUnit();
    deps.showNotification(`${founded.cityName} has been founded!`, 'success');
    deps.audio.playCue('foundCity');
  }

  return { getUnitTurnFlow, performWorkerAction, performPreach, ensurePlayerWarState, restAction, executeUpgrade, foundCityAction };
}
