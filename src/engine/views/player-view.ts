import { getMajorCiv } from '@/domain/civs';
import type { LastSeenTilePresentation } from '@/domain/visibility';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, wrapHexCoord } from '@/kernel/hex-utils';
import { entryOf } from '@/kernel/record-entry';
import {
  computePlaythroughScope,
  computeTechSignature,
  optionalDiplomacy,
  optionalTechState,
  optionalVisibility,
  projectPlayerTileView,
  projectPlayerViewState,
  type ViewCivState,
  type ViewGameState,
  type ViewHexTile,
} from './player-view-projection';
import type { PlayerTileView, PlayerView, PlayerViewProjectionResult } from './player-view.types';

const MAX_CACHE_ENTRIES = 16;

function computeScopeKey(state: ViewGameState, viewerId: string): string {
  return `${computePlaythroughScope(state)}::${viewerId}`;
}

interface CacheInputSnapshot {
  readonly stateRef: ViewGameState;
  readonly viewerId: string;
  readonly playthroughScope: string;
  readonly turn: number;
  readonly isActiveSeat: boolean;
  readonly viewerRef: ViewCivState | undefined;
  readonly viewerTechsRef: readonly string[] | undefined;
  readonly viewerTechsSignature: string;
  readonly viewerVisTilesRef: ViewCivState['visibility']['tiles'] | undefined;
  readonly viewerVisTileCount: number;
  readonly viewerLastSeenRef: ViewCivState['visibility']['lastSeen'] | undefined;
  readonly viewerLastSeenCount: number;
  readonly viewerKnownCivsRef: readonly string[] | undefined;
  readonly viewerKnownCivsCount: number;
  readonly viewerAtWarRef: readonly string[] | undefined;
  readonly viewerAtWarCount: number;
  readonly viewerTreatiesRef: ViewCivState['diplomacy']['treaties'] | undefined;
  readonly viewerTreatiesCount: number;
  readonly viewerRelationshipsRef: ViewCivState['diplomacy']['relationships'] | undefined;
  readonly mapTilesRef: ViewGameState['map']['tiles'];
  readonly mapWidth: number;
  readonly mapHeight: number;
  readonly wrapsHorizontally: boolean;
  readonly civsRef: ViewGameState['civilizations'];
  readonly minorCivsRef: ViewGameState['minorCivs'];
  readonly citiesRef: ViewGameState['cities'];
  readonly unitsRef: ViewGameState['units'];
  readonly espionageRef: ViewGameState['espionage'];
  readonly frontiersRef: ViewGameState['territoryFrontiers'];
  readonly wonderIntelRef: ViewGameState['legendaryWonderIntel'];
  readonly completedWondersRef: ViewGameState['completedLegendaryWonders'];
}

interface PlayerViewCacheEntry {
  readonly inputs: CacheInputSnapshot;
  readonly view: PlayerView;
  readonly revisionNumber: number;
  readonly visibleTileSourceRefs: ReadonlyMap<string, ViewHexTile>;
  readonly fogSnapshotRefs: ReadonlyMap<string, LastSeenTilePresentation | undefined>;
  readonly fogRecentFlags: ReadonlyMap<string, boolean>;
}

/**
 * Opaque viewer- and playthrough-scoped cache for `projectPlayerView` / `buildPlayerView` (#2468).
 * Tracks dirty tiles, revision numbers, and structural sharing across frames without whole-map clones.
 */
export interface PlayerViewCache {
  readonly entries: Map<string, PlayerViewCacheEntry>;
}

export function createPlayerViewCache(): PlayerViewCache {
  return { entries: new Map() };
}

export function invalidatePlayerViewCache(cache: PlayerViewCache, scopeKey?: string): void {
  if (scopeKey === undefined) {
    cache.entries.clear();
  } else {
    cache.entries.delete(scopeKey);
  }
}

const defaultPlayerViewCache = createPlayerViewCache();

function captureInputs(state: ViewGameState, viewerId: string): CacheInputSnapshot {
  const viewer = getMajorCiv(state.civilizations, viewerId);
  const completedTechs = optionalTechState(viewer)?.completed;
  const vis = optionalVisibility(viewer);
  const visTiles = vis?.tiles;
  const lastSeen = vis?.lastSeen;
  const dip = optionalDiplomacy(viewer);
  return {
    stateRef: state,
    viewerId,
    playthroughScope: computePlaythroughScope(state),
    turn: state.turn,
    isActiveSeat: viewer !== undefined && state.currentPlayer === viewerId,
    viewerRef: viewer,
    viewerTechsRef: completedTechs,
    viewerTechsSignature: completedTechs ? computeTechSignature(completedTechs) : '',
    viewerVisTilesRef: visTiles,
    viewerVisTileCount: visTiles ? Object.keys(visTiles).length : 0,
    viewerLastSeenRef: lastSeen,
    viewerLastSeenCount: lastSeen ? Object.keys(lastSeen).length : 0,
    viewerKnownCivsRef: viewer?.knownCivilizations,
    viewerKnownCivsCount: viewer?.knownCivilizations?.length ?? -1,
    viewerAtWarRef: dip?.atWarWith,
    viewerAtWarCount: dip?.atWarWith?.length ?? -1,
    viewerTreatiesRef: dip?.treaties,
    viewerTreatiesCount: dip?.treaties?.length ?? -1,
    viewerRelationshipsRef: dip?.relationships,
    mapTilesRef: state.map.tiles,
    mapWidth: state.map.width,
    mapHeight: state.map.height,
    wrapsHorizontally: Boolean(state.map.wrapsHorizontally),
    civsRef: state.civilizations,
    minorCivsRef: state.minorCivs,
    citiesRef: state.cities,
    unitsRef: state.units,
    espionageRef: state.espionage,
    frontiersRef: state.territoryFrontiers,
    wonderIntelRef: state.legendaryWonderIntel,
    completedWondersRef: state.completedLegendaryWonders,
  };
}

function inputsExactlyMatch(previous: CacheInputSnapshot, current: CacheInputSnapshot): boolean {
  return previous.viewerId === current.viewerId
    && previous.playthroughScope === current.playthroughScope
    && previous.turn === current.turn
    && previous.isActiveSeat === current.isActiveSeat
    && previous.viewerRef === current.viewerRef
    && previous.viewerTechsRef === current.viewerTechsRef
    && previous.viewerTechsSignature === current.viewerTechsSignature
    && previous.viewerVisTilesRef === current.viewerVisTilesRef
    && previous.viewerVisTileCount === current.viewerVisTileCount
    && previous.viewerLastSeenRef === current.viewerLastSeenRef
    && previous.viewerLastSeenCount === current.viewerLastSeenCount
    && previous.viewerKnownCivsRef === current.viewerKnownCivsRef
    && previous.viewerKnownCivsCount === current.viewerKnownCivsCount
    && previous.viewerAtWarRef === current.viewerAtWarRef
    && previous.viewerAtWarCount === current.viewerAtWarCount
    && previous.viewerTreatiesRef === current.viewerTreatiesRef
    && previous.viewerTreatiesCount === current.viewerTreatiesCount
    && previous.viewerRelationshipsRef === current.viewerRelationshipsRef
    && previous.mapTilesRef === current.mapTilesRef
    && previous.mapWidth === current.mapWidth
    && previous.mapHeight === current.mapHeight
    && previous.wrapsHorizontally === current.wrapsHorizontally
    && previous.civsRef === current.civsRef
    && previous.minorCivsRef === current.minorCivsRef
    && previous.citiesRef === current.citiesRef
    && previous.unitsRef === current.unitsRef
    && previous.espionageRef === current.espionageRef
    && previous.frontiersRef === current.frontiersRef
    && previous.wonderIntelRef === current.wonderIntelRef
    && previous.completedWondersRef === current.completedWondersRef;
}

/**
 * Fresh uncached reference projection of `PlayerView` (#2468).
 * Use in tests and differential verifiers to prove cached projections match a clean rebuild.
 */
export function buildPlayerViewReference(state: ViewGameState, viewerId: string): PlayerView {
  return projectPlayerViewState(state, viewerId).view;
}

/**
 * Projects a viewer- and playthrough-scoped `PlayerView` using `cache`, returning revision metadata,
 * dirty tile keys, and structural-sharing counts (#2468).
 */
export function projectPlayerView(
  state: ViewGameState,
  viewerId: string,
  cache: PlayerViewCache = defaultPlayerViewCache,
): PlayerViewProjectionResult {
  const scopeKey = computeScopeKey(state, viewerId);
  const inputs = captureInputs(state, viewerId);
  const previous = cache.entries.get(scopeKey);

  if (previous && inputsExactlyMatch(previous.inputs, inputs)) {
    cache.entries.delete(scopeKey);
    cache.entries.set(scopeKey, previous);
    const tileCount = previous.view.visibleTileKeys.length + previous.view.fogTileKeys.length;
    return {
      view: previous.view,
      revisionKey: previous.view.revisionKey,
      revisionNumber: previous.revisionNumber,
      dirtyTileKeys: [],
      reusedView: true,
      reusedTileCount: tileCount,
      rebuiltTileCount: 0,
    };
  }

  const built = projectPlayerViewState(
    state,
    viewerId,
    previous
      ? {
          view: previous.view,
          viewerTechsSignature: previous.inputs.viewerTechsSignature,
          visibleTileSourceRefs: previous.visibleTileSourceRefs,
          fogSnapshotRefs: previous.fogSnapshotRefs,
          fogRecentFlags: previous.fogRecentFlags,
        }
      : undefined,
  );
  const unchangedContent = previous !== undefined && previous.view.revisionKey === built.view.revisionKey;
  const viewToStore = unchangedContent ? previous.view : built.view;
  const revisionNumber = previous
    ? (unchangedContent ? previous.revisionNumber : previous.revisionNumber + 1)
    : 1;

  const entry: PlayerViewCacheEntry = {
    inputs,
    view: viewToStore,
    revisionNumber,
    visibleTileSourceRefs: built.visibleTileSourceRefs,
    fogSnapshotRefs: built.fogSnapshotRefs,
    fogRecentFlags: built.fogRecentFlags,
  };
  cache.entries.delete(scopeKey);
  cache.entries.set(scopeKey, entry);
  while (cache.entries.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.entries.keys().next().value;
    if (oldestKey === undefined) break;
    cache.entries.delete(oldestKey);
  }

  return {
    view: viewToStore,
    revisionKey: viewToStore.revisionKey,
    revisionNumber,
    dirtyTileKeys: unchangedContent ? [] : built.dirtyTileKeys,
    reusedView: unchangedContent,
    reusedTileCount: unchangedContent
      ? (viewToStore.visibleTileKeys.length + viewToStore.fogTileKeys.length)
      : built.reusedTileCount,
    rebuiltTileCount: unchangedContent ? 0 : built.rebuiltTileCount,
  };
}

/**
 * Builds (or reuses via an explicit `cache`) the immutable, serializable `PlayerView` for `viewerId` (#2468).
 * When no `cache` is provided, projects a fresh view without consulting shared module-level cache state.
 * Never falls back permissively for an unknown viewer.
 */
export function buildPlayerView(
  state: ViewGameState,
  viewerId: string,
  cache?: PlayerViewCache,
): PlayerView {
  return cache ? projectPlayerView(state, viewerId, cache).view : buildPlayerViewReference(state, viewerId);
}

/**
 * Reads a single tile from `PlayerView`, canonicalizing horizontal wrap coordinates.
 * Unexplored coordinates and unknown-viewer views always return `{ visibility: 'unexplored', coord }`.
 */
export function getPlayerViewTile(view: PlayerView, rawCoord: HexCoord): PlayerTileView {
  const coord = view.map.wrapsHorizontally ? wrapHexCoord(rawCoord, view.map.width) : { q: rawCoord.q, r: rawCoord.r };
  if (!view.viewerExists) {
    return { visibility: 'unexplored', coord };
  }
  const key = hexKey(coord);
  const explored = entryOf(view.tiles, key);
  if (explored) return explored;
  return { visibility: 'unexplored', coord };
}

/** O(1) single-tile seat projection matching `getPlayerViewTile(buildPlayerView(state, viewerId), coord)` (#2469). */
export function projectPlayerTile(state: ViewGameState, viewerId: string, rawCoord: HexCoord): PlayerTileView {
  return projectPlayerTileView(state, viewerId, rawCoord);
}
