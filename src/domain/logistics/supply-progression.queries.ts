import type { LandSupplyState, UnitLandSupplyStatus } from '@/domain/units';
import type { LandSupplyTerritoryClass } from './supply-territory.queries';

export type { UnitLandSupplyStatus };

const OVEREXTENSION_STAGE_TURNS = {
  graceEndsAfter: 2,   // turns 1-2 grace
  degradedEndsAfter: 4, // turns 3-4 degraded, 5+ severe
} as const;

function stageForHostileTurns(turns: number): LandSupplyState {
  if (turns <= OVEREXTENSION_STAGE_TURNS.graceEndsAfter) return 'grace';
  if (turns <= OVEREXTENSION_STAGE_TURNS.degradedEndsAfter) return 'degraded';
  return 'severe';
}

/** #544 MR4: stabilizedByGeneral is fed by
 * great-general-system.ts's getPassiveStabilizationTargets, composed once
 * per civ per round in supply-system.ts's resolveLandSupplyForCiv. */
export function advanceOverextensionStage(
  current: UnitLandSupplyStatus,
  territoryClass: LandSupplyTerritoryClass,
  isSupplied: boolean,
  stabilizedByGeneral: boolean = false,
): UnitLandSupplyStatus {
  if (isSupplied) {
    return { state: 'full', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: current.suppliedTurnsSinceRecovery };
  }
  // #870: Open Borders ('permitted') is passage, not logistics -- an unsupplied army there
  // attrits exactly like one in enemy land. Only friendly / allied (incl. vassal) / unclaimed
  // ground is merely 'stable but unsupported'. This is an explicit allow-list of the
  // attrition-free classes, so a future territory class attrits by default until someone
  // decides otherwise, never the reverse.
  const attritionFree = territoryClass === 'friendly' || territoryClass === 'allied' || territoryClass === 'unclaimed';
  if (attritionFree) {
    return { state: 'stable-unsupported', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 };
  }
  // #544 MR4 contract §16: passive command stabilization "pauses" degradation
  // -- it does not clear the current stage/counter, only prevents the next
  // worsening step this round.
  if (stabilizedByGeneral) {
    return current;
  }
  const prevHostileTurns = Number.isFinite(current.hostileUnsupportedTurns) ? Math.max(0, current.hostileUnsupportedTurns) : 0;
  const hostileUnsupportedTurns = prevHostileTurns + 1;
  return { state: stageForHostileTurns(hostileUnsupportedTurns), hostileUnsupportedTurns, suppliedTurnsSinceRecovery: 0 };
}

export const FIELD_RECOVERY_OWNER_TURNS = 1;

/**
 * Called only when `isSupplied` is true (caller: `resolveLandSupplyForCiv`)
 * — `advanceOverextensionStage` already handles the "still not supplied"
 * branch. Physically occupying a base tile clears immediately; otherwise
 * penalties clear only once `FIELD_RECOVERY_OWNER_TURNS` consecutive
 * supplied owner-turns without attacking have actually elapsed (contract
 * §8) — the transition is gated on the real counter rather than assumed,
 * so a future balance change to `FIELD_RECOVERY_OWNER_TURNS` is honored
 * instead of silently ignored (an earlier draft always cleared to `'full'`
 * the moment `isSupplied` was true, which only *looked* correct because
 * the constant happens to currently be 1).
 */
export function resolveSupplyRecoveryForUnit(
  current: UnitLandSupplyStatus,
  isSupplied: boolean,
  justEnteredBaseTile: boolean,
  attackedThisTurn: boolean,
): UnitLandSupplyStatus {
  if (!isSupplied) return current;
  if (justEnteredBaseTile) {
    return { state: 'full', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 };
  }
  const prevSuppliedTurns = Number.isFinite(current.suppliedTurnsSinceRecovery) ? current.suppliedTurnsSinceRecovery : 0;
  const suppliedTurnsSinceRecovery = attackedThisTurn ? 0 : prevSuppliedTurns + 1;
  if (suppliedTurnsSinceRecovery >= FIELD_RECOVERY_OWNER_TURNS) {
    return { state: 'full', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 };
  }
  // Deterioration stops immediately (contract §8: "stops immediately") —
  // freeze the current stage/penalty and the hostile counter rather than
  // continuing to worsen, but don't clear the stage until the field-
  // recovery threshold above is actually met.
  return { state: current.state, hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery };
}

/**
 * Turns remaining before `status` crosses into the next worse stage (contract
 * §12: "Movement penalty in 2 turns"). `null` when there is no countdown to
 * show: `full` and `stable-unsupported` have no active hostile-turn counter,
 * and `severe` is already the worst stage. Reads the same
 * `OVEREXTENSION_STAGE_TURNS` thresholds `advanceOverextensionStage` uses —
 * never hardcode the `2`/`4` boundary separately here.
 */
export function getTurnsUntilNextSupplyStage(status: UnitLandSupplyStatus): number | null {
  if (status.state === 'grace') {
    if (!Number.isFinite(status.hostileUnsupportedTurns)) return 1;
    const hostileTurns = Math.max(0, status.hostileUnsupportedTurns);
    return Math.max(1, OVEREXTENSION_STAGE_TURNS.graceEndsAfter - hostileTurns + 1);
  }
  if (status.state === 'degraded') {
    if (!Number.isFinite(status.hostileUnsupportedTurns)) return 1;
    const hostileTurns = Math.max(0, status.hostileUnsupportedTurns);
    return Math.max(1, OVEREXTENSION_STAGE_TURNS.degradedEndsAfter - hostileTurns + 1);
  }
  return null;
}
