import { requireIndex } from '@/systems/record-entry';
import type { GameState, HexCoord } from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import {
  getStrategicLaunchLegality,
  type StrategicLaunchLegalityFailure,
  type StrategicLaunchPlatform,
} from '@/systems/strategic-launch-system';
import { spendStrategicArsenal } from '@/systems/strategic-arsenal-system';
import {
  applyCitySiegeOutcome,
  getCityGarrisonUnit,
  resolveCitySiegeDamage,
  SACK_GOLD_LOSS_FRACTION,
  type CitySiegeResult,
} from '@/systems/city-siege-system';
import { getVisibility } from '@/systems/fog-of-war';
import { projectUnitForPlayer } from '@/systems/espionage-stealth';
import { resolveChallengeForCiv, resolvePressureSeverityForCiv } from '@/systems/opponent-challenge';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import { hexKey, mapHexesInRange } from '@/kernel/hex-utils';

// #545 spec §7: "an overwhelming, deterministic rawDamage value (large enough to
// floor almost any target)". Worst realistic stacked city defense against an 'air'
// attacker (walls x1.25 * professional-army x1.10 = 1.375 multiplier; bunker +8 and
// fortification-engineering +5 = 13 flatBonus; bunker's 0.85 air-bombardment
// mitigation -- see getCityDefenseBreakdown, combat-system.ts) only needs
// rawDamage >= ~183 to floor a full-HP (100) city: mitigatedDamage =
// round(rawDamage * 0.85 / 1.375) - 13 >= 100. 9999 is a wide, legible safety
// margin -- not a tuned combat value, deliberately far from any realistic HP total.
const STRATEGIC_STRIKE_RAW_DAMAGE = 9999;

/** #2340: the share of its current HP, and of the usual gold loss, a garrisoned city still loses. */
export const STRATEGIC_STRIKE_GARRISON_MITIGATION = 0.5;
/** #2340: damage to the garrison unit itself. It never dies to a strike. */
export const STRATEGIC_STRIKE_GARRISON_UNIT_DAMAGE = 50;

function getStrikeGoldLoss(gold: number, hasGarrison: boolean): number {
  const safeGold = Number.isFinite(gold) ? Math.max(0, gold) : 0;
  return Math.round(safeGold * SACK_GOLD_LOSS_FRACTION * (hasGarrison ? STRATEGIC_STRIKE_GARRISON_MITIGATION : 1));
}

function getGarrisonedStrikeHpLoss(currentHp: number): number {
  const safeHp = Number.isFinite(currentHp) ? Math.max(0, currentHp) : 0;
  return Math.round(safeHp * STRATEGIC_STRIKE_GARRISON_MITIGATION);
}

function getGarrisonHealthAfterStrike(health: number): number {
  const safeHealth = Number.isFinite(health) ? health : 1;
  return Math.max(1, safeHealth - STRATEGIC_STRIKE_GARRISON_UNIT_DAMAGE);
}

// #545 spec §8: "one more than catastrophe's worst tier of 2" and "roughly 1.8x
// catastrophe's 4/8/10 -- reflecting deliberate-act severity over natural-disaster
// severity." Spec-locked exact values, distinct from crisis-flavor-definitions.ts's
// own catastrophe table.
export const STRIKE_BLAST_RADIUS = 3;
const STRIKE_DEVASTATION_TURNS_BY_CHALLENGE: Record<OpponentChallenge, number> = {
  explorer: 8,
  standard: 14,
  veteran: 18,
};

export type StrategicStrikeFailure = StrategicLaunchLegalityFailure;

export type StrategicStrikeResult =
  | {
    ok: true;
    state: GameState;
    platform: StrategicLaunchPlatform;
    cityResult: CitySiegeResult;
    /** Gold lost by the defending civ, applied by this resolver -- see this file's
     * header comment on resolveStrategicStrike for why this is not cityResult.goldLost. */
    goldLost: number;
    /** #2340: what the strike did to the defending unit in the city, if there was one. */
    garrison: { unitId: string; hpLost: number; observedByActor: boolean } | null;
    /** Every tile key this strike marked devastatedUntilTurn (#545 spec §8). Empty
     * when the defending civ owned no tile within blast radius (shouldn't happen in
     * practice -- the target city's own tile is always owned by its civ -- but never
     * silently omitted). */
    devastatedTileKeys: string[];
  }
  | { ok: false; reason: StrategicStrikeFailure };

/**
 * #545 spec §7: resolves a strategic strike against `targetCityId` on behalf of
 * `actorCivId`. Reuses getStrategicLaunchLegality (MR2) as the sole legality gate --
 * never reimplements any of its four conditions -- then feeds an overwhelming
 * rawDamage through the EXISTING resolveCitySiegeDamage/applyCitySiegeOutcome
 * pipeline with attackerDomain: 'air' and preventDestruction: true forced
 * (product decision: "ruin, never delete" -- the harshest HP outcome is always the
 * 1-HP floor, never 'destroyed', regardless of era or last-city status).
 *
 * Gold loss: resolveCitySiegeDamage's preventDestruction branch returns goldLost: 0 unconditionally (the bombardment
 * contract), so this resolver applies SACK_GOLD_LOSS_FRACTION itself.
 *
 * Garrison (#2340): it reduces a strike instead of cancelling it. The raw damage is far above any city's HP, so
 * halving the damage would change nothing; a garrisoned city is capped at losing half its current HP instead, loses
 * half the gold, and the garrison unit is wounded but never killed (no kill reward exists to give).
 *
 * Arsenal: spends exactly one warhead via spendStrategicArsenal on every legal strike.
 */
export function resolveStrategicStrike(
  state: GameState,
  actorCivId: string,
  targetCityId: string,
): StrategicStrikeResult {
  const legality = getStrategicLaunchLegality(state, actorCivId, targetCityId);
  if (!legality.ok) return { ok: false, reason: legality.reason };

  const targetCity = requireIndex(state.cities, targetCityId);
  const targetCiv = requireIndex(state.civilizations, targetCity.owner);
  const garrisonUnit = getCityGarrisonUnit(state.units, targetCity);
  const hasGarrison = garrisonUnit !== undefined;

  const cityResult = resolveCitySiegeDamage({
    city: targetCity,
    ownerCiv: targetCiv,
    rawDamage: STRATEGIC_STRIKE_RAW_DAMAGE,
    attackerDomain: 'air',
    hasGarrison,
    ignoreGarrison: true,
    maxHpLoss: hasGarrison ? getGarrisonedStrikeHpLoss(targetCity.hp ?? 100) : undefined,
    preventDestruction: true,
    era: resolveCivilizationEra(targetCiv.techState.completed),
    challenge: resolveChallengeForCiv(state, targetCity.owner),
  });

  let nextState = applyCitySiegeOutcome(state, targetCityId, cityResult);

  let garrison: { unitId: string; hpLost: number; observedByActor: boolean } | null = null;
  if (garrisonUnit) {
    const safeGarrisonHealth = Number.isFinite(garrisonUnit.health) ? garrisonUnit.health : 1;
    const health = getGarrisonHealthAfterStrike(safeGarrisonHealth);
    const actorVisibility = state.civilizations[actorCivId]?.visibility;
    const observedByActor = actorVisibility !== undefined && getVisibility(actorVisibility, targetCity.position) === 'visible';
    garrison = { unitId: garrisonUnit.id, hpLost: Math.max(0, safeGarrisonHealth - health), observedByActor };
    nextState = { ...nextState, units: { ...nextState.units, [garrisonUnit.id]: { ...garrisonUnit, health } } };
  }

  const goldLost = getStrikeGoldLoss(targetCiv.gold, hasGarrison);
  if (goldLost > 0) {
    const updatedCiv = requireIndex(nextState.civilizations, targetCiv.id);
    nextState = {
      ...nextState,
      civilizations: {
        ...nextState.civilizations,
        [targetCiv.id]: { ...updatedCiv, gold: Math.max(0, updatedCiv.gold - goldLost) },
      },
    };
  }

  const fallout = applyStrategicFallout(nextState, targetCity.position, targetCiv.id);
  nextState = fallout.state;

  nextState = spendStrategicArsenal(nextState, actorCivId);

  return {
    ok: true,
    state: nextState,
    platform: legality.platform,
    cityResult,
    goldLost,
    garrison,
    devastatedTileKeys: fallout.affectedKeys,
  };
}

/**
 * #545 MR4: read-only preview of exactly which tiles a strike against
 * `targetCityId` would devastate, for the stage-2 launch-flow map overlay.
 * Mirrors applyStrategicFallout's own tile selection exactly (same
 * STRIKE_BLAST_RADIUS constant, same defending-civ ownership filter) so the
 * preview can never drift from what a real strike actually does -- but never
 * mutates state, since no strike has been committed yet.
 */
function isEliminatedTargetCiv(state: Partial<Pick<GameState, 'civilizations'>>, civId: string): boolean {
  return state.civilizations?.[civId]?.isEliminated === true;
}

export function getStrategicStrikeBlastRadiusPreview(state: GameState, targetCityId: string): string[] {
  const targetCity = state.cities[targetCityId];
  if (!targetCity) return [];
  if (isEliminatedTargetCiv(state, targetCity.owner)) return [];
  return mapHexesInRange(state.map, targetCity.position, STRIKE_BLAST_RADIUS)
    .map(hexKey)
    .filter(key => state.map.tiles[key]?.owner === targetCity.owner);
}

/**
 * #545 MR4 spec §14 stage 2: what `viewerCivId` can know a strike will do, without executing one. Only a garrison the
 * viewer can see counts (#2340), so the preview never reveals one; against a hidden garrison the real strike does less.
 */
export function getStrategicStrikePreviewEffect(
  state: GameState,
  targetCityId: string,
  viewerCivId: string,
): { hasGarrison: boolean; goldLost: number; cityHpAfter: number; garrisonHpAfter?: number } | null {
  const targetCity = state.cities[targetCityId];
  if (!targetCity) return null;
  const targetCiv = state.civilizations[targetCity.owner];
  if (!targetCiv || targetCiv.isEliminated) return null;
  const visibility = state.civilizations[viewerCivId]?.visibility;
  const seesTile = viewerCivId === targetCity.owner
    || (visibility !== undefined && getVisibility(visibility, targetCity.position) === 'visible');
  const garrisonUnit = seesTile
    ? getCityGarrisonUnit(state.units, targetCity, unit => !!projectUnitForPlayer(unit, state, viewerCivId))
    : undefined;
  const hasGarrison = garrisonUnit !== undefined;
  const rawHp = targetCity.hp ?? 100;
  const currentHp = Number.isFinite(rawHp) ? Math.max(0, rawHp) : 100;
  return {
    hasGarrison,
    goldLost: getStrikeGoldLoss(targetCiv.gold, hasGarrison),
    cityHpAfter: hasGarrison ? Math.max(1, currentHp - getGarrisonedStrikeHpLoss(currentHp)) : 1,
    ...(garrisonUnit ? { garrisonHpAfter: getGarrisonHealthAfterStrike(garrisonUnit.health) } : {}),
  };
}

// #545 spec §8: mirrors crisis-system.ts's applyCatastropheShock in spirit (same
// devastatedUntilTurn primitive, same ownership guard, same
// resolvePressureSeverityForCiv-driven turn count) but is simpler -- a strike's
// blast center is the struck city's own fixed position, not a randomly chosen
// epicenter within a candidate list, so every owned tile in radius is devastated
// deterministically and no RNG is needed anywhere in this module.
function applyStrategicFallout(
  state: GameState,
  epicenter: HexCoord,
  defendingCivId: string,
): { state: GameState; affectedKeys: string[] } {
  const affectedKeys = mapHexesInRange(state.map, epicenter, STRIKE_BLAST_RADIUS)
    .map(hexKey)
    .filter(key => state.map.tiles[key]?.owner === defendingCivId);
  if (affectedKeys.length === 0) return { state, affectedKeys };

  const devastationTurns = STRIKE_DEVASTATION_TURNS_BY_CHALLENGE[resolvePressureSeverityForCiv(state, defendingCivId)];
  const devastatedUntilTurn = state.turn + devastationTurns;

  const tiles = { ...state.map.tiles };
  for (const key of affectedKeys) {
    const existing = requireIndex(tiles, key);
    const prevUntil = existing.devastatedUntilTurn !== undefined && Number.isFinite(existing.devastatedUntilTurn)
      ? existing.devastatedUntilTurn
      : 0;
    tiles[key] = { ...existing, devastatedUntilTurn: Math.max(prevUntil, devastatedUntilTurn) };
  }

  return { state: { ...state, map: { ...state.map, tiles } }, affectedKeys };
}
