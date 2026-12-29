import { announced, published } from '@/kernel/event-bus';
import { requireIndex } from '@/kernel/record-entry';
/**
 * Player unit actions (#1243), split out of `player-action-controller.ts`: unit turn flow,
 * worker action, preach, rest, war-state guard, upgrade and found-city. Bodies verbatim.
 */
import type { UnitType } from '@/core/types/unit-type';
import type { WorkerActionType } from '@/core/types/resources';
import { createUnitTurnFlow, type UnitTurnFlow } from './unit-turn-flow';
import { applyWorkerAction } from '@/systems/worker-action-system';
import { preach, PREACH_FAILURE_MESSAGES } from '@/systems/religion-system';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { applyRestOrder } from '@/systems/unit-modifier-system';
import { classifyOwner, isMajorCivOwner } from '@/kernel/owner-kind';
import { setMinorCivWarState } from '@/systems/minor-civ-actions';
import { emitMinorCivQuestTransitions } from '@/systems/quest-chain-system';
import { declareMajorWar } from '@/systems/diplomacy-system';
import { resolveOpponentKind } from '@/systems/diplomacy-war';
import { applyOpportunisticWarPenaltyIfCrisisStruck } from '@/systems/crisis-interaction-system';
import { foundCityInState } from '@/systems/city-founding-system';
import { formatCityFoundingBlockerMessage, getCityFoundingBlockers } from '@/domain/cities';
import { applyUnitUpgradeToState } from '@/systems/unit-upgrade-system';
import { updateAndRefreshVisibility } from '@/systems/civ-vision-refresh';
import { canInspectCityForViewer, withCivilizationContactsFromVisibility } from '@/domain/visibility';
import { emitMinorCivLeagueNotices } from '@/systems/minor-civ-league-presentation';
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

    const result = applyWorkerAction(deps.session.getState(), selectedUnitId, action);
    if (!result.ok) return;

    deps.session.commit(result.state);
    for (const event of result.events) {
      if (event.type === 'improvement:started') {
        deps.bus.emit('improvement:started', event.payload);
      } else if (event.type === 'road:started') {
        deps.bus.emit('road:started', event.payload);
      } else {
        deps.bus.emit('unit:destroyed', event.payload);
      }
    }


    if (result.workerConsumed || result.workerLost || !deps.session.getState().units[selectedUnitId]) {
      deps.selectionController.deselectUnit();
    } else {
      deps.selectionController.selectUnit(selectedUnitId);
    }

    deps.showNotification(result.message, result.workerLost ? 'warning' : 'info');
  }

  // #592 MR5: preach action. Mirrors performWorkerAction's state-apply + rerender pattern,
  // but adds a non-destructive confirmation dialog when the missionary is consumed on its
  // last charge -- the deletion has already happened inside preach() by this point, so the
  // dialog is an acknowledgment, not a gate (hideCancel: true, no undo possible).
  function performPreach(unitId: string, cityId: string): void {
    const state = deps.session.getState();
    const unit = state.units[unitId];
    if (unit?.type !== 'missionary' || unit.owner !== state.currentPlayer) return;
    const result = preach(state, unitId, cityId, deps.bus);
    if (!result.ok) {
      const message = canInspectCityForViewer(state, state.currentPlayer, cityId)
        ? PREACH_FAILURE_MESSAGES[result.reason]
        : 'Preach is no longer available.';
      deps.showNotification(message, 'warning');
      return;
    }

    deps.session.commit(result.state);

    const cityName = state.cities[cityId]?.name ?? cityId;
    const message = result.converted
      ? `${cityName} has converted to your faith!`
      : `You preached in ${cityName}.`;

    if (result.unitConsumed) {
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
      deps.showNotification(message, result.converted ? 'success' : 'info');
    }
  }

  function ensurePlayerWarState(targetCivId: string): void {
    // #1755 (P1): a city-state's land needs the same war an attack on its city does (`confirmWarOnMinorCiv`).
    // A refusal (a vassal's overlord controls war) leaves the state at peace, and the pillage executor then
    // refuses with `not-at-war`.
    if (classifyOwner(targetCivId) === 'minor') {
      const war = announced(deps.bus, setMinorCivWarState(deps.session.getState(), deps.session.getState().currentPlayer, targetCivId, true));
      if (!war.ok) return;
      deps.session.commit(war.state);
      emitMinorCivQuestTransitions(deps.bus, war.transitions);
      return;
    }
    const targetCiv = deps.session.getState().civilizations[targetCivId];
    if (!targetCiv || targetCiv.isEliminated || !isMajorCivOwner(targetCivId)) return;

    const cp = deps.session.getState().currentPlayer;
    const attackerCiv = deps.currentCiv();
    const alreadyAtWar = attackerCiv.diplomacy.atWarWith.includes(targetCivId)
      || targetCiv.diplomacy.atWarWith.includes(cp);
    if (alreadyAtWar) return;

    const before = deps.session.getState();
    const declared = published(deps.bus, declareMajorWar(before, cp, targetCivId));
    if (declared === before) return;
    // Publish before the primary notification, whose reason reads current relationships.
    deps.session.commit(declared);
    deps.bus.emit('diplomacy:war-declared', { attackerId: cp, defenderId: targetCivId, opponentKind: resolveOpponentKind(targetCivId) });
    const after = published(deps.bus, applyOpportunisticWarPenaltyIfCrisisStruck(deps.session.getState(), cp, targetCivId));
    deps.session.commit(after);
    emitMinorCivLeagueNotices(before, after, deps.bus);
  }

  function restAction(): void {
    const selectedUnitId = deps.selection.getSelectedUnitId();
    if (!selectedUnitId) return;
    const rest = applyRestOrder(deps.session.getState(), selectedUnitId);
    if (!rest.ok) {
      if (rest.reason) deps.showNotification(rest.reason, 'warning');
      return;
    }
    deps.session.commit(rest.state);
    deps.showNotification(`${UNIT_DEFINITIONS[rest.unit.type].name} is resting and will heal +15 HP next turn`, 'info');
    deps.selectionController.deselectUnit();
  }

  function executeUpgrade(unitId: string, targetType: UnitType): boolean {
    const result = applyUnitUpgradeToState(deps.session.getState(), unitId, targetType);
    if (!result.upgraded) return false;
    deps.session.commit(result.state);
    return true;
  }

  function foundCityAction(): void {
    const selectedUnitId = deps.selection.getSelectedUnitId();
    if (!selectedUnitId) return;
    const unit = deps.session.getState().units[selectedUnitId];
    if (!unit || unit.type !== 'settler') return;

    const blockers = getCityFoundingBlockers(deps.session.getState(), unit.position);
    if (blockers.length > 0) {
      deps.showNotification(formatCityFoundingBlockerMessage(blockers), 'warning');
      return;
    }

    let result;
    try {
      result = foundCityInState(deps.session.getState(), selectedUnitId, deps.bus);
    } catch (error) {
      deps.showNotification(
        error instanceof Error ? error.message : 'City cannot be founded here.',
        'warning',
      );
      return;
    }
    // One publication, after the new city's visibility is recomputed.
    deps.session.batch(() => {
      deps.session.commit(result.state);

      deps.selectionController.deselectUnit();
      const foundedCity = requireIndex(deps.session.getState().cities, result.cityId);
      deps.showNotification(`${foundedCity.name} has been founded!`, 'success');
      deps.audio.playCue('foundCity');

      // Update visibility
      deps.session.commit(updateAndRefreshVisibility(deps.session.getState(), deps.session.getState().currentPlayer));
      const synced = withCivilizationContactsFromVisibility(deps.session.getState(), deps.session.getState().currentPlayer);
      if (synced.state !== deps.session.getState()) deps.session.commit(synced.state);
      for (const contact of synced.contacts) {
        deps.bus.emit('civilization:first-contact', contact);
      }
    });
  }

  return { getUnitTurnFlow, performWorkerAction, performPreach, ensurePlayerWarState, restAction, executeUpgrade, foundCityAction };
}
