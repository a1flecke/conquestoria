/**
 * Selection automation (#1243), split out of `selection-controller.ts`.
 *
 * Auto-explore start/cancel, journey cancel, and the unit context menu. These
 * are the "delegate a unit's movement" surface; they reach selection through the
 * `SelectionCore` handle so the slice never imports the selection core module.
 *
 * No behaviour change: same commits, same panels, same copy.
 */
import { dispatchPlayerUnitActionCommand } from './command-unit-action-dispatch';
import type { SelectionCommonDeps, SelectionCore } from './selection-shared';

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

    dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: {
        kind: 'set-automation',
        unitId,
        automation: { mode: 'auto-explore', executeImmediately: true },
      },
    });

    core.selectUnit(unitId);
  }

  function cancelAutoExplore(unitId: string): void {
    const state = deps.session.getState();
    const unit = state.units[unitId];
    if (!unit || unit.owner !== state.currentPlayer || unit.automation?.mode !== 'auto-explore') return;
    dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: { kind: 'set-automation', unitId, automation: { mode: 'none' } },
    });
    if (deps.selection.getSelectedUnitId() === unitId) {
      core.selectUnit(unitId);
    }
  }

  function cancelJourney(unitId: string): void {
    const state = deps.session.getState();
    const unit = state.units[unitId];
    if (!unit || unit.owner !== state.currentPlayer || unit.automation?.mode !== 'journey') return;
    dispatchPlayerUnitActionCommand({ session: deps.session, bus: deps.bus }, {
      action: { kind: 'set-automation', unitId, automation: { mode: 'none' } },
    });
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
