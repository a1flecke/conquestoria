/**
 * Selection automation (#1243), split out of `selection-controller.ts`.
 *
 * Auto-explore start/cancel, journey cancel, and the unit context menu. These
 * are the "delegate a unit's movement" surface; they reach selection through the
 * `SelectionCore` handle so the slice never imports the selection core module.
 *
 * No behaviour change: same commits, same panels, same copy.
 */
import { engineMovementCommandPort } from '@/engine/commands';
import { applyAutoExploreOrder } from '@/domain/units';
import { publish } from '@/kernel/event-bus';
import type { SelectionCommonDeps, SelectionCore } from './selection-shared';
import { withUnit } from '@/domain/civs';

export interface SelectionAutomationSlice {
  startAutoExplore(unitId: string): void;
  cancelAutoExplore(unitId: string): void;
  cancelJourney(unitId: string): void;
  openUnitContextMenu(unitId: string): void;
}

export function createSelectionAutomationSlice(
  deps: SelectionCommonDeps,
  core: SelectionCore,
): SelectionAutomationSlice {
  function startAutoExplore(unitId: string): void {
    const unit = deps.session.getState().units[unitId];
    if (!unit || unit.owner !== deps.session.getState().currentPlayer) return;

    const withAutomation = {
      ...unit,
      automation: {
        mode: 'auto-explore' as const,
        startedTurn: deps.session.getState().turn,
        lastTargets: unit.automation?.mode === 'auto-explore' ? unit.automation.lastTargets : [],
      },
    };
    deps.session.commit(withUnit(deps.session.getState(), withAutomation));

    if (withAutomation.movementPointsLeft > 0 && !withAutomation.hasActed) {
      const armed = deps.session.getState();
      const explored = applyAutoExploreOrder(armed, unitId, {
        movementPort: engineMovementCommandPort,
      });
      if (explored) {
        if (explored.ok) publish(deps.bus, explored.events);
        if (explored.state !== armed) {
          deps.session.commit(explored.state);
        }
      }
    }

    core.selectUnit(unitId);
  }

  function cancelAutoExplore(unitId: string): void {
    const state = deps.session.getState();
    const unit = state.units[unitId];
    if (!unit || unit.owner !== state.currentPlayer || unit.automation?.mode !== 'auto-explore') return;
    const { automation: _removed, ...withoutAutomation } = unit;
    deps.session.commit(withUnit(state, withoutAutomation));
    if (deps.selection.getSelectedUnitId() === unitId) {
      core.selectUnit(unitId);
    }
  }

  function cancelJourney(unitId: string): void {
    const state = deps.session.getState();
    const unit = state.units[unitId];
    if (!unit || unit.owner !== state.currentPlayer || unit.automation?.mode !== 'journey') return;
    deps.session.commit(withUnit(state, { ...unit, automation: undefined }));
    deps.renderLoop.setJourneyPath(null);
    if (deps.selection.getSelectedUnitId() === unitId) {
      core.selectUnit(unitId);
    }
  }

  function openUnitContextMenu(unitId: string): void {
    const state = deps.session.getState();
    const unit = state.units[unitId];
    if (!unit || unit.owner !== state.currentPlayer) return;
    const panel = deps.getInfoPanel();
    if (!panel) return;

    deps.panelViews.unitSelection.contextMenu(panel, state, { unitId }, {
      onStartAutoExplore: id => startAutoExplore(id),
      onCancelAutoExplore: id => cancelAutoExplore(id),
    }, deps.host);
  }

  return { startAutoExplore, cancelAutoExplore, cancelJourney, openUnitContextMenu };
}
