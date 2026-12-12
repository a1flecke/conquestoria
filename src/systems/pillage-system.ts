import type { GameState, HexTile, ImprovementType } from '@/core/types';
import type { EventBus } from '@/core/event-bus';
import { IMPROVEMENT_BUILD_TURNS } from '@/systems/improvement-system';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { hexKey } from '@/systems/hex-utils';
import { classifyOwner } from '@/core/owner-kind';
import { isAtWar } from '@/systems/diplomacy-queries';

/** Deliberately flat, non-era-scaled — matches calculateDefeatReward's baseGold
 * convention (combat-reward-system.ts). Subject to the pacing-audit gate, not
 * fixed by this file; update this single constant to retune, never add a
 * second per-improvement gold table. */
export const GOLD_PER_PILLAGE_BUILD_TURN = 3;

// resource_outpost is Expedition-placed (not worker-built) and its IMPROVEMENT_BUILD_TURNS
// (2) is a short build, not its worth — a naive lookup would price pillaging one cheaply despite it being
// the most consequential thing on the map to burn (it denies a strategic resource
// outright). Priced at the top of the existing flat band (5 build-turns) rather than a
// new tier, so it stays proportionate to every other improvement.
const PILLAGE_BUILD_TURNS_OVERRIDE: Partial<Record<ImprovementType, number>> = {
  resource_outpost: 5,
};

export function getPillageGoldReward(improvement: ImprovementType): number {
  const buildTurns = PILLAGE_BUILD_TURNS_OVERRIDE[improvement] ?? IMPROVEMENT_BUILD_TURNS[improvement];
  return Math.round(buildTurns * GOLD_PER_PILLAGE_BUILD_TURN);
}

/** A tile can be pillaged only if it is not currently owned by the pillaging
 * unit's own civ (covers enemy, unclaimed/null, and barbarian-owned tiles
 * uniformly) and has a finished improvement and/or a road. */
export function canPillageTile(tile: HexTile | undefined, unitOwner: string): boolean {
  if (!tile) return false;
  if (tile.owner === unitOwner) return false;
  const hasFinishedImprovement = tile.improvement !== 'none' && tile.improvementTurnsLeft === 0;
  return hasFinishedImprovement || Boolean(tile.hasRoad);
}

/**
 * #1755 (P1): is war the only thing standing between this unit and this land? Unclaimed land and land held by a
 * world actor (barbarians, pirates, rebels, beasts) is always fair game, and a world-actor pillager has no
 * civilization to be at war with. Land held by a civilization or a city-state needs a standing war with its owner:
 * the player's handler declares it first (as attacking a city already does), the AI only pillages civs it is already
 * at war with, and the executor re-checks so no path can burn a peaceful neighbour's land for gold.
 */
export function isPillageWarSatisfied(state: GameState, unitOwner: string, tileOwner: string | null): boolean {
  if (tileOwner === null || tileOwner === unitOwner) return true;
  const kind = classifyOwner(tileOwner);
  if (kind !== 'major' && kind !== 'minor') return true;
  const pillager = state.civilizations[unitOwner];
  if (!pillager) return true;
  return isAtWar(pillager.diplomacy, tileOwner);
}

export type PillageBlockerReason =
  | 'not-at-war'
  | 'missing-unit'
  | 'no-strength'
  | 'already-acted'
  | 'missing-tile'
  | 'own-tile'
  | 'nothing-to-pillage';

export const PILLAGE_BLOCKER_MESSAGES: Record<PillageBlockerReason, string> = {
  'not-at-war': 'You are not at war with the owner of this land, so it cannot be pillaged.',
  'missing-unit': 'That unit no longer exists.',
  'no-strength': 'Only units that can fight can pillage.',
  'already-acted': 'This unit has already acted this turn.',
  'missing-tile': 'There is nothing to pillage here.',
  'own-tile': 'You cannot pillage your own land.',
  'nothing-to-pillage': 'There is no improvement or road here to pillage.',
};

export interface PillageResult {
  ok: boolean;
  state: GameState;
  reason?: PillageBlockerReason;
  goldAwarded?: number;
  improvementPillaged?: ImprovementType | null;
  roadPillaged?: boolean;
}

/** Burns whatever is on the pillaging unit's tile (finished improvement
 * and/or road) in one action: gold reward, +25 heal (capped at 100), and the
 * unit's action is fully consumed. War declaration (an act-of-war
 * consequence) is the caller's responsibility — this is a pure state
 * transition, reused identically by the player UI, AI civs, and barbarians.
 *
 * When a `bus` is supplied the confirmed outcome is announced as
 * `pillage:resolved` right here, so the player, AI and barbarian paths all
 * present the same event and a canceled/rejected pillage never emits one
 * (#657). The state transition itself stays independent of presentation. */
export function applyPillageToState(state: GameState, unitId: string, bus?: EventBus): PillageResult {
  const unit = state.units[unitId];
  if (!unit) return { ok: false, state, reason: 'missing-unit' };
  if (UNIT_DEFINITIONS[unit.type].strength <= 0) return { ok: false, state, reason: 'no-strength' };
  if (unit.hasActed) return { ok: false, state, reason: 'already-acted' };

  const tileKey = hexKey(unit.position);
  const tile = state.map.tiles[tileKey];
  if (!tile) return { ok: false, state, reason: 'missing-tile' };
  if (tile.owner === unit.owner) return { ok: false, state, reason: 'own-tile' };
  if (!isPillageWarSatisfied(state, unit.owner, tile.owner)) return { ok: false, state, reason: 'not-at-war' };

  const hasFinishedImprovement = tile.improvement !== 'none' && tile.improvementTurnsLeft === 0;
  const hasRoad = Boolean(tile.hasRoad);
  if (!hasFinishedImprovement && !hasRoad) return { ok: false, state, reason: 'nothing-to-pillage' };

  const goldAwarded = hasFinishedImprovement ? getPillageGoldReward(tile.improvement) : 0;
  const improvementPillaged = hasFinishedImprovement ? tile.improvement : null;

  const nextTile: HexTile = {
    ...tile,
    improvement: hasFinishedImprovement ? 'none' : tile.improvement,
    improvementTurnsLeft: hasFinishedImprovement ? 0 : tile.improvementTurnsLeft,
    hasRoad: false,
  };

  const civ = state.civilizations[unit.owner];
  const civilizations = civ
    ? { ...state.civilizations, [unit.owner]: { ...civ, gold: civ.gold + goldAwarded } }
    : state.civilizations;

  const units = {
    ...state.units,
    [unitId]: {
      ...unit,
      health: Math.min(100, unit.health + 25),
      hasActed: true,
      movementPointsLeft: 0,
    },
  };

  const nextState: GameState = {
    ...state,
    map: { ...state.map, tiles: { ...state.map.tiles, [tileKey]: nextTile } },
    civilizations,
    units,
  };

  bus?.emit('pillage:resolved', {
    coord: { ...unit.position },
    improvement: improvementPillaged,
    roadPillaged: hasRoad,
    pillagerOwnerId: unit.owner,
  });

  return { ok: true, state: nextState, goldAwarded, improvementPillaged, roadPillaged: hasRoad };
}
