import type { Unit, UnitLandSupplyStatus } from '@/core/types';

/**
 * Unit healing and resting (#1010). A pure leaf (types only).
 *
 * The inputs are deliberately plain booleans the CALLER derives
 * (`inFriendlyCity`, `inFriendlyTerritory`): "friendly" here means the civ's OWN
 * tile/city (`turn-manager.ts`: `tile.owner === civId`), never "a place this unit
 * may legally stand". Passage (`territorial-access.ts`, #871) and support (#870)
 * are different questions -- alliance or Open Borders land is NOT friendly for
 * healing, and this module must never import a treaty or territory reader
 * (pinned by `tests/application/architecture-boundaries.test.ts`).
 */

// --- Healing constants ---
export const HEAL_PASSIVE = 5;    // HP/turn when idle (didn't move or act)
export const HEAL_RESTING = 15;   // HP/turn when player explicitly rests
export const HEAL_IN_CITY = 20;   // HP/turn when in a friendly city
export const HEAL_IN_TERRITORY = 10; // HP/turn when in friendly territory
/** #2343: a unit that fought this turn or last turn heals at this share of the usual amount. */
export const COMBAT_FATIGUE_HEAL_MULTIPLIER = 0.5;

export function canHeal(unit: Pick<Unit, 'health'>): boolean {
  return unit.health > 0 && unit.health < 100;
}

export function healUnit(
  unit: Unit,
  inFriendlyCity: boolean,
  inFriendlyTerritory: boolean,
  bonus?: { flat: number; mult: number },
  foughtRecently = false,
): Unit {
  if (!Number.isFinite(unit.health) || unit.health <= 0 || unit.health >= 100) return unit;

  let healAmount: number;
  if (inFriendlyCity) {
    healAmount = HEAL_IN_CITY;
  } else if (unit.isResting) {
    healAmount = HEAL_RESTING;
  } else if (inFriendlyTerritory) {
    healAmount = HEAL_IN_TERRITORY;
  } else if (!unit.hasMoved && !unit.hasActed) {
    healAmount = HEAL_PASSIVE;
  } else {
    return unit; // moved or acted without resting — no heal
  }

  if (bonus) {
    // Flat tech/NP bonuses stack first; the single multiplier (mindfulness-movement) applies last.
    const flat = Number.isFinite(bonus.flat) ? bonus.flat : 0;
    const mult = Number.isFinite(bonus.mult) ? Math.max(0, bonus.mult) : 1;
    healAmount = Math.max(0, Math.round((healAmount + flat) * mult));
  }

  if (foughtRecently) healAmount = Math.round(healAmount * COMBAT_FATIGUE_HEAL_MULTIPLIER);

  if (!Number.isFinite(unit.health) || unit.health <= 0) return unit;
  return { ...unit, health: Math.min(100, unit.health + Math.max(0, healAmount)) };
}

export function restUnit(unit: Unit): Unit {
  if (!Number.isFinite(unit.health) || unit.health <= 0) return unit;
  return {
    ...unit,
    isResting: true,
    hasActed: true,   // resting uses the action for the turn
    movementPointsLeft: 0,
  };
}

/** The units with `ids`, stamped as having fought on `turn`. Missing ids are skipped. */
export function markUnitsFought<T extends Readonly<Record<string, Unit>>>(units: T, ids: Iterable<string>, turn: number): T {
  if (!Number.isFinite(turn)) return units;
  let next: Record<string, Unit> | undefined;
  for (const id of ids) {
    const unit = units[id];
    if (!unit || unit.lastCombatTurn === turn) continue;
    next ??= { ...units };
    next[id] = { ...unit, lastCombatTurn: turn };
  }
  return (next ?? units) as T;
}

/**
 * Fought this turn or last turn. A round heals everyone together before the turn number advances, so both sides of
 * a fight are slowed alike wherever in the round it happened.
 */
export function hasFoughtRecently(unit: Pick<Unit, 'lastCombatTurn'>, turn: number): boolean {
  return unit.lastCombatTurn !== undefined
    && Number.isFinite(unit.lastCombatTurn)
    && Number.isFinite(turn)
    && turn >= unit.lastCombatTurn
    && turn - unit.lastCombatTurn <= 1;
}

export interface RestAvailability {
  canRest: boolean;
  reason?: string;
}

/**
 * Single source of truth for "can this unit heal by any passive/Rest means
 * right now" — consumed by the real heal-loop gate (`unit-recovery.ts`, the
 * per-civ round phase) and by the Rest action's legality
 * (`getRestActionAvailability` below: panel button state and the executor),
 * so the surfaces can never drift apart.
 */
export function getRestAvailability(status: UnitLandSupplyStatus | undefined): RestAvailability {
  if (status === undefined || status.state === 'full') return { canRest: true };
  return { canRest: false, reason: 'Cannot recover while unsupported — restore supply first.' };
}

export interface RestActionAvailability {
  available: boolean;
  /** #544 "Rest UX" copy for the disable-and-explain case; undefined for the plain hide cases. */
  reason?: string;
}

/**
 * The one legality definition for the player-facing Rest action (#1025 action
 * contract). The unit panel's Rest button and `restAction`'s executor both ask
 * this, so the UI can never promise "+15 HP next turn" that the round-end heal
 * loop will then deny: `healCivUnits` gates every heal (Rest, passive, city and
 * territory) on the same `getRestAvailability` supply fact.
 *
 * `reason` is set only for the supply denial — the #544 spec's "disable Rest,
 * explain why" case, rendered as a disabled button with the explanation beside
 * it. The plain hide cases (full health, already moved/acted, no movement
 * left) stay unexplained, exactly as the panel rendered them before.
 */
export function getRestActionAvailability(
  unit: Pick<Unit, 'health' | 'hasMoved' | 'hasActed' | 'movementPointsLeft' | 'landSupply' | 'transportId' | 'airBase'>,
): RestActionAvailability {
  if (!canHeal(unit) || unit.transportId || unit.airBase || unit.hasMoved || unit.hasActed || !Number.isFinite(unit.movementPointsLeft) || unit.movementPointsLeft <= 0) {
    return { available: false };
  }
  const rest = getRestAvailability(unit.landSupply);
  return rest.canRest ? { available: true } : { available: false, reason: rest.reason };
}
