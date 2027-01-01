import { requireIndex } from '@/kernel/record-entry';
/**
 * Owns unit selection: `selectUnit`, `deselectUnit`, `selectNextUnit`, and the
 * animated-move lifecycle around a selected unit (#787 phase 8c).
 *
 * #1243 split this by player use case, following the #1242 pattern. This file is
 * the selection core plus the thin composite that keeps the public
 * `SelectionController` interface:
 *   - `selection-unit-commands.ts` — the `renderSelectedUnitInfo` callback set
 *   - `selection-automation.ts`    — auto-explore / journey / context menu
 *   - `selection-visibility.ts`    — `refreshCurrentPlayerVisibility`
 *   - `selection-shared.ts`        — shared deps vocabulary + `SelectionCore` handle
 *
 * Slices reach the core through the `SelectionCore` handle the composite fills,
 * so no slice imports a peer. `getInfoPanel` exists so no controller calls
 * `document.getElementById` itself (the port-purity test bans that here).
 */
import type { HexCoord } from '@/kernel/hex';
import { type ExecuteUnitMoveResult, findPath, getDeniedTerritoryOwners, getUnmovedUnits } from '@/domain/units';
import { explainMovementFailureForViewer } from '@/application/view-models/unit-movement-explainer';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { buildSelectedUnitHighlights, getNearestMoveDestination } from '@/application/map-intents/selected-unit-highlights';
import { createSelectionAutomationSlice } from './selection-automation';
import { createSelectionVisibilitySlice } from './selection-visibility';
import { renderUnitInfoWithCommands } from './selection-unit-commands';
import { executeBoardTransport } from './selection-commands-transport';
import type { SelectionCommonDeps, SelectionCore } from './selection-shared';
import { dispatchPlayerUnitActionCommand } from './command-unit-action-dispatch';

export type { SelectionControllerRenderer } from './selection-shared';
export type SelectionControllerDeps = SelectionCommonDeps;

export interface SelectionController {
  selectUnit(unitId: string, opts?: { pendingUnloadUnitName?: string; suppressSelectionSfx?: boolean }): void;
  deselectUnit(): void;
  isUnitAnimationLocked(unitId: string | null): boolean;
  animateMovedUnit(unitId: string, path: HexCoord[]): void;
  executeAnimatedUnitMove(unitId: string, move: () => ExecuteUnitMoveResult): ExecuteUnitMoveResult;
  boardTransport(unitId: string, transportId: string): void;
  startAutoExplore(unitId: string): void;
  cancelAutoExplore(unitId: string): void;
  cancelJourney(unitId: string): void;
  openUnitContextMenu(unitId: string): void;
  selectNextUnit(): void;
  scheduleSelectNextUnit(delayMs?: number): void;
  refreshSelectedUnitAfterCombat(): void;
  refreshCurrentPlayerVisibility(): void;
}

// #1039: how long the unit slide is given to play before focus settles on the
// next actionable unit. A plain timer, not the animation's completion callback
// (which is unreliable). Matches the post-combat `selectNextUnit` delay.
const MOVE_FOCUS_SETTLE_MS = 400;


export function createSelectionController(deps: SelectionControllerDeps): SelectionController {
  const { session, selection, renderLoop, ceremonies } = deps;
  type PendingFocusTask =
    | {
        readonly kind: 'move-settle';
        readonly timer: ReturnType<typeof setTimeout>;
        readonly unitId: string;
        readonly turn: number;
        readonly viewerId: string;
        readonly playthroughId: string | undefined;
        readonly mode: 'guided' | 'standard';
      }
    | {
        readonly kind: 'select-next-unit';
        readonly timer: ReturnType<typeof setTimeout>;
        readonly turn: number;
        readonly viewerId: string;
        readonly playthroughId: string | undefined;
      };

  let guidedMoveTarget: {
    readonly unitId: string;
    readonly turn: number;
    readonly viewerId: string;
    readonly playthroughId: string | undefined;
  } | null = null;
  let pendingFocusTask: PendingFocusTask | null = null;

  function cancelPendingFocusTask(): void {
    if (!pendingFocusTask) return;
    clearTimeout(pendingFocusTask.timer);
    pendingFocusTask = null;
  }

  // Filled below once the slices exist; slices only call it from event handlers,
  // never during construction.
  const core: SelectionCore = {
    selectUnit: (id, opts) => selectUnit(id, opts),
    deselectUnit: () => deselectUnit(),
    startAutoExplore: id => automation.startAutoExplore(id),
    cancelAutoExplore: id => automation.cancelAutoExplore(id),
    cancelJourney: id => automation.cancelJourney(id),
    selectNextUnit: () => selectNextUnit(),
    isUnitAnimationLocked: id => isUnitAnimationLocked(id),
    animateMovedUnit: (id, path) => animateMovedUnit(id, path),
    executeAnimatedUnitMove: (id, move) => executeAnimatedUnitMove(id, move),
    refreshSelectedUnitAfterCombat: () => refreshSelectedUnitAfterCombat(),
    openUnitContextMenu: id => automation.openUnitContextMenu(id),
    refreshCurrentPlayerVisibility: () => visibility.refreshCurrentPlayerVisibility(),
  };

  function selectUnit(
    unitId: string,
    opts?: {
      pendingUnloadUnitName?: string;
      suppressSelectionSfx?: boolean;
    },
  ): void {
    if (renderLoop.hasMovingUnit(unitId)) {
      deps.showNotification('Unit is moving.', 'info');
      return;
    }
    const state = session.getState();
    const unit = state.units[unitId];
    if (!unit || unit.owner !== state.currentPlayer) return;
    cancelPendingFocusTask();
    guidedMoveTarget = null;
    selection.setSelectedUnitId(unitId);
    renderLoop.setSelectedUnitId(unitId);

    const highlightResult = buildSelectedUnitHighlights(state, unitId);
    selection.setWaterRecovery(highlightResult.waterRecovery);
    if (session.getState().units[unitId]?.committedToRouteId) {
      // Committed caravans cannot move or attack — keep highlights empty
      selection.setRanges([], []);
      deps.clearUnloadState();
    } else {
      selection.setRanges(highlightResult.movementRange, highlightResult.attackTargets.map(target => target.coord));
    }
    renderLoop.setHighlights(highlightResult.highlights);

    // Update journey path overlay
    if (unit.automation?.mode === 'journey') {
      const domain = UNIT_DEFINITIONS[unit.type].domain ?? 'land';
      const completedTechs = session.getState().civilizations[unit.owner]?.techState.completed ?? [];
      const path = findPath(unit.position, unit.automation.destination, session.getState().map, domain, { unit, completedTechs, deniedOwnerIds: getDeniedTerritoryOwners(session.getState(), unit) });
      renderLoop.setJourneyPath(path);
    } else {
      renderLoop.setJourneyPath(null);
    }

    // Show unit info panel
    const panel = deps.getInfoPanel();
    if (panel) {
      const pendingIntent = selection.getPendingIntent();
      const canGuideMovement = !unit.transportId && pendingIntent.kind === 'none'
        && getNearestMoveDestination(state.map, unit.position, highlightResult.highlights) !== undefined;
      renderUnitInfoWithCommands(deps, core, {
        panel,
        unitId,
        pendingUnloadUnitName: opts?.pendingUnloadUnitName,
        highlightResult,
        pendingIntent,
        onFocusMove: canGuideMovement ? () => focusMove(unitId) : undefined,
      });
    }

    if (!opts?.suppressSelectionSfx) deps.audio.playCue('select');
  }

  function focusMove(unitId: string): boolean {
    const state = session.getState();
    const unit = state.units[unitId];
    if (!unit || unit.owner !== state.currentPlayer || selection.getSelectedUnitId() !== unitId
      || selection.getPendingIntent().kind !== 'none' || renderLoop.hasMovingUnit(unitId)) return false;

    const { highlights } = buildSelectedUnitHighlights(state, unitId);
    const nearest = getNearestMoveDestination(state.map, unit.position, highlights);
    if (!nearest) return false;

    const hudHeight = Number.parseFloat(deps.uiLayer.style.getPropertyValue('--hud-height')) || 0;
    renderLoop.frameMovement(unit.position, nearest, hudHeight);
    guidedMoveTarget = {
      unitId,
      turn: state.turn,
      viewerId: state.currentPlayer,
      playthroughId: state.playthroughId,
    };
    deps.focusMap();
    return true;
  }

  function deselectUnit(): void {
    // Clears the selection, both ranges, and any pending air mission, journey, or
    // unload. A pending city-capture choice deliberately survives — see the
    // `SelectionStore.clear()` contract.
    cancelPendingFocusTask();
    guidedMoveTarget = null;
    selection.clear();
    renderLoop.setSelectedUnitId(null);
    renderLoop.clearHighlights();
    renderLoop.setJourneyPath(null);
    const panel = deps.getInfoPanel();
    if (panel) {
      panel.style.display = 'none';
      panel.replaceChildren();
    }
  }

  function isUnitAnimationLocked(unitId: string | null): boolean {
    return Boolean(unitId && renderLoop.hasMovingUnit(unitId));
  }

  function animateMovedUnit(
    unitId: string, path: HexCoord[], revealedTiles?: readonly HexCoord[], onSettled?: () => void,
  ): boolean {
    const movedUnit = session.getState().units[unitId];
    if (!movedUnit || path.length < 2) return false;
    selection.setRanges([], []);
    deps.clearUnloadState();
    renderLoop.clearHighlights();
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      ceremonies.endAction();
      onSettled?.();
    };
    renderLoop.animateUnitMove({ ...movedUnit, position: requireIndex(path, 0) }, path, finish, revealedTiles);
    return true;
  }

  // #1039: after a player move settles, focus jumps to the next actionable own
  // unit if the mover is spent, otherwise the mover's panel is refreshed. This
  // is scheduled on a plain timer by executeAnimatedUnitMove — never off the
  // movement-animation completion callback, which can be dropped for a move into
  // an unexplored tile, a reduced-motion / degenerate-path move, or a frame the
  // render loop skips, stranding focus on the 0-move unit.
  function settleFocusAfterMove(unitId: string): void {
    const unit = session.getState().units[unitId];
    if (!unit || unit.owner !== session.getState().currentPlayer) return;
    if ((unit.movementPointsLeft) <= 0) {
      selectNextUnit();
    } else if (selection.getSelectedUnitId() === unitId) {
      selectUnit(unitId);
    }
  }

  function executeAnimatedUnitMove(unitId: string, move: () => ExecuteUnitMoveResult): ExecuteUnitMoveResult {
    const movingUnit = session.getState().units[unitId];
    // #2460 (M2.1): repeated stale input while this unit is already animating
    // neither charges movement again nor schedules a second animation.
    if (renderLoop.hasMovingUnit(unitId)) {
      const origin = movingUnit ? { q: movingUnit.position.q, r: movingUnit.position.r } : { q: 0, r: 0 };
      return {
        ok: false,
        from: origin,
        to: origin,
        path: [],
        reason: 'already-acted',
        message: 'Unit is already moving.',
        revealedTiles: [],
        discoveredWonders: [],
      };
    }
    ceremonies.beginDeferredAction();
    try {
      const moveResult = move();
      if (!moveResult.ok) {
        if (guidedMoveTarget?.unitId === unitId) guidedMoveTarget = null;
        ceremonies.endAction();
        // #1002: never echo the omniscient resolver's message — explain the refusal only from
        // what the unit owner has earned (same rule as the tap preview).
        deps.showNotification(explainMovementFailureForViewer(session.getState(), unitId, moveResult), 'warning');
        deps.audio.playCue('error');
        return moveResult;
      }
      if (moveResult.stopReason === 'zone-of-control') {
        deps.showNotification('Stopped — enemy nearby', 'info');
      }
      // Clear journey automation when the player manually moves a unit.
      if (movingUnit?.automation?.mode === 'journey') {
        const movedUnit = session.getState().units[unitId];
        if (movedUnit) {
          dispatchPlayerUnitActionCommand({ session, bus: deps.bus }, {
            action: { kind: 'set-automation', unitId, automation: { mode: 'none' } },
          });
        }
        renderLoop.setJourneyPath(null);
      }
      cancelPendingFocusTask();
      const stateAtMove = session.getState();
      const guidedMove = guidedMoveTarget !== null
        && guidedMoveTarget.unitId === unitId
        && guidedMoveTarget.turn === stateAtMove.turn
        && guidedMoveTarget.viewerId === stateAtMove.currentPlayer
        && guidedMoveTarget.playthroughId === stateAtMove.playthroughId;
      guidedMoveTarget = null;
      if (guidedMove) {
        let activePending: Extract<PendingFocusTask, { kind: 'move-settle' }> | null = null;
        const refreshMover = () => {
          if (!activePending || pendingFocusTask !== activePending || renderLoop.hasMovingUnit(unitId)) return;
          cancelPendingFocusTask();
          const current = session.getState();
          if (
            current.turn !== stateAtMove.turn
            || current.currentPlayer !== stateAtMove.currentPlayer
            || current.playthroughId !== stateAtMove.playthroughId
          ) return;
          if (selection.getSelectedUnitId() === unitId) selectUnit(unitId, { suppressSelectionSfx: true });
        };
        // A guided move can span multiple hexes. Refresh when the last slide
        // ends, with the usual timer as a fallback if no animation ran.
        const timer = setTimeout(refreshMover, MOVE_FOCUS_SETTLE_MS);
        activePending = {
          kind: 'move-settle',
          timer,
          unitId,
          turn: stateAtMove.turn,
          viewerId: stateAtMove.currentPlayer,
          playthroughId: stateAtMove.playthroughId,
          mode: 'guided',
        };
        pendingFocusTask = activePending;
        if (!animateMovedUnit(unitId, moveResult.path, moveResult.revealedTiles, refreshMover)) {
          ceremonies.endAction();
          refreshMover();
        }
      } else {
        if (!animateMovedUnit(unitId, moveResult.path, moveResult.revealedTiles)) {
          ceremonies.endAction();
        }
        const timer = setTimeout(() => {
          if (pendingFocusTask?.kind !== 'move-settle' || pendingFocusTask.timer !== timer) return;
          pendingFocusTask = null;
          const current = session.getState();
          if (
            current.turn !== stateAtMove.turn
            || current.currentPlayer !== stateAtMove.currentPlayer
            || current.playthroughId !== stateAtMove.playthroughId
          ) return;
          settleFocusAfterMove(unitId);
        }, MOVE_FOCUS_SETTLE_MS);
        pendingFocusTask = {
          kind: 'move-settle',
          timer,
          unitId,
          turn: stateAtMove.turn,
          viewerId: stateAtMove.currentPlayer,
          playthroughId: stateAtMove.playthroughId,
          mode: 'standard',
        };
      }
      return moveResult;
    } catch (error) {
      ceremonies.endAction();
      throw error;
    }
  }

  function selectNextUnit(): void {
    cancelPendingFocusTask();
    const unmoved = getUnmovedUnits(session.getState().units, session.getState().currentPlayer);
    if (unmoved.length === 0) {
      // All units have moved — silently deselect
      deselectUnit();
      return;
    }
    const available = unmoved.filter(u => !renderLoop.hasMovingUnit(u.id));
    if (available.length === 0) return;
    // Skip current unit if it's in the list
    const filtered = available.filter(u => u.id !== selection.getSelectedUnitId());
    const next = filtered.length > 0 ? requireIndex(filtered, 0) : requireIndex(available, 0);
    selectUnit(next.id);
    renderLoop.camera.centerOn(next.position);
  }

  function scheduleSelectNextUnit(delayMs = MOVE_FOCUS_SETTLE_MS): void {
    cancelPendingFocusTask();
    const stateAtSchedule = session.getState();
    const timer = setTimeout(() => {
      if (pendingFocusTask?.kind !== 'select-next-unit' || pendingFocusTask.timer !== timer) return;
      pendingFocusTask = null;
      const current = session.getState();
      if (
        current.turn !== stateAtSchedule.turn
        || current.currentPlayer !== stateAtSchedule.currentPlayer
        || current.playthroughId !== stateAtSchedule.playthroughId
      ) return;
      selectNextUnit();
    }, delayMs);
    pendingFocusTask = {
      kind: 'select-next-unit',
      timer,
      turn: stateAtSchedule.turn,
      viewerId: stateAtSchedule.currentPlayer,
      playthroughId: stateAtSchedule.playthroughId,
    };
  }

  function refreshSelectedUnitAfterCombat(): void {
    const selectedUnitId = selection.getSelectedUnitId();
    if (!selectedUnitId) return;
    const selectedUnit = session.getState().units[selectedUnitId];
    if (!selectedUnit || selectedUnit.owner !== session.getState().currentPlayer) {
      deselectUnit();
      return;
    }
    selectUnit(selectedUnitId, { suppressSelectionSfx: true });
  }

  const automation = createSelectionAutomationSlice(deps, core);
  const visibility = createSelectionVisibilitySlice(deps);

  return {
    selectUnit,
    deselectUnit,
    isUnitAnimationLocked,
    animateMovedUnit,
    executeAnimatedUnitMove,
    boardTransport: (unitId, transportId) => executeBoardTransport(deps, core, unitId, transportId),
    startAutoExplore: automation.startAutoExplore,
    cancelAutoExplore: automation.cancelAutoExplore,
    cancelJourney: automation.cancelJourney,
    openUnitContextMenu: automation.openUnitContextMenu,
    selectNextUnit,
    scheduleSelectNextUnit,
    refreshSelectedUnitAfterCombat,
    refreshCurrentPlayerVisibility: visibility.refreshCurrentPlayerVisibility,
  };
}
