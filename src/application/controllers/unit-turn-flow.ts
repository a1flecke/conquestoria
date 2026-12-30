import type { EventBus } from '@/kernel/event-bus';
import type { GameState, HexCoord } from '@/core/types';
import { getCivilizationLiveness } from '@/domain/civs';
import { dispatchEngineUnitAction, type UnitCommandAction } from '@/engine/commands';
import { getUnmovedUnitsForEndTurn, removePlayerUnitFromState } from '@/systems/unit-lifecycle-system';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getEffectiveGoldPerTurn, getRouteTechGoldBonus } from '@/systems/trade-route-economy';
import type { UnitTurnPanelViews } from '@/application/panel-views-port';
import type { PlayerUnitActionDispatchResult } from './command-unit-action-dispatch';

export interface UnitTurnFlowDeps {
  uiLayer: HTMLElement;
  /** The two decision modals (#2056 B4): the UI adapter's, handed in. */
  views: UnitTurnPanelViews;
  getState: () => GameState;
  /** Publishing write (`GameSession.commit`): renderer, HUD and panels refresh (#1015). */
  commit: (state: GameState) => void;
  /** `GameSession.batch`: coalesce several writes into one publication. */
  batch: <T>(fn: () => T) => T;
  dispatchUnitAction?: (action: UnitCommandAction) => PlayerUnitActionDispatchResult;
  getSelectedUnitId: () => string | null;
  selectUnit: (unitId: string) => void;
  deselectUnit: () => void;
  selectNextUnit: () => void;
  centerOn: (coord: HexCoord) => void;
  refreshVisibility: () => void;
  showNotification: (message: string, type: 'info' | 'success' | 'warning') => void;
  setBlockingOverlay: (id: string | null) => void;
  endTurn: (options: { allowUnmovedUnits?: boolean }) => void;
  bus?: EventBus;
}

export interface UnitTurnFlow {
  skipUnitAction(unitId: string): void;
  showDeleteUnitConfirmation(unitId: string): void;
  showEndTurnUnitWarningIfNeeded(): boolean;
}

export function createUnitTurnFlow(deps: UnitTurnFlowDeps): UnitTurnFlow {
  const closeUnitDeleteConfirmation = (): void => {
    deps.uiLayer.querySelector('#unit-delete-confirmation-panel')?.remove();
    deps.setBlockingOverlay(null);
  };

  const closeEndTurnWarningPanel = (): void => {
    deps.uiLayer.querySelector('#end-turn-warning-panel')?.remove();
    deps.setBlockingOverlay(null);
  };

  const skipUnitAction = (unitId: string): void => {
    const state = deps.getState();
    const unit = state.units[unitId];
    if (!unit || unit.owner !== state.currentPlayer) return;

    if (deps.dispatchUnitAction) {
      const dispatched = deps.dispatchUnitAction({ kind: 'skip', unitId });
      if (!dispatched.ok) return;
    } else {
      const dispatched = dispatchEngineUnitAction(state, {
        actor: { kind: 'human', civId: state.currentPlayer },
        action: { kind: 'skip', unitId },
        bus: deps.bus,
      });
      if (!dispatched.ok) return;
      deps.commit(dispatched.state);
    }
    deps.showNotification(`${UNIT_DEFINITIONS[unit.type].name} will hold position this turn.`, 'info');

    if (deps.getSelectedUnitId() === unitId) {
      deps.selectNextUnit();
    }
  };

  const showDeleteUnitConfirmation = (unitId: string): void => {
    const state = deps.getState();
    const unit = state.units[unitId];
    if (!unit || unit.owner !== state.currentPlayer) return;
    // #787 phase 12 (#794): don't push a second 'unit-delete-confirmation'
    // blocker onto an already-open panel -- not reachable via the live UI
    // today (the panel physically covers its own trigger), but matches the
    // existing-panel guard showRequiredChoicesIfNeeded/showReligionBoonIfNeeded
    // already use, and costs nothing to keep consistent against a future
    // caller that isn't DOM-gated the same way.
    if (deps.uiLayer.querySelector('#unit-delete-confirmation-panel')) return;

    // Build caravan-aware confirmation details
    let displayName = UNIT_DEFINITIONS[unit.type].name;
    let bodyText: string | undefined;
    const committedRouteId = unit.committedToRouteId;
    if (unit.type === 'caravan' && committedRouteId) {
      const route = state.marketplace?.tradeRoutes.find(r => r.id === committedRouteId);
      if (route) {
        const fromName = state.cities[route.fromCityId]?.name ?? route.fromCityId;
        const toName = state.cities[route.toCityId]?.name ?? route.toCityId;
        const goldLoss = getEffectiveGoldPerTurn(route, getRouteTechGoldBonus(state, route));
        displayName = `Caravan (${fromName} → ${toName})`;
        bodyText = `Disbanding this Caravan will end your ${fromName} → ${toName} trade route (-${goldLoss.toFixed(1)} gold/turn). Continue?`;
      }
    }
    const preview = removePlayerUnitFromState(state, state.currentPlayer, unitId);
    const before = getCivilizationLiveness(state, state.currentPlayer);
    const after = getCivilizationLiveness(preview, state.currentPlayer);
    // #1014: removal cascades (a transport takes its cargo, a carrier its air wing). Say so, or the
    // player disbands one unit and silently loses several. Elimination has its own, stronger text.
    const alsoRemoved = Object.values(state.units)
      .filter(candidate => candidate.id !== unitId && candidate.owner === state.currentPlayer && !preview.units[candidate.id])
      .sort((a, b) => a.id.localeCompare(b.id));
    if (before.living && !after.living) {
      const carriesFinalSettler = Object.values(state.units).some(candidate =>
        candidate.owner === state.currentPlayer
        && candidate.type === 'settler'
        && Number.isFinite(candidate.health)
        && candidate.health > 0
        && candidate.transportId === unitId,
      );
      const consequence = carriesFinalSettler
        ? 'This ship carries your last city-founding settler. Removing it will end your civilization and its remaining units will stand down.'
        : 'This is your last city-founding settler. Removing it will end your civilization and its remaining units will stand down.';
      bodyText = bodyText ? `${bodyText}\n\n${consequence}` : consequence;
    } else if (alsoRemoved.length > 0) {
      const names = alsoRemoved.map(candidate => UNIT_DEFINITIONS[candidate.type].name).join(', ');
      const cascade = `This will also remove ${alsoRemoved.length} other unit${alsoRemoved.length === 1 ? '' : 's'} it carries or hosts: ${names}.`;
      bodyText = bodyText ? `${bodyText}\n\n${cascade}` : cascade;
    }

    type ModalDecisionState = 'active' | 'resolved';
    let deleteDecision: ModalDecisionState = 'active';
    const isSameTurnContext = (live: GameState): boolean =>
      live.currentPlayer === state.currentPlayer
      && live.turn === state.turn
      && live.playthroughId === state.playthroughId;
    deps.setBlockingOverlay('unit-delete-confirmation');
    try {
      deps.views.unitDeleteConfirmation(deps.uiLayer, {
        unitName: displayName,
        bodyText,
        onConfirm: () => {
          if (deleteDecision !== 'active') return;
          deleteDecision = 'resolved';
          closeUnitDeleteConfirmation();
          const current = deps.getState();
          if (!isSameTurnContext(current)) return;
          const currentUnit = current.units[unitId];
          if (!currentUnit || currentUnit.owner !== current.currentPlayer) return;
          const deletedName = UNIT_DEFINITIONS[currentUnit.type].name;
          // One publication, after visibility is recomputed for the smaller roster.
          deps.batch(() => {
            // #1198 + #2467: disband goes through `unit:action` (`disband`), which cascades
            // removal, reconciles liveness, and refreshes visibility atomically.
            if (deps.dispatchUnitAction) {
              deps.dispatchUnitAction({ kind: 'disband', unitId });
            } else {
              const live = deps.getState();
              const dispatched = dispatchEngineUnitAction(live, {
                actor: { kind: 'human', civId: live.currentPlayer },
                action: { kind: 'disband', unitId },
                bus: deps.bus,
              });
              if (dispatched.ok) deps.commit(dispatched.state);
            }
            if (deps.getSelectedUnitId() === unitId) {
              deps.deselectUnit();
            }
            deps.refreshVisibility();
          });
          deps.showNotification(`${deletedName} deleted.`, 'warning');
          deps.selectNextUnit();
        },
        onCancel: () => {
          if (deleteDecision !== 'active') return;
          deleteDecision = 'resolved';
          closeUnitDeleteConfirmation();
          const current = deps.getState();
          if (isSameTurnContext(current) && current.units[unitId]?.owner === current.currentPlayer) {
            deps.selectUnit(unitId);
          }
        },
      });
    } catch (error) {
      deps.setBlockingOverlay(null);
      throw error;
    }
  };

  const showEndTurnUnitWarningIfNeeded = (): boolean => {
    const state = deps.getState();
    const unmovedUnits = getUnmovedUnitsForEndTurn(state, state.currentPlayer);
    if (unmovedUnits.length === 0) {
      return false;
    }
    // #787 phase 12 (#794): same existing-panel guard as showDeleteUnitConfirmation above.
    if (deps.uiLayer.querySelector('#end-turn-warning-panel')) return true;

    type ModalDecisionState = 'active' | 'resolved';
    let warningDecision: ModalDecisionState = 'active';
    const isSameTurnContext = (live: GameState): boolean =>
      live.currentPlayer === state.currentPlayer
      && live.turn === state.turn
      && live.playthroughId === state.playthroughId;
    deps.setBlockingOverlay('end-turn-warning');
    try {
      deps.views.endTurnWarning(deps.uiLayer, {
        unmovedUnits: unmovedUnits.map(unit => ({
          unitId: unit.id,
          label: UNIT_DEFINITIONS[unit.type].name,
          positionLabel: `${unit.position.q}, ${unit.position.r}`,
          health: unit.health,
        })),
        onGoToUnit: unitId => {
          if (warningDecision !== 'active') return;
          warningDecision = 'resolved';
          closeEndTurnWarningPanel();
          const current = deps.getState();
          if (!isSameTurnContext(current)) return;
          const target = getUnmovedUnitsForEndTurn(current, current.currentPlayer).find(unit => unit.id === unitId);
          if (!target) return;
          deps.selectUnit(unitId);
          deps.centerOn(target.position);
        },
        onEndTurnAnyway: () => {
          if (warningDecision !== 'active') return;
          warningDecision = 'resolved';
          closeEndTurnWarningPanel();
          if (!isSameTurnContext(deps.getState())) return;
          deps.endTurn({ allowUnmovedUnits: true });
        },
        onCancel: () => {
          if (warningDecision !== 'active') return;
          warningDecision = 'resolved';
          closeEndTurnWarningPanel();
        },
      });
    } catch (error) {
      deps.setBlockingOverlay(null);
      throw error;
    }

    return true;
  };

  return {
    skipUnitAction,
    showDeleteUnitConfirmation,
    showEndTurnUnitWarningIfNeeded,
  };
}
