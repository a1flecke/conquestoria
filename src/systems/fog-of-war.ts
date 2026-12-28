import type { Draft } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
import type { VisibilityMap, VisibilityState, HexCoord, Unit, GameMap, GameState } from '@/core/types';
import { hexKey, mapDistance, mapHexesInRange, mapNeighbors, wrapHexCoord } from '@/kernel/hex-utils';
// #1025 MR4: import from the catalog leaf, not the unit-system barrel — the barrel
// re-exports unit-movement-queries, which imports unit-movement-validation, which
// imports this module. Going through the leaf keeps that graph acyclic.
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getWonderVisionBonus } from './wonder-system';
import { resolveCivDefinition, withMajorCiv } from '@/domain/civs';

export function createVisibilityMap(): Draft<VisibilityMap> {
  return { tiles: {}, lastSeen: {} };
}

export function getVisibility(vis: VisibilityMap | undefined, coord: HexCoord): VisibilityState {
  return vis?.tiles[hexKey(coord)] ?? 'unexplored';
}

export function isVisible(vis: VisibilityMap, coord: HexCoord): boolean {
  return getVisibility(vis, coord) === 'visible';
}

export function isFog(vis: VisibilityMap, coord: HexCoord): boolean {
  return getVisibility(vis, coord) === 'fog';
}

export function isUnexplored(vis: VisibilityMap, coord: HexCoord): boolean {
  return getVisibility(vis, coord) === 'unexplored';
}

const UNBOUNDED_FLAT_MAP = { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER, wrapsHorizontally: false } as const;

function getVisibilityRange(center: HexCoord, range: number, map?: GameMap): HexCoord[] {
  return mapHexesInRange(map ?? UNBOUNDED_FLAT_MAP, center, range);
}

function canonicalVisibilityCoord(coord: HexCoord, map?: GameMap): HexCoord {
  return map?.wrapsHorizontally ? wrapHexCoord(coord, map.width) : coord;
}

const CITY_VISION_RANGE = 2;

/**
 * The civilization bonus to a city's own sight (#1692 A6): England "Rule Britannia" and the custom Naval Supremacy
 * trait see farther from coastal cities. Returns undefined for every other civilization, so callers pay nothing.
 * Every `updateVisibility` caller that passes city positions passes this too.
 */
export function getCivCityVisionBonus(
  state: GameState,
  civId: string,
): ((cityPosition: HexCoord) => number) | undefined {
  const bonus = resolveCivDefinition(state, state.civilizations[civId]?.civType ?? '')?.bonusEffect;
  if (bonus?.type !== 'naval_bonus' || bonus.visionBonus <= 0) return undefined;
  const map = state.map;
  return (cityPosition) => {
    const center = canonicalVisibilityCoord(cityPosition, map);
    const neighbors = mapNeighbors(map, center);
    const coastal = neighbors.some(coord => {
      const terrain = map.tiles[hexKey(coord)]?.terrain;
      return terrain === 'ocean' || terrain === 'coast';
    });
    return coastal ? bonus.visionBonus : 0;
  };
}

/** What `updateVisibility` returns. */
export interface VisibilityUpdate {
  visibility: VisibilityMap;
  /** Tiles that were unexplored and are now visible. */
  newlyRevealed: HexCoord[];
  /**
   * #1934: every key `visibility.tiles` holds as `'visible'`, once each, in the order they were revealed. The update
   * downgrades every earlier `'visible'` to `'fog'`, so these are exactly the tiles this update revealed.
   */
  visibleKeys: readonly string[];
}

/**
 * Recalculates visibility for a player based on their units and cities.
 * Pure: returns a new `VisibilityMap` plus newly revealed tiles (were
 * unexplored, now visible); the input map is never mutated.
 */
export function updateVisibility(
  vis: VisibilityMap,
  units: readonly Unit[],
  map: GameMap,
  cityPositions: HexCoord[] = [],
  getVisionBonus?: (unit: Unit) => number,
  getCityVisionBonus?: (cityPosition: HexCoord) => number,
): VisibilityUpdate {
  // Downgrade all 'visible' to 'fog' into a fresh tiles object.
  const tiles: Record<string, VisibilityState> = {};
  for (const key of Object.keys(vis.tiles)) {
    tiles[key] = vis.tiles[key] === 'visible' ? 'fog' : requireIndex(vis.tiles, key);
  }
  const nextVis: VisibilityMap = { ...vis, tiles };

  const newlyRevealed: HexCoord[] = [];
  const visibleKeys: string[] = [];

  const revealTile = (coord: HexCoord) => {
    const canonical = canonicalVisibilityCoord(coord, map);
    const key = hexKey(canonical);
    if (!map.tiles[key]) return; // off map

    const prev = tiles[key];
    if (prev === 'visible') return;
    tiles[key] = 'visible';
    visibleKeys.push(key);
    if (!prev || prev === 'unexplored') {
      newlyRevealed.push(canonical);
    }
  };

  // Reveal around each unit
  for (const unit of units) {
    if (unit.airBase || unit.transportId || (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))) continue;
    const def = UNIT_DEFINITIONS[unit.type];
    const visionRange = def.visionRange;

    // Check if unit is on elevated terrain for bonus
    const unitPosition = canonicalVisibilityCoord(unit.position, map);
    const unitTile = map.tiles[hexKey(unitPosition)];
    const bonus = unitTile ? getTerrainVisionBonus(unitTile.terrain) : 0;
    const wonderBonus = unitTile?.wonder ? getWonderVisionBonus(unitTile.wonder) : 0;
    const techBonus = getVisionBonus ? getVisionBonus(unit) : 0;

    const visible = getVisibilityRange(unitPosition, visionRange + bonus + wonderBonus + techBonus, map);
    for (const coord of visible) {
      revealTile(coord);
    }
  }

  // Reveal around each city (vision range 2)
  for (const cityPos of cityPositions) {
    const visible = getVisibilityRange(
      canonicalVisibilityCoord(cityPos, map),
      CITY_VISION_RANGE + (getCityVisionBonus ? getCityVisionBonus(cityPos) : 0),
      map,
    );
    for (const coord of visible) {
      revealTile(coord);
    }
  }

  return { visibility: nextVis, newlyRevealed, visibleKeys };
}

export function getTerrainVisionBonus(terrain: string): number {
  if (terrain === 'hills') return 1;
  if (terrain === 'jungle') return -1;
  return 0;
}

function landReachableFromCity(
  cityCoord: HexCoord,
  radius: number,
  mapTiles: GameMap['tiles'],
  map: GameMap,
): Set<string> {
  const startKey = hexKey(cityCoord);
  const reachable = new Set<string>([startKey]);
  const visited = new Set<string>([startKey]);
  const queue: Array<{ coord: HexCoord; steps: number }> = [{ coord: cityCoord, steps: 0 }];
  while (queue.length > 0) {
    const { coord, steps } = queue.shift()!;
    if (steps >= radius) continue;
    const neighbors = mapNeighbors(map, coord);
    for (const neighbor of neighbors) {
      const k = hexKey(neighbor);
      if (visited.has(k)) continue;
      visited.add(k);
      const tile = mapTiles[k];
      if (!tile) continue;
      if (tile.terrain === 'ocean' || tile.terrain === 'coast') continue;
      reachable.add(k);
      queue.push({ coord: neighbor, steps: steps + 1 });
    }
  }
  return reachable;
}

/** `vis` with every minor-civ city beside explored land visible; the same object when none is revealed. */
export function revealMinorCivCities(
  vis: VisibilityMap,
  mcCityPositions: readonly HexCoord[],
  map?: GameMap,
): VisibilityMap {
  const revealed: Record<string, VisibilityState> = {};
  const at = (key: string): VisibilityState | undefined => revealed[key] ?? vis.tiles[key];
  for (const cityPos of mcCityPositions) {
    const cityCoord = map ? canonicalVisibilityCoord(cityPos, map) : cityPos;
    const key = hexKey(cityCoord);
    if (at(key) === 'visible') continue;

    let anyExplored: boolean;
    if (map) {
      const reachable = landReachableFromCity(cityCoord, 2, map.tiles, map);
      anyExplored = [...reachable].some(k => at(k) === 'fog' || at(k) === 'visible');
    } else {
      const nearby = getVisibilityRange(cityCoord, 2, map);
      anyExplored = nearby.some(h => {
        const k = hexKey(h);
        return at(k) === 'fog' || at(k) === 'visible';
      });
    }

    if (anyExplored) revealed[key] = 'visible';
  }
  return withRevealedTiles(vis, revealed);
}

/** `vis` with `revealed` laid over its tiles; the same object when there is nothing to reveal. */
function withRevealedTiles(vis: VisibilityMap, revealed: Readonly<Record<string, VisibilityState>>): VisibilityMap {
  return Object.keys(revealed).length === 0 ? vis : { ...vis, tiles: { ...vis.tiles, ...revealed } };
}

/** `vis` with everything within two tiles of `positions` visible; the same object when nothing changes. */
export function applySharedVision(
  vis: VisibilityMap,
  positions: readonly HexCoord[],
  map: GameMap,
): VisibilityMap {
  const revealed: Record<string, VisibilityState> = {};
  for (const pos of positions) {
    const range = getVisibilityRange(canonicalVisibilityCoord(pos, map), 2, map);
    for (const hex of range) {
      const key = hexKey(hex);
      if (map.tiles[key] && vis.tiles[key] !== 'visible') revealed[key] = 'visible';
    }
  }
  return withRevealedTiles(vis, revealed);
}

/** Applies owner-scoped, one-turn reconnaissance without recording permanent intel. */
export function applyReconReveals(state: GameState, viewerCivId: string): GameState {
  const civ = state.civilizations[viewerCivId];
  const visibility = civ?.visibility;
  if (!visibility) return state;

  let tiles: Record<string, VisibilityState> | undefined;
  for (const reveal of state.reconReveals ?? []) {
    if (reveal.ownerCivId !== viewerCivId || reveal.expiresAtTurn !== state.turn) continue;
    for (const coord of getVisibilityRange(reveal.center, reveal.range, state.map)) {
      const canonical = canonicalVisibilityCoord(coord, state.map);
      const key = hexKey(canonical);
      if (!state.map.tiles[key]) continue;
      if (!tiles) tiles = { ...visibility.tiles };
      tiles[key] = 'visible';
    }
  }

  if (!tiles) return state;
  return withMajorCiv(state, viewerCivId, current => ({
    ...current,
    visibility: { ...visibility, tiles },
  }));
}

export function applySatelliteSurveillance(
  state: GameState,
  viewerCivId: string,
  targetCivId: string,
): GameState {
  const viewer = state.civilizations[viewerCivId];
  const visibility = viewer?.visibility;
  if (!visibility) return state;

  let nextTiles: Record<string, VisibilityState> | null = null;
  for (const [key, tile] of Object.entries(state.map.tiles)) {
    if (tile.owner === targetCivId && visibility.tiles[key] !== 'visible') {
      nextTiles ??= { ...visibility.tiles };
      nextTiles[key] = 'visible';
    }
  }
  if (!nextTiles) return state;

  return withMajorCiv(state, viewerCivId, current => ({
    ...current,
    visibility: {
      ...visibility,
      tiles: nextTiles,
    },
  }));
}

/**
 * mass-surveillance: reveals the current tile of every unit owned by a civ the viewer is at war
 * with — positions only, not map-wide vision. Never reveals the viewer's own units or units of
 * civs it isn't at war with.
 */
export function applyMassSurveillanceReveal(state: GameState, viewerCivId: string): GameState {
  const viewer = state.civilizations[viewerCivId];
  const visibility = viewer?.visibility;
  if (!visibility) return state;

  const atWarWith = new Set(viewer.diplomacy.atWarWith);
  if (atWarWith.size === 0) return state;

  let nextTiles: Record<string, VisibilityState> | null = null;
  for (const unit of Object.values(state.units)) {
    if (unit.owner === viewerCivId) continue;
    if (!atWarWith.has(unit.owner)) continue;
    const coord = canonicalVisibilityCoord(unit.position, state.map);
    const key = hexKey(coord);
    if (state.map.tiles[key] && visibility.tiles[key] !== 'visible') {
      nextTiles ??= { ...visibility.tiles };
      nextTiles[key] = 'visible';
    }
  }
  if (!nextTiles) return state;

  return withMajorCiv(state, viewerCivId, current => ({
    ...current,
    visibility: {
      ...visibility,
      tiles: nextTiles,
    },
  }));
}

export function isForestConcealedUnit(
  state: GameState,
  viewerCivId: string,
  unit: Unit,
): boolean {
  if (unit.owner === viewerCivId) {
    return false;
  }

  const ownerBonus = resolveCivDefinition(state, state.civilizations[unit.owner]?.civType ?? '')?.bonusEffect;
  if (ownerBonus?.type !== 'forest_guardians' || !ownerBonus.concealmentInForest) {
    return false;
  }

  const unitPosition = canonicalVisibilityCoord(unit.position, state.map);
  const tile = state.map.tiles[hexKey(unitPosition)];
  if (tile?.terrain !== 'forest') {
    return false;
  }

  // #2311: a viewer with no civilization record (beasts, pirates, barbarians, city-states) is still a viewer. It sees
  // into the forest only from beside it, like anyone else.
  const viewer = state.civilizations[viewerCivId];
  const viewerUnits = viewer
    ? viewer.units.map(unitId => state.units[unitId]).filter(Boolean)
    : Object.values(state.units).filter(candidate => candidate.owner === viewerCivId && !candidate.transportId);
  const hasAdjacentUnit = viewerUnits
    .some(viewerUnit => mapDistance(
      state.map,
      canonicalVisibilityCoord(viewerUnit!.position, state.map),
      unitPosition,
    ) <= 1);
  if (hasAdjacentUnit) {
    return false;
  }

  const viewerCities = viewer
    ? viewer.cities.map(cityId => state.cities[cityId]).filter(Boolean)
    : Object.values(state.cities).filter(city => city.owner === viewerCivId);
  const hasAdjacentCity = viewerCities
    .some(city => mapDistance(
      state.map,
      canonicalVisibilityCoord(city!.position, state.map),
      unitPosition,
    ) <= 1);
  return !hasAdjacentCity;
}
