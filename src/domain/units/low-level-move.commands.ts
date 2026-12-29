import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { HexCoord } from '@/kernel/hex';
import { getZoneOfControlAt } from './zone-of-control.queries';

/**
 * The LOW-LEVEL position movers (#1025 / #1010) -- a guarded primitive, not an
 * API. They change a unit's position and movement points with NO legality check
 * (no terrain, blocker, territorial-access or ZoC-from-the-path validation), so
 * ordinary movement must go through `resolveUnitMoveIntent` /
 * `executeValidatedUnitMove` (`movement.commands.ts`), which is the only
 * module that calls them.
 *
 * Reachability is structural, not conventional:
 *  - `architecture/module-rules.mjs` lets only the executor import this file; the context index
 *    re-exports `moveUnitWithZoneOfControl` for the one world-actor `movement-contract-exempt` caller,
 *    and `tests/application/architecture-boundaries.test.ts` pins that caller;
 *  - the source lint (`scripts/lint/source-transitions.mjs`) rejects a call to these names anywhere else.
 */

export function moveUnit(unit: Unit, to: HexCoord, cost: number): Unit {
  const safeMp = Number.isFinite(unit.movementPointsLeft) ? unit.movementPointsLeft : 0;
  const safeCost = Number.isFinite(cost) ? Math.max(0, cost) : safeMp;
  return {
    ...unit,
    position: { ...to },
    movementPointsLeft: Math.max(0, safeMp - safeCost),
    hasMoved: true,
    isFortified: undefined,
  };
}

export function moveUnitWithZoneOfControl(
  state: Readonly<GameState>, unit: Unit, to: HexCoord, cost: number,
): { unit: Unit; stopped: boolean } {
  const moved = moveUnit(unit, to, cost);
  const stopped = getZoneOfControlAt(state, moved, to).limited;
  return { unit: stopped ? { ...moved, movementPointsLeft: 0 } : moved, stopped };
}
