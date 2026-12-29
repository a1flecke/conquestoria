import type { GameState, HexTile, ImprovementType, Unit } from '@/core/types';
import type { PendingEvent } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import { IMPROVEMENT_BUILD_TURNS } from '@/domain/resources';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { hexKey } from '@/kernel/hex-utils';
import { classifyOwner } from '@/kernel/owner-kind';
import { isAtWar } from '@/domain/civs';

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
  return pillageTarget(tile, unitOwner).ok;
}

/**
 * #1755 (P1): is war the only thing standing between this unit and this land? Unclaimed land and land held by a
 * world actor (barbarians, pirates, rebels, beasts) is always fair game, and a world-actor pillager has no
 * civilization to be at war with. Land held by a civilization or a city-state needs a standing war with its owner:
 * the player's handler declares it first (as attacking a city already does), the AI only pillages civs it is already
 * at war with, and the executor re-checks so no path can burn a peaceful neighbour's land for gold.
 */
function isMinorSideAtWar(state: Partial<Pick<GameState, 'minorCivs'>>, unitOwner: string, minorId: string): boolean {
  return Boolean(state.minorCivs?.[minorId]?.diplomacy.atWarWith.includes(unitOwner));
}

function isMajorSideAtWar(
  civ: Partial<{ diplomacy: GameState['civilizations'][string]['diplomacy'] }> | undefined,
  otherId: string,
): boolean {
  return Boolean(civ?.diplomacy && isAtWar(civ.diplomacy, otherId));
}

function isInactiveTileOwner(state: Partial<Pick<GameState, 'civilizations' | 'minorCivs'>>, tileOwner: string, kind: 'major' | 'minor'): boolean {
  if (kind === 'minor') return state.minorCivs?.[tileOwner]?.isDestroyed === true;
  return state.civilizations?.[tileOwner]?.isEliminated === true;
}

export function isPillageWarSatisfied(state: GameState, unitOwner: string, tileOwner: string | null): boolean {
  if (tileOwner === null || tileOwner === unitOwner) return true;
  const kind = classifyOwner(tileOwner);
  if (kind !== 'major' && kind !== 'minor') return true;
  if (isInactiveTileOwner(state, tileOwner, kind)) return true;
  const pillager = state.civilizations[unitOwner];
  if (!pillager) return true;
  if (isAtWar(pillager.diplomacy, tileOwner)) return true;
  if (kind === 'minor') return isMinorSideAtWar(state, unitOwner, tileOwner);
  return isMajorSideAtWar(state.civilizations[tileOwner], unitOwner);
}

export type PillageBlockerReason =
  | 'confirmation-changed'
  | 'not-at-war'
  | 'missing-unit'
  | 'no-strength'
  | 'already-acted'
  | 'off-map'
  | 'missing-tile'
  | 'own-tile'
  | 'nothing-to-pillage';

export const PILLAGE_BLOCKER_MESSAGES: Record<PillageBlockerReason, string> = {
  'confirmation-changed': 'The pillage target changed. Confirm the current target before pillaging.',
  'not-at-war': 'You are not at war with the owner of this land, so it cannot be pillaged.',
  'missing-unit': 'That unit no longer exists.',
  'no-strength': 'Only units that can fight can pillage.',
  'already-acted': 'This unit has already acted this turn.',
  'off-map': 'Cargo and based aircraft cannot pillage.',
  'missing-tile': 'There is nothing to pillage here.',
  'own-tile': 'You cannot pillage your own land.',
  'nothing-to-pillage': 'There is no improvement or road here to pillage.',
};

type Denial = { ok: false; reason: PillageBlockerReason };
type Target = { ok: true; tile: HexTile; improvement: ImprovementType | null; hasRoad: boolean };

function pillageTarget(tile: HexTile | undefined, owner: string): Target | Denial {
  if (!tile) return { ok: false, reason: 'missing-tile' };
  if (tile.owner === owner) return { ok: false, reason: 'own-tile' };
  const improvement = tile.improvement !== 'none' && tile.improvementTurnsLeft === 0 ? tile.improvement : null;
  const hasRoad = Boolean(tile.hasRoad);
  if (!improvement && !hasRoad) return { ok: false, reason: 'nothing-to-pillage' };
  return { ok: true, tile, improvement, hasRoad };
}

/** Only an otherwise legal pillage can prompt a declaration of war. */
export function getPillagePreview(state: GameState, unitId: string): Denial | (Target & {
  unit: Unit; tileKey: string; requiresWar: boolean; gold: number;
}) {
  const unit = state.units[unitId];
  if (!unit || !Number.isFinite(unit.health) || unit.health <= 0) return { ok: false, reason: 'missing-unit' };
  if (state.civilizations[unit.owner]?.isEliminated) return { ok: false, reason: 'missing-unit' };
  if (unit.transportId || unit.airBase) return { ok: false, reason: 'off-map' };
  if (UNIT_DEFINITIONS[unit.type].strength <= 0) return { ok: false, reason: 'no-strength' };
  if (unit.hasActed) return { ok: false, reason: 'already-acted' };
  const tileKey = hexKey(unit.position);
  const target = pillageTarget(state.map.tiles[tileKey], unit.owner);
  if (!target.ok) return target;
  return {
    ...target, unit, tileKey,
    requiresWar: !isPillageWarSatisfied(state, unit.owner, target.tile.owner),
    gold: target.improvement ? getPillageGoldReward(target.improvement) : 0,
  };
}

/** Bind the player's consent to the site, its contents, and any war described by the prompt. */
export function getPlayerPillageOffer(state: GameState, unitId: string): Result<{
  improvement: ImprovementType | null;
  gold: number;
  requiresWar: boolean;
  getWarTarget: (live: GameState) => Result<{ warTarget: string | null }, PillageBlockerReason>;
  execute: (live: GameState) => PillageResult;
}, PillageBlockerReason> {
  const { currentPlayer, gameId, playthroughId, turn } = state;
  if (state.units[unitId]?.owner !== currentPlayer) return { ok: false, reason: 'missing-unit' };
  const offer = getPillagePreview(state, unitId);
  if (!offer.ok) return offer;
  const { improvement, gold, requiresWar, tileKey, hasRoad, tile: { owner } } = offer;

  const getWarTarget = (live: GameState): Result<{ warTarget: string | null }, PillageBlockerReason> => {
    if (live.currentPlayer !== currentPlayer || live.gameId !== gameId || live.playthroughId !== playthroughId
      || live.turn !== turn || live.units[unitId]?.owner !== currentPlayer) {
      return { ok: false, reason: 'confirmation-changed' };
    }
    const preview = getPillagePreview(live, unitId);
    if (!preview.ok) return preview;
    if (preview.tileKey !== tileKey || preview.tile.owner !== owner || preview.improvement !== improvement
      || preview.hasRoad !== hasRoad || (preview.requiresWar && !requiresWar)) {
      return { ok: false, reason: 'confirmation-changed' };
    }
    return { ok: true, warTarget: preview.requiresWar ? owner : null };
  };

  return {
    ok: true,
    improvement,
    gold,
    requiresWar,
    getWarTarget,
    execute: live => {
      const target = getWarTarget(live);
      if (!target.ok) return { ...target, state: live, events: [] };
      return applyPillageToState(live, unitId);
    },
  };
}

export interface PillageResult {
  ok: boolean;
  state: GameState;
  reason?: PillageBlockerReason;
  goldAwarded?: number;
  improvementPillaged?: ImprovementType | null;
  roadPillaged?: boolean;
  /** Announcements for the caller to publish; empty when the pillage was refused. */
  events: readonly PendingEvent[];
}

/** Burns whatever is on the pillaging unit's tile (finished improvement
 * and/or road) in one action: gold reward, +25 heal (capped at 100), and the
 * unit's action is fully consumed. War declaration (an act-of-war
 * consequence) is the caller's responsibility — this is a pure state
 * transition, reused identically by the player UI, AI civs, and barbarians.
 *
 * A confirmed pillage returns one `pillage:resolved` event, so the player, AI
 * and barbarian paths all publish the same announcement and a rejected pillage
 * has none (#657). */
export function applyPillageToState(state: GameState, unitId: string): PillageResult {
  const preview = getPillagePreview(state, unitId);
  if (!preview.ok) return { ...preview, state, events: [] };
  if (preview.requiresWar) return { ok: false, state, reason: 'not-at-war', events: [] };
  const { unit, tileKey, tile, hasRoad, gold: goldAwarded, improvement: improvementPillaged } = preview;
  const hasFinishedImprovement = improvementPillaged !== null;

  const nextTile: HexTile = {
    ...tile,
    improvement: hasFinishedImprovement ? 'none' : tile.improvement,
    improvementTurnsLeft: hasFinishedImprovement ? 0 : tile.improvementTurnsLeft,
    improvementOwner: hasFinishedImprovement ? undefined : tile.improvementOwner,
    hasRoad: false,
    roadOwner: hasRoad ? undefined : tile.roadOwner,
  };

  const civ = state.civilizations[unit.owner];
  const civilizations = civ
    ? { ...state.civilizations, [unit.owner]: { ...civ, gold: (Number.isFinite(civ.gold) ? civ.gold : 0) + goldAwarded } }
    : state.civilizations;

  const units = {
    ...state.units,
    [unitId]: {
      ...unit,
      health: Math.min(100, (Number.isFinite(unit.health) ? Math.max(0, unit.health) : 0) + 25),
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

  const events: PendingEvent[] = [{
    type: 'pillage:resolved',
    data: { coord: { ...unit.position }, improvement: improvementPillaged, roadPillaged: hasRoad, pillagerOwnerId: unit.owner },
  }];
  return { ok: true, state: nextState, goldAwarded, improvementPillaged, roadPillaged: hasRoad, events };
}
