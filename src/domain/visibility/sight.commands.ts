import type { GameMap, GameState, Unit } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { VisibilityMap, VisibilityState } from './visibility.types';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getWonderVisionBonus } from '@/domain/world';
import { hexKey } from '@/kernel/hex-utils';
import type { Draft } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
import { getTerrainVisionBonus } from './sight.queries';
import { canonicalVisibilityCoord, getVisibilityRange } from './visibility-map.queries';

export function createVisibilityMap(): Draft<VisibilityMap> {
  return { tiles: {}, lastSeen: {} };
}

const CITY_VISION_RANGE = 2;

export interface VisionMoveDiagnostics {
  moves: number;
  incrementalSightHits: number;
  fullSightFallbacks: number;
  sightSourcesVisited: number;
  sightTilesVisited: number;
  incrementalLastSeenHits: number;
  fullLastSeenFallbacks: number;
  lastSeenRecordsRebuilt: number;
  lastSeenUnitsScanned: number;
}

let activeDiagnostics: VisionMoveDiagnostics | null = null;

export function createVisionMoveDiagnostics(): VisionMoveDiagnostics {
  return {
    moves: 0,
    incrementalSightHits: 0,
    fullSightFallbacks: 0,
    sightSourcesVisited: 0,
    sightTilesVisited: 0,
    incrementalLastSeenHits: 0,
    fullLastSeenFallbacks: 0,
    lastSeenRecordsRebuilt: 0,
    lastSeenUnitsScanned: 0,
  };
}

export function getActiveVisionMoveDiagnostics(): VisionMoveDiagnostics | null {
  return activeDiagnostics;
}

export function withVisionMoveDiagnostics<T>(
  fn: (diagnostics: VisionMoveDiagnostics) => T,
): { result: T; diagnostics: VisionMoveDiagnostics } {
  const diagnostics = createVisionMoveDiagnostics();
  const previous = activeDiagnostics;
  activeDiagnostics = diagnostics;
  try {
    const result = fn(diagnostics);
    return { result, diagnostics };
  } finally {
    activeDiagnostics = previous;
  }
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
  /**
   * #2450: tiles that transitioned from non-visible to `'visible'` on an incremental move update.
   * Present only when `updateVisibilityForUnitMove` reused cached sight coverage.
   */
  newlyVisibleKeys?: readonly string[];
}

export interface MoveSightContext {
  readonly civId: string;
  readonly movedUnitId: string;
  readonly preMoveUnitsRef: GameState['units'];
  readonly postMoveUnitsRef: GameState['units'];
  readonly citiesRef: GameState['cities'];
  readonly civCitiesRef: readonly string[];
  readonly completedTechsRef: readonly string[];
  readonly builtNationalProjectsRef: GameState['builtNationalProjects'];
  readonly era: number;
  readonly turn: number;
  readonly autonomyForCivRef: unknown;
  readonly lunarGatewayOwner: string | undefined;
  readonly civType: string;
  readonly customCivilizationsRef: GameState['settings']['customCivilizations'];
  readonly isEliminated: boolean;
}

interface SightFootprint {
  readonly coordKey: string;
  readonly radius: number;
  readonly keys: readonly string[];
  readonly coords: readonly HexCoord[];
}

interface SightCoverageSnapshot {
  readonly mapTiles: GameMap['tiles'];
  readonly mapWidth: number;
  readonly mapHeight: number;
  readonly wrapsHorizontally: boolean;
  readonly tilesRef: VisibilityMap['tiles'];
  readonly counts: ReadonlyMap<string, number>;
  readonly unitFootprints: ReadonlyMap<string, SightFootprint>;
  readonly cityFootprints: readonly SightFootprint[];
  readonly visibleKeys: readonly string[];
  readonly context?: MoveSightContext;
}

function sameMapGeometry(snapshot: SightCoverageSnapshot, map: GameMap): boolean {
  return snapshot.mapTiles === map.tiles
    && snapshot.mapWidth === map.width
    && snapshot.mapHeight === map.height
    && snapshot.wrapsHorizontally === Boolean(map.wrapsHorizontally);
}

const sightCoverageByVisibility = new WeakMap<VisibilityMap, SightCoverageSnapshot>();

/** Propagates cached sight coverage when `toVis` keeps the exact same `tiles` reference (e.g., last-seen update). */
export function carrySightCoverageSnapshot(fromVis: VisibilityMap, toVis: VisibilityMap): void {
  if (fromVis.tiles !== toVis.tiles) return;
  const snapshot = sightCoverageByVisibility.get(fromVis);
  if (snapshot) {
    sightCoverageByVisibility.set(toVis, snapshot);
  }
}

function isSightBearingUnit(unit: Unit): boolean {
  return !unit.airBase
    && !unit.transportId
    && !(typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0));
}

function computeUnitRadius(
  unit: Unit,
  unitPosition: HexCoord,
  map: GameMap,
  getVisionBonus?: (unit: Unit) => number,
): number {
  const def = UNIT_DEFINITIONS[unit.type];
  const unitTile = map.tiles[hexKey(unitPosition)];
  const bonus = unitTile ? getTerrainVisionBonus(unitTile.terrain) : 0;
  const wonderBonus = unitTile?.wonder ? getWonderVisionBonus(unitTile.wonder) : 0;
  const techBonus = getVisionBonus ? getVisionBonus(unit) : 0;
  return def.visionRange + bonus + wonderBonus + techBonus;
}

function computeFootprint(center: HexCoord, radius: number, map: GameMap): SightFootprint {
  const canonicalCenter = canonicalVisibilityCoord(center, map);
  const visible = getVisibilityRange(canonicalCenter, radius, map);
  if (activeDiagnostics) {
    activeDiagnostics.sightSourcesVisited += 1;
    activeDiagnostics.sightTilesVisited += visible.length;
  }
  const keys: string[] = [];
  const coords: HexCoord[] = [];
  const seen = new Set<string>();
  for (const coord of visible) {
    const canonical = canonicalVisibilityCoord(coord, map);
    const key = hexKey(canonical);
    if (!map.tiles[key] || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
    coords.push(canonical);
  }
  return {
    coordKey: hexKey(canonicalCenter),
    radius,
    keys,
    coords,
  };
}

function computeUnitFootprint(
  unit: Unit,
  map: GameMap,
  getVisionBonus?: (unit: Unit) => number,
): SightFootprint | null {
  if (!isSightBearingUnit(unit)) return null;
  const unitPosition = canonicalVisibilityCoord(unit.position, map);
  const radius = computeUnitRadius(unit, unitPosition, map, getVisionBonus);
  return computeFootprint(unitPosition, radius, map);
}

function matchesMoveSightContext(
  previous: MoveSightContext | undefined,
  current: MoveSightContext,
): boolean {
  if (!previous) return false;
  return previous.civId === current.civId
    && previous.postMoveUnitsRef === current.preMoveUnitsRef
    && previous.citiesRef === current.citiesRef
    && previous.civCitiesRef === current.civCitiesRef
    && previous.completedTechsRef === current.completedTechsRef
    && previous.builtNationalProjectsRef === current.builtNationalProjectsRef
    && previous.era === current.era
    && previous.turn === current.turn
    && previous.autonomyForCivRef === current.autonomyForCivRef
    && previous.lunarGatewayOwner === current.lunarGatewayOwner
    && previous.civType === current.civType
    && previous.customCivilizationsRef === current.customCivilizationsRef
    && previous.isEliminated === current.isEliminated;
}

function canReuseSnapshotForSingleUnitMove(
  previous: SightCoverageSnapshot,
  movedUnitId: string,
  units: readonly Unit[],
  map: GameMap,
  cityPositions: readonly HexCoord[],
  getVisionBonus?: (unit: Unit) => number,
  getCityVisionBonus?: (cityPosition: HexCoord) => number,
): boolean {
  if (cityPositions.length !== previous.cityFootprints.length) return false;
  for (let index = 0; index < cityPositions.length; index++) {
    const cityPos = requireIndex(cityPositions, index);
    const prevCity = requireIndex(previous.cityFootprints, index);
    const coordKey = hexKey(canonicalVisibilityCoord(cityPos, map));
    const radius = CITY_VISION_RANGE + (getCityVisionBonus ? getCityVisionBonus(cityPos) : 0);
    if (prevCity.coordKey !== coordKey || prevCity.radius !== radius) return false;
  }

  let matchedOtherUnits = 0;
  for (const unit of units) {
    if (unit.id === movedUnitId) continue;
    if (!isSightBearingUnit(unit)) continue;
    const prevUnit = previous.unitFootprints.get(unit.id);
    if (!prevUnit) return false;
    const unitPosition = canonicalVisibilityCoord(unit.position, map);
    const coordKey = hexKey(unitPosition);
    const radius = computeUnitRadius(unit, unitPosition, map, getVisionBonus);
    if (prevUnit.coordKey !== coordKey || prevUnit.radius !== radius) return false;
    matchedOtherUnits += 1;
  }

  const expectedOtherUnits = previous.unitFootprints.size - (previous.unitFootprints.has(movedUnitId) ? 1 : 0);
  return matchedOtherUnits === expectedOtherUnits;
}

function buildFullVisibility(
  vis: VisibilityMap,
  units: readonly Unit[],
  map: GameMap,
  cityPositions: readonly HexCoord[],
  getVisionBonus?: (unit: Unit) => number,
  getCityVisionBonus?: (cityPosition: HexCoord) => number,
  context?: MoveSightContext,
): VisibilityUpdate {
  // Downgrade all 'visible' to 'fog' into a fresh tiles object.
  const existingKeys = Object.keys(vis.tiles);
  if (activeDiagnostics) {
    activeDiagnostics.sightTilesVisited += existingKeys.length;
  }
  const tiles: Record<string, VisibilityState> = {};
  for (const key of existingKeys) {
    tiles[key] = vis.tiles[key] === 'visible' ? 'fog' : requireIndex(vis.tiles, key);
  }
  const nextVis: VisibilityMap = { ...vis, tiles };

  const newlyRevealed: HexCoord[] = [];
  const visibleKeys: string[] = [];
  const counts = new Map<string, number>();
  const unitFootprints = new Map<string, SightFootprint>();
  const cityFootprints: SightFootprint[] = [];

  const applyFootprint = (footprint: SightFootprint) => {
    for (let index = 0; index < footprint.keys.length; index++) {
      const key = requireIndex(footprint.keys, index);
      const prevCount = counts.get(key) ?? 0;
      counts.set(key, prevCount + 1);
      if (prevCount > 0) continue;

      const prev = tiles[key];
      tiles[key] = 'visible';
      visibleKeys.push(key);
      if (!prev || prev === 'unexplored') {
        newlyRevealed.push(requireIndex(footprint.coords, index));
      }
    }
  };

  for (const unit of units) {
    const footprint = computeUnitFootprint(unit, map, getVisionBonus);
    if (!footprint) continue;
    unitFootprints.set(unit.id, footprint);
    applyFootprint(footprint);
  }

  for (const cityPos of cityPositions) {
    const radius = CITY_VISION_RANGE + (getCityVisionBonus ? getCityVisionBonus(cityPos) : 0);
    const footprint = computeFootprint(cityPos, radius, map);
    cityFootprints.push(footprint);
    applyFootprint(footprint);
  }

  sightCoverageByVisibility.set(nextVis, {
    mapTiles: map.tiles,
    mapWidth: map.width,
    mapHeight: map.height,
    wrapsHorizontally: Boolean(map.wrapsHorizontally),
    tilesRef: tiles,
    counts,
    unitFootprints,
    cityFootprints,
    visibleKeys,
    context,
  });

  return { visibility: nextVis, newlyRevealed, visibleKeys };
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
  return buildFullVisibility(vis, units, map, cityPositions, getVisionBonus, getCityVisionBonus);
}

/**
 * #2450: updates visibility after a single unit move by reusing cached per-tile sight coverage
 * when all other sight sources are unchanged, falling back to full recomputation whenever inputs
 * are absent or uncertain. Pure: never mutates `vis` or cached snapshots.
 */
export function updateVisibilityForUnitMove(
  vis: VisibilityMap,
  movedUnit: Unit,
  getAllUnits: () => readonly Unit[],
  map: GameMap,
  getCityPositions: () => readonly HexCoord[],
  getVisionBonus: ((unit: Unit) => number) | undefined,
  getCityVisionBonus: ((cityPosition: HexCoord) => number) | undefined,
  context: MoveSightContext,
): VisibilityUpdate {
  if (activeDiagnostics) {
    activeDiagnostics.moves += 1;
  }

  const prev = sightCoverageByVisibility.get(vis);
  const prevMatchesMapAndTiles = prev !== undefined
    && sameMapGeometry(prev, map)
    && prev.tilesRef === vis.tiles;
  const canReuseByContext = prevMatchesMapAndTiles
    && matchesMoveSightContext(prev.context, context);

  let canReuse = canReuseByContext;
  let cachedUnits: readonly Unit[] | undefined;
  let cachedCities: readonly HexCoord[] | undefined;

  if (!canReuse && prevMatchesMapAndTiles) {
    cachedUnits = getAllUnits();
    cachedCities = getCityPositions();
    canReuse = canReuseSnapshotForSingleUnitMove(
      prev,
      context.movedUnitId,
      cachedUnits,
      map,
      cachedCities,
      getVisionBonus,
      getCityVisionBonus,
    );
  }

  if (!canReuse || !prev) {
    if (activeDiagnostics) {
      activeDiagnostics.fullSightFallbacks += 1;
    }
    return buildFullVisibility(
      vis,
      cachedUnits ?? getAllUnits(),
      map,
      cachedCities ?? getCityPositions(),
      getVisionBonus,
      getCityVisionBonus,
      context,
    );
  }

  if (activeDiagnostics) {
    activeDiagnostics.incrementalSightHits += 1;
  }

  const oldFootprint = prev.unitFootprints.get(context.movedUnitId);
  const newFootprint = computeUnitFootprint(movedUnit, map, getVisionBonus);

  if (
    oldFootprint
    && newFootprint
    && oldFootprint.coordKey === newFootprint.coordKey
    && oldFootprint.radius === newFootprint.radius
  ) {
    const nextVis: VisibilityMap = { ...vis };
    sightCoverageByVisibility.set(nextVis, {
      ...prev,
      context,
    });
    return {
      visibility: nextVis,
      newlyRevealed: [],
      visibleKeys: prev.visibleKeys,
      newlyVisibleKeys: [],
    };
  }

  const oldKeys = oldFootprint?.keys ?? [];
  const newKeys = newFootprint?.keys ?? [];
  const newCoords = newFootprint?.coords ?? [];
  const oldKeySet = new Set(oldKeys);
  const newKeySet = new Set(newKeys);

  const counts = new Map(prev.counts);
  const newlyFoggedKeys: string[] = [];
  const newlyVisibleKeys: string[] = [];
  const newlyRevealed: HexCoord[] = [];

  for (const key of oldKeys) {
    if (newKeySet.has(key)) continue;
    const nextCount = (counts.get(key) ?? 0) - 1;
    if (nextCount <= 0) {
      counts.delete(key);
      newlyFoggedKeys.push(key);
    } else {
      counts.set(key, nextCount);
    }
  }

  for (let index = 0; index < newKeys.length; index++) {
    const key = requireIndex(newKeys, index);
    if (oldKeySet.has(key)) continue;
    const prevCount = counts.get(key) ?? 0;
    counts.set(key, prevCount + 1);
    if (prevCount === 0) {
      newlyVisibleKeys.push(key);
      const prevTileState = vis.tiles[key];
      if (!prevTileState || prevTileState === 'unexplored') {
        newlyRevealed.push(requireIndex(newCoords, index));
      }
    }
  }

  let nextTiles: VisibilityMap['tiles'];
  let nextVisibleKeys: readonly string[];
  if (newlyFoggedKeys.length === 0 && newlyVisibleKeys.length === 0) {
    nextTiles = vis.tiles;
    nextVisibleKeys = prev.visibleKeys;
  } else {
    const updatedTiles: Record<string, VisibilityState> = { ...vis.tiles };
    for (const key of newlyFoggedKeys) {
      updatedTiles[key] = 'fog';
    }
    for (const key of newlyVisibleKeys) {
      updatedTiles[key] = 'visible';
    }
    nextTiles = updatedTiles;
    nextVisibleKeys = Array.from(counts.keys());
  }

  const nextUnitFootprints = new Map(prev.unitFootprints);
  if (newFootprint) {
    nextUnitFootprints.set(context.movedUnitId, newFootprint);
  } else {
    nextUnitFootprints.delete(context.movedUnitId);
  }

  const nextVis: VisibilityMap = { ...vis, tiles: nextTiles };
  sightCoverageByVisibility.set(nextVis, {
    mapTiles: map.tiles,
    mapWidth: map.width,
    mapHeight: map.height,
    wrapsHorizontally: Boolean(map.wrapsHorizontally),
    tilesRef: nextTiles,
    counts,
    unitFootprints: nextUnitFootprints,
    cityFootprints: prev.cityFootprints,
    visibleKeys: nextVisibleKeys,
    context,
  });

  return {
    visibility: nextVis,
    newlyRevealed,
    visibleKeys: nextVisibleKeys,
    newlyVisibleKeys,
  };
}
