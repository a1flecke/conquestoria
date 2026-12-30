/**
 * #1064 -- where, in this civilization's BELIEF, could a city stand?
 *
 * This module is deliberately `GameState`-free. It receives a map that has ALREADY
 * been fog-bounded by `buildKnownPathMap`, so it is structurally incapable of reading
 * hidden information -- AI information safety by construction rather than by review
 * vigilance. Legality is still validated by the canonical helpers at execution time
 * (`canFoundCityAt` in the tactics ranking, `foundCityInState` in the executor); a
 * belief that turns out wrong costs a wasted walk, never an illegal city.
 *
 * It shares the real founding rule's own pieces -- `isCityCenterTerrain`,
 * `MIN_CITY_CENTER_DISTANCE`, the wrap-aware `cityDistance` -- so belief and legality
 * differ in exactly one dimension: which cities the civ knows about. Visible claimed territory
 * stands in for a city the civ cannot see (a claimed tile is always too close to its city).
 */
import type { HexCoord } from '@/kernel/hex';
import type { KnownMap } from '@/domain/visibility';
import { cityDistance, isPositionCoastal } from '@/domain/cities';
import { MIN_CITY_CENTER_DISTANCE, isCityCenterTerrain } from '@/domain/world';
import { hexKey, mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import { getMovementStepCostFor, movementStepCostParamsForType } from '@/systems/unit-movement-cost';
import { evaluateExpansionTarget } from './ai-strategy';
import { entryOf, requireIndex } from '@/kernel/record-entry';

/**
 * How far from an operational anchor a site may sit. This is a COST bound, not a
 * flavour knob: an unbounded scan is O(known tiles x known cities) per civ per round,
 * which would add a new super-linear cost inside the arc that exists to remove one.
 * A settler moves 2/turn, so 8 is roughly a four-turn walk.
 */
export const EXPANSION_SEARCH_RADIUS = 8;

/** Sites handed to the travel resolver. Only the best REACHABLE one is ever emitted. */
export const EXPANSION_SITE_SHORTLIST = 3;

/** Tiles around a site whose terrain is scored. */
const EXPANSION_NEIGHBOURHOOD_RADIUS = 2;

const EXPANSION_CITY_SOFT_CAP_BASE = 2;

/**
 * #1107 -- score bonus applied to a candidate site that would itself pass
 * isPositionCoastal, but ONLY when the requesting civ currently has zero
 * coastal cities (needsCoastalAccess). Sized to reliably overcome
 * evaluateExpansionTarget's ocean-tile penalty and typical terrain-score
 * spread for a radius-2 neighbourhood; confirmed against the fixture data in
 * tests/engine/ai/ai-expansion-sites.test.ts before this value was finalized here --
 * if you need to change it, re-measure against real data, don't guess.
 */
const COASTAL_ACCESS_RECOVERY_BONUS = 40;

export interface AIExpansionSite {
  anchor: HexCoord;
  /** `evaluateExpansionTarget` over the site's KNOWN neighbourhood. */
  score: number;
}

/**
 * Owned-city count at or above which no expand candidate is produced. Range 2..6.
 * This is the ONLY place `expansionDrive` gates WHETHER a civ expands; everywhere
 * else it only weights HOW MUCH. It caps new settling, not empire size -- conquest
 * is unaffected.
 */
export function getExpansionCitySoftCap(
  expansionDrive: number,
  challenge?: 'explorer' | 'standard' | 'veteran',
): number {
  const challengeBonus = challenge === 'standard' || challenge === 'veteran' ? 1 : 0;
  return EXPANSION_CITY_SOFT_CAP_BASE + Math.round(expansionDrive * 4) + challengeBonus;
}

/** The known tiles a land unit reaches from `starts` without entering `avoid`. */
function landReach(knownMap: KnownMap, starts: readonly HexCoord[], avoid: ReadonlySet<string>): Set<string> {
  const params = movementStepCostParamsForType(undefined, 'land');
  const reached = new Set(starts.map(hexKey));
  const queue = [...starts];
  // An array iterator also visits what the walk appends.
  for (const current of queue) {
    for (const next of mapNeighbors(knownMap, current)) {
      const key = hexKey(next);
      if (reached.has(key) || avoid.has(key) || !entryOf(knownMap.tiles, key)) continue;
      if (getMovementStepCostFor(params, knownMap, current, next) === Infinity) continue;
      reached.add(key);
      queue.push(next);
    }
  }
  return reached;
}

/**
 * #1934: the sites a settler could walk to over known land only through a tile where another civ's unit stands, which
 * it may not enter. lh-veteran-medium: a scout stood on the only bridge for 120 rounds and ai-1's settler waited behind
 * it for a site past it, with 59 legal sites on its own side. Such a site is skipped while the tile is held, and comes
 * back once the unit moves. The way is measured from `walkFrom`, where the walk starts: the civ there had a city past
 * the scout, so measured from its cities the site still counted as reachable. Undefined when nothing is held.
 */
function heldWalledTiles(
  knownMap: KnownMap,
  walkFrom: readonly HexCoord[],
  heldHexKeys: ReadonlySet<string>,
): ((key: string) => boolean) | undefined {
  if (heldHexKeys.size === 0) return undefined;
  let open: Set<string> | undefined;
  let around: Set<string> | undefined;
  return key => {
    open ??= landReach(knownMap, walkFrom, new Set());
    around ??= landReach(knownMap, walkFrom, heldHexKeys);
    return open.has(key) && !around.has(key);
  };
}

function scoreNeighbourhood(knownMap: KnownMap, centre: HexCoord): number {
  const terrainCounts: Record<string, number> = {};
  for (const coord of mapHexesInRange(knownMap, centre, EXPANSION_NEIGHBOURHOOD_RADIUS)) {
    const tile = knownMap.tiles[hexKey(coord)];
    if (!tile) continue;
    terrainCounts[tile.terrain] = (terrainCounts[tile.terrain] ?? 0) + 1;
  }
  return evaluateExpansionTarget(centre, terrainCounts);
}

/**
 * Sites this civilization believes a city could stand on, best first then `hexKey`
 * ascending (a total order, so the result is deterministic).
 *
 * `knownMap` MUST already be fog-bounded -- this performs no visibility filtering of
 * its own.
 *
 * `needsCoastalAccess` adds `COASTAL_ACCESS_RECOVERY_BONUS` to any candidate that is
 * itself coastal (#1107), so a civ with no coastal city prefers regaining sea access.
 *
 * A site on the landmass of one of the `anchors` ranks before any site across water (#1922): a settler walks to the
 * first, while the second needs a crossing the civ may not be able to make. Only three sites are shortlisted, so when
 * the best-scoring ones all lay across water the result held no site a settler could reach, and the civ never planned
 * another city. A site across water is still offered once its own landmass has too few. An untagged tile ranks as home.
 *
 * `pinnedAnchor` keeps a caller's already-committed site in the result even when it has
 * fallen out of the top `limit`, so the caller can decide whether to stay committed. It
 * is appended, so the result can hold up to `limit + 1` entries when the pinned site did
 * not rank into the shortlist on its own.
 */
export function getKnownExpansionSites(
  knownMap: KnownMap,
  knownCityPositions: readonly HexCoord[],
  anchors: readonly HexCoord[],
  limit: number,
  needsCoastalAccess = false,
  pinnedAnchor?: HexCoord,
  held: {
    hexKeys: ReadonlySet<string>;
    walkFrom?: readonly HexCoord[];
    /** #2133: a site a city could not survive on this turn (an enemy in sight can strike it). Tested before the cut. */
    isUnsafe?: (site: HexCoord) => boolean;
    /** #2577: optional wider scan radius when an already-owned settler has no legal site within `EXPANSION_SEARCH_RADIUS`. */
    searchRadius?: number;
  } = { hexKeys: new Set() },
): AIExpansionSite[] {
  if (anchors.length === 0 || limit <= 0) return [];
  const walledByHeld = heldWalledTiles(knownMap, held.walkFrom ?? anchors, held.hexKeys);
  const searchRadius = held.searchRadius ?? EXPANSION_SEARCH_RADIUS;

  const considered = new Map<string, HexCoord>();
  for (const anchor of anchors) {
    for (const coord of mapHexesInRange(knownMap, anchor, searchRadius)) {
      const key = hexKey(coord);
      if (considered.has(key) || !knownMap.tiles[key]) continue;
      considered.set(key, knownMap.tiles[key].coord);
    }
  }
  // A pinned site (the civ's currently in-progress expand target) must stay
  // considered even if a search anchor doesn't happen to cover it -- normally
  // that can't happen (an in-progress target was itself found within radius of
  // an anchor), but this keeps the guarantee independent of that assumption.
  const pinnedKey = pinnedAnchor ? hexKey(pinnedAnchor) : undefined;
  if (pinnedKey && !considered.has(pinnedKey) && knownMap.tiles[pinnedKey]) {
    considered.set(pinnedKey, knownMap.tiles[pinnedKey].coord);
  }

  const sites: AIExpansionSite[] = [];
  for (const [key, coord] of considered) {
    const tile = requireIndex(knownMap.tiles, key);
    if (!isCityCenterTerrain(tile.terrain)) continue;
    // Claimed territory always lies within MAX_CULTURAL_TERRITORY_RADIUS of its city, which is
    // inside MIN_CITY_CENTER_DISTANCE, so a tile the civ sees as claimed is too close to some
    // city even when that city itself is out of sight. Without this, a settler sent to a rival's
    // border tile was refused there and re-sent to the same tile every round.
    if (tile.owner) continue;
    if (walledByHeld?.(key)) continue;
    const tooClose = knownCityPositions.some(city =>
      cityDistance(coord, city, knownMap) < MIN_CITY_CENTER_DISTANCE);
    if (tooClose) continue;
    if (held.isUnsafe?.(coord)) continue;
    const baseScore = scoreNeighbourhood(knownMap, coord);
    const score = needsCoastalAccess && isPositionCoastal(coord, knownMap)
      ? baseScore + COASTAL_ACCESS_RECOVERY_BONUS
      : baseScore;
    sites.push({ anchor: { ...coord }, score });
  }

  const homeRegions = new Set(anchors.flatMap(anchor => entryOf(knownMap.tiles, hexKey(anchor))?.regionKey ?? []));
  const keyed = sites.map(site => {
    const key = hexKey(site.anchor);
    const regionKey = entryOf(knownMap.tiles, key)?.regionKey;
    const acrossWater = regionKey !== undefined && homeRegions.size > 0 && !homeRegions.has(regionKey) ? 1 : 0;
    return { site, key, acrossWater };
  });
  const ranked = keyed.sort((left, right) =>
    left.acrossWater - right.acrossWater
    || right.site.score - left.site.score
    || left.key.localeCompare(right.key)).map(entry => entry.site);
  // shortlist-cut: membership: the pinned site is added if missing; reachable sites already rank first (#1922)
  const shortlisted = ranked.slice(0, limit);
  // #1107 -- guarantee the pinned site is in the result regardless of the
  // limit-based truncation above, so a civ can never be forced off a
  // still-legal, still-reachable, already-committed expand target purely
  // because OTHER sites now outscore it. Additive: never displaces a
  // genuinely top-`limit`-scoring site.
  if (pinnedKey && !shortlisted.some(site => hexKey(site.anchor) === pinnedKey)) {
    const pinnedSite = ranked.find(site => hexKey(site.anchor) === pinnedKey);
    if (pinnedSite) shortlisted.push(pinnedSite);
  }
  return shortlisted;
}
