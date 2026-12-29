import type { Unit } from './unit.types';

/**
 * Unit healing and resting (#1010). A pure leaf (types only).
 *
 * The inputs are deliberately plain booleans the CALLER derives
 * (`inFriendlyCity`, `inFriendlyTerritory`): "friendly" here means the civ's OWN
 * tile/city (`turn-manager.ts`: `tile.owner === civId`), never "a place this unit
 * may legally stand". Passage (`territorial-access.queries.ts`, #871) and support (#870)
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
