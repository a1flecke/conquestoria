import type { Unit } from '@/core/types';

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
