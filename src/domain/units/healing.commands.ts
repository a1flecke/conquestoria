import type { Unit } from './unit.types';
import {
  COMBAT_FATIGUE_HEAL_MULTIPLIER,
  HEAL_IN_CITY,
  HEAL_IN_TERRITORY,
  HEAL_PASSIVE,
  HEAL_RESTING,
} from './healing.queries';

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
