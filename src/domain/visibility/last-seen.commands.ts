import type { City, GameMap, GameState, HexTile, Unit } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { LastSeenTilePresentation, LastSeenUnitPresentation, VisibilityMap } from './visibility.types';
import { getMajorCiv, resolveCivDefinition, withMajorCiv } from '@/domain/civs';
import { getBeastHabitat, isSpyUnitType, UNIT_DEFINITIONS } from '@/domain/roster';
import { mapTileCoordKeys, mapTileKeys } from '@/domain/world';
import { hexKey, mapDistance, wrapHexCoord } from '@/kernel/hex-utils';
import { BEAST_OWNER } from '@/kernel/owner-kind';
import { entryOf, requireIndex } from '@/kernel/record-entry';
import { projectUnitForPlayer } from './apparent-units.queries';
import { isSubmarineType, isUnitConcealedFrom } from './concealment.queries';
import {
  createLastSeenTilePresentation,
  createTilePresentation,
  healthBand,
  indexCitiesByTile,
  visibleUnitsByTile,
} from './last-seen.queries';
import {
  carrySightCoverageSnapshot,
  getActiveVisionMoveDiagnostics,
  type VisibilityUpdate,
} from './sight.commands';
import { canInspectUnitForViewer } from './viewer-intel.queries';
import { canonicalVisibilityCoord, isFog } from './visibility-map.queries';

type CityAtTile = (tileKey: string) => City | undefined;

interface SensitiveForeignUnit {
  readonly tileKey: string;
  readonly position: HexCoord;
  readonly kind: 'submarine' | 'beast' | 'forest' | 'spy';
}

interface LastSeenMoveBaseline {
  readonly viewerId: string;
  readonly turn: number;
  readonly mapTiles: GameMap['tiles'];
  readonly mapWidth: number;
  readonly mapHeight: number;
  readonly wrapsHorizontally: boolean;
  readonly cities: GameState['cities'];
  readonly units: GameState['units'];
  readonly espionage: GameState['espionage'];
  readonly patrolReveals: GameState['patrolReveals'];
  readonly customCivilizations: GameState['settings']['customCivilizations'];
  readonly completedTechsByCiv: ReadonlyMap<string, readonly string[]>;
  readonly civTypesByCiv: ReadonlyMap<string, string>;
  readonly lastSeenRef: Record<string, LastSeenTilePresentation>;
  readonly tilesRef: VisibilityMap['tiles'];
  readonly cityAt: CityAtTile;
  readonly activeUnitsByTile: ReadonlyMap<string, readonly Unit[]>;
  readonly sensitiveForeignUnits: readonly SensitiveForeignUnit[];
}

const lastSeenBaselineByVisibility = new WeakMap<VisibilityMap, LastSeenMoveBaseline>();
const ownKeyedMapCache = new WeakMap<GameMap['tiles'], boolean>();

function isOwnKeyedMap(tiles: GameMap['tiles']): boolean {
  const cached = ownKeyedMapCache.get(tiles);
  if (cached !== undefined) return cached;
  let allOwnKeyed = true;
  for (const [key, tile] of Object.entries(tiles)) {
    if (hexKey(tile.coord) !== key) {
      allOwnKeyed = false;
      break;
    }
  }
  ownKeyedMapCache.set(tiles, allOwnKeyed);
  return allOwnKeyed;
}

function unitTileKey(unit: Unit, map: GameMap): string {
  const position = map.wrapsHorizontally ? wrapHexCoord(unit.position, map.width) : unit.position;
  return hexKey(position);
}

function isActiveMapUnit(unit: Unit): boolean {
  return !unit.transportId && !(typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0));
}

function buildBaselineIndexes(
  state: GameState,
  viewerId: string,
): {
  activeUnitsByTile: Map<string, Unit[]>;
  sensitiveForeignUnits: SensitiveForeignUnit[];
} {
  const activeUnitsByTile = new Map<string, Unit[]>();
  const sensitiveForeignUnits: SensitiveForeignUnit[] = [];
  const forestOwnerCache = new Map<string, boolean>();
  const map = state.map;

  for (const unit of Object.values(state.units)) {
    if (!isActiveMapUnit(unit)) continue;
    const key = unitTileKey(unit, map);
    const bucket = activeUnitsByTile.get(key);
    if (bucket) bucket.push(unit);
    else activeUnitsByTile.set(key, [unit]);

    if (unit.owner === viewerId) continue;

    if (isSubmarineType(unit.type) && !unit.revealedThisTurn) {
      sensitiveForeignUnits.push({ tileKey: key, position: unit.position, kind: 'submarine' });
      continue;
    }
    if (unit.owner === BEAST_OWNER && getBeastHabitat(unit.type)?.concealedInHabitat) {
      sensitiveForeignUnits.push({ tileKey: key, position: unit.position, kind: 'beast' });
      continue;
    }

    let isForestOwner = forestOwnerCache.get(unit.owner);
    if (isForestOwner === undefined) {
      const bonus = resolveCivDefinition(state, state.civilizations[unit.owner]?.civType ?? '')?.bonusEffect;
      isForestOwner = bonus?.type === 'forest_guardians' && Boolean(bonus.concealmentInForest);
      forestOwnerCache.set(unit.owner, isForestOwner);
    }
    if (isForestOwner) {
      const canonical = canonicalVisibilityCoord(unit.position, map);
      if (map.tiles[hexKey(canonical)]?.terrain === 'forest') {
        sensitiveForeignUnits.push({ tileKey: key, position: unit.position, kind: 'forest' });
      }
    }

    const spy = state.espionage?.[unit.owner]?.spies[unit.id];
    if (spy?.disguiseAs && spy.status === 'idle') {
      sensitiveForeignUnits.push({ tileKey: key, position: unit.position, kind: 'spy' });
    }
  }

  return { activeUnitsByTile, sensitiveForeignUnits };
}

function captureCivMetadata(state: GameState): {
  completedTechsByCiv: Map<string, readonly string[]>;
  civTypesByCiv: Map<string, string>;
} {
  const completedTechsByCiv = new Map<string, readonly string[]>();
  const civTypesByCiv = new Map<string, string>();
  for (const [id, civ] of Object.entries(state.civilizations)) {
    completedTechsByCiv.set(id, civ.techState.completed);
    civTypesByCiv.set(id, civ.civType);
  }
  return { completedTechsByCiv, civTypesByCiv };
}

function sameCivMetadata(baseline: LastSeenMoveBaseline, state: GameState): boolean {
  const civEntries = Object.entries(state.civilizations);
  if (civEntries.length !== baseline.completedTechsByCiv.size) return false;
  for (const [id, civ] of civEntries) {
    if (baseline.completedTechsByCiv.get(id) !== civ.techState.completed) return false;
    if (baseline.civTypesByCiv.get(id) !== civ.civType) return false;
  }
  return true;
}

function sameUnitPresentationState(prevUnit: Unit, nextUnit: Unit): boolean {
  if (prevUnit === nextUnit) return true;
  if (
    prevUnit.owner !== nextUnit.owner
    || prevUnit.type !== nextUnit.type
    || prevUnit.position.q !== nextUnit.position.q
    || prevUnit.position.r !== nextUnit.position.r
    || prevUnit.transportId !== nextUnit.transportId
    || prevUnit.revealedThisTurn !== nextUnit.revealedThisTurn
    || isActiveMapUnit(prevUnit) !== isActiveMapUnit(nextUnit)
    || healthBand(prevUnit.health) !== healthBand(nextUnit.health)
  ) {
    return false;
  }
  const prevBase = prevUnit.airBase;
  const nextBase = nextUnit.airBase;
  if (prevBase === nextBase) return true;
  if (!prevBase || !nextBase || prevBase.kind !== nextBase.kind) return false;
  if (prevBase.kind === 'city' && nextBase.kind === 'city') return prevBase.cityId === nextBase.cityId;
  if (prevBase.kind === 'carrier' && nextBase.kind === 'carrier') return prevBase.unitId === nextBase.unitId;
  return false;
}

function unitsPresentationUnchanged(
  prevUnits: GameState['units'],
  nextUnits: GameState['units'],
): boolean {
  if (prevUnits === nextUnits) return true;
  const prevKeys = Object.keys(prevUnits);
  const nextKeys = Object.keys(nextUnits);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const id of prevKeys) {
    const prevUnit = prevUnits[id];
    const nextUnit = nextUnits[id];
    if (!prevUnit || !nextUnit || !sameUnitPresentationState(prevUnit, nextUnit)) {
      return false;
    }
  }
  return true;
}

function sameShallowRecord<T>(
  prev: Readonly<Record<string, T>> | undefined,
  next: Readonly<Record<string, T>> | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (prev[key] !== next[key]) return false;
  }
  return true;
}

function customCivilizationsOf(
  stateLike: { readonly settings?: { readonly customCivilizations?: GameState['settings']['customCivilizations'] } },
): GameState['settings']['customCivilizations'] {
  return stateLike.settings?.customCivilizations;
}

function attachMoveBaseline(
  state: GameState,
  viewerId: string,
  visibility: VisibilityMap,
  lastSeenRef: Record<string, LastSeenTilePresentation>,
  cityAt: CityAtTile,
): void {
  if (!isOwnKeyedMap(state.map.tiles)) return;
  const { activeUnitsByTile, sensitiveForeignUnits } = buildBaselineIndexes(state, viewerId);
  const { completedTechsByCiv, civTypesByCiv } = captureCivMetadata(state);
  lastSeenBaselineByVisibility.set(visibility, {
    viewerId,
    turn: state.turn,
    mapTiles: state.map.tiles,
    mapWidth: state.map.width,
    mapHeight: state.map.height,
    wrapsHorizontally: Boolean(state.map.wrapsHorizontally),
    cities: state.cities,
    units: state.units,
    espionage: state.espionage,
    patrolReveals: state.patrolReveals,
    customCivilizations: customCivilizationsOf(state),
    completedTechsByCiv,
    civTypesByCiv,
    lastSeenRef,
    tilesRef: visibility.tiles,
    cityAt,
    activeUnitsByTile,
    sensitiveForeignUnits,
  });
}

function projectUnitsOnTile(
  state: GameState,
  viewerId: string,
  candidates: readonly Unit[] | undefined,
): LastSeenUnitPresentation[] {
  if (!candidates || candidates.length === 0) return [];
  const diagnostics = getActiveVisionMoveDiagnostics();
  const presentations: LastSeenUnitPresentation[] = [];
  for (const candidate of candidates) {
    if (diagnostics) diagnostics.lastSeenUnitsScanned += 1;
    const projected = projectUnitForPlayer(candidate, state, viewerId);
    if (!projected || projected.transportId) continue;
    if (!canInspectUnitForViewer(state, viewerId, projected.id)) continue;
    if (isUnitConcealedFrom(state, projected, viewerId)) continue;
    presentations.push({
      id: projected.id,
      owner: projected.owner,
      type: projected.type,
      healthBand: healthBand(projected.health),
    });
  }
  if (presentations.length > 1) {
    presentations.sort((left, right) => left.id.localeCompare(right.id));
  }
  return presentations;
}

/**
 * Records what `viewerId` sees now in its last-seen memory: every tile its visibility holds as `'visible'` gets a fresh
 * presentation, in map key order.
 *
 * #1934: pass the `updateVisibility` result that produced the civilization's current visibility, and only the tiles it
 * revealed are visited instead of all 6,400 map tiles. It is used only while the state still holds that very
 * visibility object (so its tiles are exactly the revealed keys) and each revealed key names its own tile; otherwise,
 * or without it, the map is walked as before. Both visit the same tiles and add new keys in map key order.
 */
export function refreshLastSeenPresentationsForCiv(
  state: GameState,
  viewerId: string,
  update?: VisibilityUpdate,
): GameState {
  const civ = state.civilizations[viewerId];
  if (!civ?.visibility) return state;

  const diagnostics = getActiveVisionMoveDiagnostics();
  const lastSeen = { ...(civ.visibility.lastSeen ?? {}) };
  if (diagnostics) {
    diagnostics.lastSeenUnitsScanned += Object.keys(state.units).length;
  }
  const unitsByTile = visibleUnitsByTile(state, viewerId);
  const cityAt = indexCitiesByTile(state);
  const tiles = state.map.tiles;
  const record = (key: string, tile: HexTile, coord: HexCoord, tileKey: string) => {
    if (diagnostics) diagnostics.lastSeenRecordsRebuilt += 1;
    lastSeen[key] = createTilePresentation(
      state,
      { ...tile, coord },
      unitsByTile.get(key) ?? [],
      cityAt,
      tileKey,
    );
  };

  const visibleKeys = update && update.visibility === civ.visibility
    ? ownKeyedVisibleTiles(tiles, update.visibleKeys)
    : null;
  if (visibleKeys) {
    const unseen: string[] = [];
    for (const key of visibleKeys) {
      const tile = requireIndex(tiles, key);
      if (Object.hasOwn(lastSeen, key)) record(key, tile, tile.coord, key);
      else unseen.push(key);
    }
    for (const key of inMapKeyOrder(tiles, unseen)) record(key, requireIndex(tiles, key), requireIndex(tiles, key).coord, key);
  } else {
    const keys = mapTileKeys(tiles);
    const coordKey = mapTileCoordKeys(tiles);
    const visibilityTiles = civ.visibility.tiles;
    for (let index = 0; index < keys.length; index++) {
      const key = requireIndex(keys, index);
      const tile = requireIndex(tiles, key);
      // `getVisibility(civ.visibility, coord)`, keyed through the round's saved coordinate keys.
      const tileKey = coordKey(index, key, tile);
      if (visibilityTiles[tileKey] !== 'visible') continue;
      record(key, tile, tile.coord, tileKey);
    }
  }

  const nextVisibility: VisibilityMap = { ...civ.visibility, lastSeen };
  carrySightCoverageSnapshot(civ.visibility, nextVisibility);
  attachMoveBaseline(state, viewerId, nextVisibility, lastSeen, cityAt);

  return withMajorCiv(state, viewerId, current => ({
    ...current,
    visibility: nextVisibility,
  }));
}

/**
 * #2450: updates `viewerId`'s last-seen memory after a single unit move by rebuilding only tiles
 * whose visible content or visibility state could have changed (`from`, `to`, newly visible tiles,
 * and tiles containing concealable or disguised foreign units within detection range). Falls back
 * to full `refreshLastSeenPresentationsForCiv` whenever preconditions are uncertain.
 */
export function refreshLastSeenPresentationsForUnitMove(
  prevState: GameState,
  nextState: GameState,
  viewerId: string,
  movedUnitId: string,
  from: HexCoord,
  actualTo: HexCoord,
  update: VisibilityUpdate,
): GameState {
  const diagnostics = getActiveVisionMoveDiagnostics();
  const prevVis = prevState.civilizations[viewerId]?.visibility;
  const nextCiv = nextState.civilizations[viewerId];
  const movedUnit = nextState.units[movedUnitId];
  const prevBaseline = prevVis ? lastSeenBaselineByVisibility.get(prevVis) : undefined;

  const newlyVisibleKeys = update.newlyVisibleKeys;
  const canReuse = prevBaseline !== undefined
    && prevVis !== undefined
    && nextCiv !== undefined
    && movedUnit !== undefined
    && newlyVisibleKeys !== undefined
    && update.visibility === nextCiv.visibility
    && prevBaseline.viewerId === viewerId
    && prevBaseline.turn === nextState.turn
    && prevBaseline.mapTiles === nextState.map.tiles
    && prevBaseline.mapWidth === nextState.map.width
    && prevBaseline.mapHeight === nextState.map.height
    && prevBaseline.wrapsHorizontally === Boolean(nextState.map.wrapsHorizontally)
    && prevBaseline.lastSeenRef === prevVis.lastSeen
    && prevBaseline.tilesRef === prevVis.tiles
    && prevBaseline.patrolReveals === nextState.patrolReveals
    && prevBaseline.customCivilizations === customCivilizationsOf(nextState)
    && sameShallowRecord(prevBaseline.cities, nextState.cities)
    && sameShallowRecord(prevBaseline.espionage, nextState.espionage)
    && sameCivMetadata(prevBaseline, nextState)
    && unitsPresentationUnchanged(prevBaseline.units, prevState.units);

  if (!canReuse) {
    if (diagnostics) diagnostics.fullLastSeenFallbacks += 1;
    return refreshLastSeenPresentationsForCiv(nextState, viewerId, update);
  }

  if (diagnostics) diagnostics.incrementalLastSeenHits += 1;

  const map = nextState.map;
  const tiles = map.tiles;
  const fromKey = hexKey(canonicalVisibilityCoord(from, map));
  const toKey = hexKey(canonicalVisibilityCoord(actualTo, map));

  const movedIds = new Set<string>([movedUnitId]);
  const prevFromBucket = prevBaseline.activeUnitsByTile.get(fromKey);
  if (UNIT_DEFINITIONS[movedUnit.type].carrierDeckCapacity != null && prevFromBucket) {
    for (const candidate of prevFromBucket) {
      if (candidate.id === movedUnitId) continue;
      const updated = nextState.units[candidate.id];
      if (updated && isActiveMapUnit(updated) && unitTileKey(updated, map) === toKey) {
        movedIds.add(candidate.id);
      }
    }
  }

  const nextActiveUnitsByTile = new Map<string, readonly Unit[]>(prevBaseline.activeUnitsByTile);
  if (prevFromBucket) {
    const remaining = prevFromBucket.filter(candidate => !movedIds.has(candidate.id));
    if (remaining.length > 0) nextActiveUnitsByTile.set(fromKey, remaining);
    else nextActiveUnitsByTile.delete(fromKey);
  }

  const movedPostUnits: Unit[] = [];
  for (const id of movedIds) {
    const updatedUnit = nextState.units[id];
    if (updatedUnit && isActiveMapUnit(updatedUnit)) {
      movedPostUnits.push(updatedUnit);
    }
  }
  if (movedPostUnits.length > 0) {
    const existingAtTo = nextActiveUnitsByTile.get(toKey) ?? [];
    const filteredAtTo = existingAtTo.filter(candidate => !movedIds.has(candidate.id));
    nextActiveUnitsByTile.set(toKey, [...filteredAtTo, ...movedPostUnits]);
  }

  const visibilityTiles = nextCiv.visibility.tiles;
  const dirtyKeys = new Set<string>();
  if (visibilityTiles[fromKey] === 'visible') dirtyKeys.add(fromKey);
  if (visibilityTiles[toKey] === 'visible') dirtyKeys.add(toKey);
  for (const key of newlyVisibleKeys) {
    dirtyKeys.add(key);
  }

  const movedDef = UNIT_DEFINITIONS[movedUnit.type];
  const movedIsNaval = movedDef.domain === 'naval';
  const subDetectRange = movedIsNaval ? (movedDef.detection?.concealedNavalRange ?? 1) : 0;
  const movedIsSpyDetector = Boolean(movedDef.spyDetectionChance) || isSpyUnitType(movedUnit.type);
  const spyDetectRange = movedIsSpyDetector ? movedDef.visionRange : 0;

  for (const sensitive of prevBaseline.sensitiveForeignUnits) {
    if (visibilityTiles[sensitive.tileKey] !== 'visible' || dirtyKeys.has(sensitive.tileKey)) continue;
    let maxRange = 0;
    if (sensitive.kind === 'beast' || sensitive.kind === 'forest') {
      maxRange = 1;
    } else if (sensitive.kind === 'submarine') {
      maxRange = subDetectRange;
    } else {
      maxRange = spyDetectRange;
    }
    if (maxRange <= 0) continue;
    if (
      mapDistance(map, from, sensitive.position) <= maxRange
      || mapDistance(map, actualTo, sensitive.position) <= maxRange
    ) {
      dirtyKeys.add(sensitive.tileKey);
    }
  }

  const prevLastSeen = nextCiv.visibility.lastSeen ?? {};
  const nextLastSeen: Record<string, LastSeenTilePresentation> = { ...prevLastSeen };
  const unseen: string[] = [];

  const recordDirty = (key: string) => {
    const tile = requireIndex(tiles, key);
    if (diagnostics) diagnostics.lastSeenRecordsRebuilt += 1;
    nextLastSeen[key] = createTilePresentation(
      nextState,
      { ...tile, coord: tile.coord },
      projectUnitsOnTile(nextState, viewerId, nextActiveUnitsByTile.get(key)),
      prevBaseline.cityAt,
      key,
    );
  };

  for (const key of dirtyKeys) {
    if (Object.hasOwn(nextLastSeen, key)) recordDirty(key);
    else unseen.push(key);
  }
  for (const key of inMapKeyOrder(tiles, unseen)) {
    recordDirty(key);
  }

  const nextVisibility: VisibilityMap = { ...nextCiv.visibility, lastSeen: nextLastSeen };
  carrySightCoverageSnapshot(nextCiv.visibility, nextVisibility);
  lastSeenBaselineByVisibility.set(nextVisibility, {
    ...prevBaseline,
    units: nextState.units,
    lastSeenRef: nextLastSeen,
    tilesRef: nextVisibility.tiles,
    activeUnitsByTile: nextActiveUnitsByTile,
  });

  return withMajorCiv(nextState, viewerId, current => ({
    ...current,
    visibility: nextVisibility,
  }));
}

/**
 * The revealed keys, when each names a tile whose own coordinate gives that key, so the map walk would visit exactly
 * these tiles under these keys (a tile's coordinate is the key it is stored under, and nothing rewrites it); `null`
 * when one does not, and the caller walks the map instead.
 */
function ownKeyedVisibleTiles(tiles: GameState['map']['tiles'], keys: readonly string[]): readonly string[] | null {
  if (isOwnKeyedMap(tiles)) return keys;
  for (const key of keys) {
    const coord = tiles[key]?.coord;
    if (!coord || hexKey(coord) !== key) return null;
  }
  return keys;
}

const mapKeyIndexes = new WeakMap<readonly string[], Map<string, number>>();

/** `keys` sorted into the tile record's own key order, the order a map walk adds them in. */
function inMapKeyOrder(tiles: GameState['map']['tiles'], keys: readonly string[]): readonly string[] {
  if (keys.length < 2) return keys;
  const order = mapTileKeys(tiles);
  let indexes = mapKeyIndexes.get(order);
  if (!indexes) {
    indexes = new Map(order.map((key, index) => [key, index]));
    mapKeyIndexes.set(order, indexes);
  }
  const byIndex = indexes;
  return [...keys].sort((left, right) => byIndex.get(left)! - byIndex.get(right)!);
}

/**
 * One-time migration for old saves that have fog tiles but no lastSeen entries.
 * Builds snapshots from the current live map state for any fogged tile that
 * lacks a snapshot. Visible tiles are handled by the normal refresh cycle.
 * Does not overwrite existing entries.
 */
export function reconstructLastSeenFromMap(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ?.visibility) return state;
  const lastSeen: Record<string, LastSeenTilePresentation> = { ...civ.visibility.lastSeen };
  for (const [key, tile] of Object.entries(state.map.tiles)) {
    const coord = tile.coord;
    if (!isFog(civ.visibility, coord)) continue;
    if (lastSeen[key]) continue;
    const {
      observedTurn: _observedTurn,
      units: _units,
      ...presentation
    } = createTilePresentation(state, { ...tile, coord }, []);
    lastSeen[key] = {
      ...presentation,
      source: 'legacy-reconstructed',
    };
  }
  return withMajorCiv(state, civId, current => ({ ...current, visibility: { ...current.visibility, lastSeen } }));
}

/**
 * #1934: map knowledge a civ is told rather than sees (interrogation's map intel). Each tile it has never explored
 * becomes fog, remembered as it stands now: a fogged tile with no memory is what `reconstructLastSeenFromMap` fills
 * on every load, so writing fog alone made a reloaded game diverge from a live one. A tile it has already explored
 * keeps its own view: a visible tile is never downgraded, and a fogged one keeps its memory.
 */
export function rememberTilesLearnedSecondHand(
  state: GameState,
  viewerId: string,
  coords: readonly HexCoord[],
): GameState {
  const civ = getMajorCiv(state.civilizations, viewerId);
  if (!civ) return state;
  let tiles = civ.visibility.tiles;
  let lastSeen = civ.visibility.lastSeen ?? {};
  for (const coord of coords) {
    const key = hexKey(coord);
    const tile = entryOf(state.map.tiles, key);
    if (!tile || (entryOf(tiles, key) ?? 'unexplored') !== 'unexplored') continue;
    tiles = { ...tiles, [key]: 'fog' };
    lastSeen = { ...lastSeen, [key]: createLastSeenTilePresentation(state, viewerId, { ...tile, coord: { ...coord } }) };
  }
  if (tiles === civ.visibility.tiles) return state;
  return withMajorCiv(state, viewerId, current => ({ ...current, visibility: { ...current.visibility, tiles, lastSeen } }));
}

/**
 * #1985: tiles a civ sees with other eyes than its own units' and cities' sight (a spy's). They become visible and are
 * remembered as they stand, as a tile its own sight reveals is; written as visible alone, they faded to fog with no
 * memory, which `reconstructLastSeenFromMap` fills on every load, so a reloaded game diverged from a live one.
 */
export function seeTilesWithOtherEyes(
  state: GameState,
  viewerId: string,
  coords: readonly HexCoord[],
): GameState {
  const civ = getMajorCiv(state.civilizations, viewerId);
  if (!civ) return state;
  const tiles = { ...civ.visibility.tiles };
  const lastSeen = { ...(civ.visibility.lastSeen ?? {}) };
  for (const coord of coords) {
    const key = hexKey(coord);
    const tile = entryOf(state.map.tiles, key);
    if (!tile) continue;
    tiles[key] = 'visible';
    lastSeen[key] = createLastSeenTilePresentation(state, viewerId, { ...tile, coord: { ...coord } });
  }
  return withMajorCiv(state, viewerId, current => ({ ...current, visibility: { ...current.visibility, tiles, lastSeen } }));
}
