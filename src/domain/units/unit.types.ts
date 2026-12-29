import type { UnitCombatRecord } from '@/core/types/combat';
import type { WorkerActionType } from '@/core/types/resources';
import type { UnitType } from '@/core/types/unit-type';
import type { HexCoord } from '@/kernel/hex';

export interface TribalVillage {
  readonly id: string;
  readonly position: HexCoord;
}

export type AirBaseRef = { readonly kind: 'city'; readonly cityId: string } | { readonly kind: 'carrier'; readonly unitId: string };

export type LandSupplyState = 'full' | 'stable-unsupported' | 'grace' | 'degraded' | 'severe';

/** #544 MR4: Last Stand's shared formation state — one object drives both
 * the ongoing defense multiplier (read every combat while unexpired) and
 * the one-time "Hold!" survival save (consumed formation-wide on first
 * trigger, see consumeLastStandHoldFormationWide). */
export interface LastStandHoldState {
  readonly formationId: string;
  readonly defenseBonusMultiplier: number;
  readonly expiresTurn: number; // inclusive: still active while state.turn <= expiresTurn
  /** #887 MR1: the stable id of the General who issued this hold (gen_* or
   * generated:*), so a `unit-saved` / `battle-influenced` career event can be
   * attributed even after the General unit itself is gone. Absent on a
   * pre-#887 in-flight hold — that one hold then yields no attribution. */
  readonly generalDefinitionId?: string;
}

/**
 * #883 naval operational endurance. Only the history that cannot be re-derived is stored: how many
 * rounds this ship has been operating away from a friendly port (weighted by high-intensity action).
 * The ready / extended / depleted status is derived from it (`naval-operations.queries.ts`). Absent means
 * "fully ready", so old saves load with every navy at full readiness.
 */
export interface UnitNavalOperations {
  readonly awayTurns: number;
}

export interface UnitLandSupplyStatus {
  readonly state: LandSupplyState;
  /** Consecutive owner-turns ending in hostile territory with no covering source. Resets to 0 the instant either condition is false. */
  readonly hostileUnsupportedTurns: number;
  /** Consecutive owner-turns at Full Supply without attacking — drives field-recovery clearing. */
  readonly suppliedTurnsSinceRecovery: number;
}

export interface WorkerTask {
  readonly action: WorkerActionType;
  readonly coord: HexCoord;
}

export interface Unit extends UnitCombatRecord {
  readonly id: string;
  readonly type: UnitType;
  readonly owner: string;             // civilization ID
  readonly position: HexCoord;
  readonly movementPointsLeft: number;
  readonly movementBonus?: number;    // civ-specific persistent bonus applied on turn reset
  readonly health: number;            // 0-100
  readonly experience: number;
  /** Scenario-owned combat value; absent units use their catalog definition. */
  readonly combatStrengthOverride?: number;
  readonly hasMoved: boolean;
  readonly hasActed: boolean;         // used action this turn (build, found, etc.)
  readonly chargesRemaining?: number; // workers default to 2; omitted on legacy saves
  readonly missionaryCooldownUntilTurn?: number; // set after preach(); missionary can't preach again until state.turn >= this
  readonly workerTask?: WorkerTask;    // active multi-turn improvement the worker is assigned to
  readonly isResting: boolean;        // player explicitly chose to rest/heal this turn
  readonly skippedTurn?: boolean;     // player chose to hold this unit out of unit cycling this turn
  readonly isFortified?: boolean;    // unit is in defensive stance; excluded from unmoved-unit cycling, +25% defense
  readonly geneTherapyReady?: boolean;
  // undefined = tech never researched; true = charged and ready; false = cooldown (must rest in city to reset)
  /** #544 land-supply progression. Absent means "never resolved" — treated identically to Full Supply. */
  readonly landSupply?: UnitLandSupplyStatus;
  /** #883 naval endurance history. Absent = ready. Never read directly; use `naval-operations.queries.ts`. */
  readonly navalOps?: UnitNavalOperations;
  /** #884 aircraft strain from flown missions. Absent = ready. Never read directly; use `air-readiness.queries.ts`. */
  readonly airStrain?: number;
  readonly automation?:
    | { readonly mode: 'auto-explore'; readonly lastTargets: readonly string[]; readonly startedTurn: number }
    | { readonly mode: 'journey'; readonly destination: HexCoord }
    /**
     * #974 Hold Siege: keep bombarding one city each turn until something stops it. A siege
     * takes at least 5 turns by design (the per-turn damage cap), so without this the player
     * clicks the same button five times per unit -- a chore, not a decision.
     */
    | { readonly mode: 'hold-siege'; readonly cityId: string; readonly startedTurn: number };
  readonly committedToRouteId?: string;   // set on establish; blocks movement while set
  readonly routeDirection?: 'positioning' | 'outbound' | 'inbound';  // S6b uses; 'positioning' = travelling to the route origin (#1500)
  readonly cargoUnitIds?: readonly string[];      // unit ids loaded into this carrier
  readonly transportId?: string;         // set when this unit is loaded as cargo
  readonly airBase?: AirBaseRef;
  readonly airMission?: 'intercept';
  readonly interceptedTurn?: number;
  /** Set true when a concealed submarine fires; makes it visible/targetable to every
   * civ with fog visibility of its tile for the rest of this round. Cleared the same
   * way hasActed resets at the owning civ's next turn-start. See concealment.queries.ts. */
  readonly revealedThisTurn?: boolean;
  /** #544 MR3: which GENERAL_DEFINITIONS entry this specific great_general
   * instance is. Absent for every other unit type. */
  readonly generalDefinitionId?: string;
  /** #544 MR3: true only on the turn a General spawns (contract §13: "no
   * heroic command on spawn turn, no passive stabilization on spawn turn,
   * operational next owner turn"). Cleared at the start of this unit's
   * owner's next turn. */
  readonly generalNoCommandThisTurn?: boolean;
  /** #544 MR4: charges spent out of GeneralDefinition.maxCommandCharges.
   * Absent = 0 used (full charges) — legacy-save-safe by construction, same
   * convention as chargesRemaining. */
  readonly generalCommandChargesUsed?: number;
  /** #544 MR4: unit can't issue another heroic command until
   * state.turn >= this. Absent = no active cooldown. Mirrors
   * missionaryCooldownUntilTurn exactly. */
  readonly generalCommandCooldownUntilTurn?: number;
  /** #544 MR4 contract §18: Rally "prevents worsening again until next
   * owner turn." Consumed by advanceOverextensionStage's stabilizedByGeneral
   * input for the remainder of this round, then cleared by resetUnitTurn at
   * this unit's owner's next turn. */
  readonly rallyProtectedThisRound?: boolean;
  /** #1807: the active Seize the Moment grant. Set by issueSeizeTheMoment on each
   * activated unit; the granted budget is SEIZE_GRANT_MOVEMENT_POINTS movement point(s)
   * gated by this marker while `turn === state.turn` and `spent` is unset.
   * `spent` is written once — by the movement executor, when the unit repositions —
   * and ends the grant's attack permission (every attack path already zeroes the
   * granted movement itself). The marker itself survives every spend (read by
   * combat/capture career attribution to credit that General with "battle influenced
   * (seize)", spent or not) and is cleared by resetUnitTurn alongside
   * rallyProtectedThisRound. `canSpendUnitAction` is the one gate that reads it. */
  readonly seizeGrantedBy?: { readonly generalDefinitionId: string; readonly turn: number; readonly spent?: boolean };
  /** #544 MR4 contract §20: Last Stand's defense bonus + one-time Hold save
   * for this unit's formation. Absent = not under Last Stand. */
  readonly lastStandHold?: LastStandHoldState;
  /** #544 MR4 contract §19: "a unit may not chain multiple captures in the
   * same turn." Set by beginMajorCityAssault on the capturing unit;
   * cleared by resetUnitTurn. */
  readonly hasCapturedCityThisTurn?: boolean;
  /** #544 contract §19 item 67: "no refresh of once-per-turn special
   * abilities." Seize grants its extra action by clearing `hasActed`, so any
   * ability whose once-per-turn gate is ONLY that bit would come back with it.
   * This marker is that gate's independent witness: the ability's executor sets
   * it (together with the action it spends) and refuses a repeat while
   * `.turn === state.turn`, so the ability's own once-per-turn limit survives
   * any refund of the generic action bit. Cleared by resetUnitTurn.
   * Currently written by usePropagandistAction (Rally/Undermine). */
  readonly specialActionUsedTurn?: number;
}
