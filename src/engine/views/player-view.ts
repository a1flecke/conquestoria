import type { ResourceType } from '@/core/types/resources';
import type { UnitType } from '@/core/types/unit-type';
import { getMajorCiv, MINOR_CIV_DEFINITIONS, requireMajorCiv } from '@/domain/civs';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { resolveCivilizationEra } from '@/domain/research';
import { getResourceDefinition } from '@/domain/resources';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import {
  decayRememberedConfidence,
  getContactedCivIds,
  getObservedUnitForViewer,
  getOwnersWithVisibleTerritory,
  getOwnUnits,
  hasCurrentVisibleEvidence,
  hasDiscoveredMinorCiv,
  healthBand,
  isTrustedObservedLastSeenTile,
  shouldListMajorCivForViewer,
  type LastSeenHealthBand,
  type LastSeenTilePresentation,
} from '@/domain/visibility';
import { getLegendaryWonderHostLocationIntelForViewer, getLegendaryWonderIntelForViewer } from '@/domain/wonders';
import { resolveTileHasRail } from '@/domain/world';
import { compareIds } from '@/kernel/compare';
import { fnv1a32, streamSource } from '@/kernel/deterministic-hash';
import { isRecord } from '@/kernel/guards';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, wrapHexCoord } from '@/kernel/hex-utils';
import { classifyOwner } from '@/kernel/owner-kind';
import { freezePublishedState } from '@/kernel/published-state-freeze';
import { entryOf, requireIndex } from '@/kernel/record-entry';
import type {
  PlayerAirBaseView,
  PlayerCityView,
  PlayerExploredTileView,
  PlayerFogObservation,
  PlayerFogTileView,
  PlayerKnownCivView,
  PlayerKnownLandmarkView,
  PlayerKnownMinorCivView,
  PlayerKnownResourceView,
  PlayerMapMeta,
  PlayerRememberedCitySnapshot,
  PlayerRememberedUnitSnapshot,
  PlayerSeatSummary,
  PlayerTerritoryFrontierView,
  PlayerTileView,
  PlayerUnitView,
  PlayerView,
  PlayerViewProjectionResult,
  PlayerVisibleTileView,
} from './player-view.types';

type GameState = Parameters<typeof getObservedUnitForViewer>[0];
type HexTile = GameState['map']['tiles'][string];
type CivState = GameState['civilizations'][string];
type CityState = GameState['cities'][string];
type UnitState = GameState['units'][string];

const MAX_CACHE_ENTRIES = 16;

function optionalArray<T>(value: readonly T[] | undefined): readonly T[] {
  return Array.isArray(value) ? value : [];
}

function optionalRecord<T>(value: Readonly<Record<string, T>> | undefined): Readonly<Record<string, T>> {
  return isRecord(value) ? (value as Readonly<Record<string, T>>) : {};
}

function optionalDiplomacy(civ: CivState | undefined): Partial<CivState['diplomacy']> | undefined {
  const candidate: unknown = civ?.diplomacy;
  return isRecord(candidate) ? (candidate as Partial<CivState['diplomacy']>) : undefined;
}

function optionalVisibility(civ: CivState | undefined): Partial<CivState['visibility']> | undefined {
  const candidate: unknown = civ?.visibility;
  return isRecord(candidate) ? (candidate as Partial<CivState['visibility']>) : undefined;
}

function optionalTechState(civ: CivState | undefined): Partial<CivState['techState']> | undefined {
  const candidate: unknown = civ?.techState;
  return isRecord(candidate) ? (candidate as Partial<CivState['techState']>) : undefined;
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function parseHexKeyCoord(key: string): HexCoord | null {
  const comma = key.indexOf(',');
  if (comma <= 0 || comma === key.length - 1) return null;
  const q = Number(key.slice(0, comma));
  const r = Number(key.slice(comma + 1));
  if (!Number.isFinite(q) || !Number.isFinite(r)) return null;
  return { q, r };
}

function isKnownResourceType(resource: string | null): resource is ResourceType {
  return resource !== null && getResourceDefinition(resource as ResourceType) !== undefined;
}

function resolveRevealedResource(
  rawResource: string | null | undefined,
  completedTechs: ReadonlySet<string>,
): ResourceType | null {
  if (!rawResource || !isKnownResourceType(rawResource)) return null;
  const definition = getResourceDefinition(rawResource);
  if (!definition) return null;
  return completedTechs.has(definition.tech) ? definition.id : null;
}

function isRememberedUnit(value: unknown): value is {
  readonly id: string;
  readonly owner: string;
  readonly type: UnitType;
  readonly healthBand: LastSeenHealthBand;
} {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.owner === 'string'
    && typeof value.type === 'string'
    && Object.prototype.hasOwnProperty.call(UNIT_DEFINITIONS, value.type)
    && (
      value.healthBand === 'healthy'
      || value.healthBand === 'damaged'
      || value.healthBand === 'critical'
    );
}

function isRememberedCity(value: unknown): value is PlayerRememberedCitySnapshot {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.name === 'string'
    && typeof value.owner === 'string'
    && typeof value.population === 'number'
    && Number.isFinite(value.population);
}

function copyAirBase(airBase: UnitState['airBase']): PlayerAirBaseView | null {
  if (!airBase) return null;
  return airBase.kind === 'city'
    ? { kind: 'city', cityId: airBase.cityId }
    : { kind: 'carrier', unitId: airBase.unitId };
}

function computePlaythroughScope(state: GameState): string {
  return state.playthroughId ?? state.gameId ?? 'anonymous';
}

function computeScopeKey(state: GameState, viewerId: string): string {
  return `${computePlaythroughScope(state)}::${viewerId}`;
}

function computeTechSignature(completedTechs: readonly string[]): string {
  if (completedTechs.length === 0) return '';
  return [...completedTechs].sort(compareIds).join('|');
}

function sameFogObservation(left: PlayerFogObservation | null, right: PlayerFogObservation | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const { units: leftRemembered } = left;
  const { units: rightRemembered } = right;
  if (
    left.terrain !== right.terrain
    || left.elevation !== right.elevation
    || left.resource !== right.resource
    || left.improvement !== right.improvement
    || left.improvementTurnsLeft !== right.improvementTurnsLeft
    || left.owner !== right.owner
    || left.hasRiver !== right.hasRiver
    || left.wonder !== right.wonder
    || left.hasRoad !== right.hasRoad
    || left.hasRail !== right.hasRail
    || leftRemembered.length !== rightRemembered.length
  ) {
    return false;
  }
  if (left.city === null || right.city === null) {
    if (left.city !== right.city) return false;
  } else if (
    left.city.id !== right.city.id
    || left.city.name !== right.city.name
    || left.city.owner !== right.city.owner
    || left.city.population !== right.city.population
    || left.city.defense !== right.city.defense
    || left.city.hpBand !== right.city.hpBand
  ) {
    return false;
  }
  for (let index = 0; index < leftRemembered.length; index++) {
    const a = requireIndex(leftRemembered, index);
    const b = requireIndex(rightRemembered, index);
    if (a.id !== b.id || a.owner !== b.owner || a.type !== b.type || a.healthBand !== b.healthBand) {
      return false;
    }
  }
  return true;
}

function sameExploredTile(left: PlayerExploredTileView | undefined, right: PlayerExploredTileView | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.visibility !== right.visibility) return false;
  if (left.coord.q !== right.coord.q || left.coord.r !== right.coord.r) return false;
  if (left.visibility === 'visible' && right.visibility === 'visible') {
    return left.terrain === right.terrain
      && left.elevation === right.elevation
      && left.resource === right.resource
      && left.improvement === right.improvement
      && left.improvementTurnsLeft === right.improvementTurnsLeft
      && left.owner === right.owner
      && left.hasRiver === right.hasRiver
      && left.wonder === right.wonder
      && left.hasRoad === right.hasRoad
      && left.roadTurnsLeft === right.roadTurnsLeft
      && left.hasRail === right.hasRail
      && left.cityId === right.cityId
      && left.observedTurn === right.observedTurn
      && sameStringArray(left.unitIds, right.unitIds);
  }
  if (left.visibility === 'fog' && right.visibility === 'fog') {
    return left.trusted === right.trusted
      && left.observedTurn === right.observedTurn
      && sameFogObservation(left.observation, right.observation);
  }
  return false;
}

interface CacheInputSnapshot {
  readonly stateRef: GameState;
  readonly viewerId: string;
  readonly playthroughScope: string;
  readonly turn: number;
  readonly isActiveSeat: boolean;
  readonly viewerRef: CivState | undefined;
  readonly viewerTechsRef: readonly string[] | undefined;
  readonly viewerTechsSignature: string;
  readonly viewerVisTilesRef: GameState['civilizations'][string]['visibility']['tiles'] | undefined;
  readonly viewerVisTileCount: number;
  readonly viewerLastSeenRef: GameState['civilizations'][string]['visibility']['lastSeen'] | undefined;
  readonly viewerLastSeenCount: number;
  readonly viewerKnownCivsRef: readonly string[] | undefined;
  readonly viewerKnownCivsCount: number;
  readonly viewerAtWarRef: readonly string[] | undefined;
  readonly viewerAtWarCount: number;
  readonly viewerTreatiesRef: CivState['diplomacy']['treaties'] | undefined;
  readonly viewerTreatiesCount: number;
  readonly viewerRelationshipsRef: CivState['diplomacy']['relationships'] | undefined;
  readonly mapTilesRef: GameState['map']['tiles'];
  readonly mapWidth: number;
  readonly mapHeight: number;
  readonly wrapsHorizontally: boolean;
  readonly civsRef: GameState['civilizations'];
  readonly minorCivsRef: GameState['minorCivs'];
  readonly citiesRef: GameState['cities'];
  readonly unitsRef: GameState['units'];
  readonly espionageRef: GameState['espionage'];
  readonly frontiersRef: GameState['territoryFrontiers'];
  readonly wonderIntelRef: GameState['legendaryWonderIntel'];
  readonly completedWondersRef: GameState['completedLegendaryWonders'];
}

interface PlayerViewCacheEntry {
  readonly inputs: CacheInputSnapshot;
  readonly view: PlayerView;
  readonly revisionNumber: number;
  readonly visibleTileSourceRefs: ReadonlyMap<string, HexTile>;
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

function captureInputs(state: GameState, viewerId: string): CacheInputSnapshot {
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

function buildEmptyUnknownViewerView(
  state: GameState,
  viewerId: string,
  previous?: PlayerViewCacheEntry,
): {
  readonly view: PlayerView;
  readonly dirtyTileKeys: readonly string[];
  readonly reusedTileCount: number;
  readonly rebuiltTileCount: number;
  readonly visibleTileSourceRefs: ReadonlyMap<string, HexTile>;
  readonly fogSnapshotRefs: ReadonlyMap<string, LastSeenTilePresentation | undefined>;
  readonly fogRecentFlags: ReadonlyMap<string, boolean>;
} {
  const map: PlayerMapMeta = {
    width: state.map.width,
    height: state.map.height,
    wrapsHorizontally: Boolean(state.map.wrapsHorizontally),
  };
  const payload = {
    kind: 'player' as const,
    viewerId,
    viewerExists: false,
    playthroughId: state.playthroughId ?? null,
    turn: state.turn,
    isActiveSeat: false,
    map,
    viewer: null,
    tiles: {} as Readonly<Record<string, PlayerExploredTileView>>,
    visibleTileKeys: [] as readonly string[],
    fogTileKeys: [] as readonly string[],
    knownCivIds: [] as readonly string[],
    knownCivs: {} as Readonly<Record<string, PlayerKnownCivView>>,
    knownMinorCivIds: [] as readonly string[],
    knownMinorCivs: {} as Readonly<Record<string, PlayerKnownMinorCivView>>,
    cities: {} as Readonly<Record<string, PlayerCityView>>,
    units: {} as Readonly<Record<string, PlayerUnitView>>,
    knownResources: [] as readonly PlayerKnownResourceView[],
    visibleFrontiers: {} as Readonly<Record<string, PlayerTerritoryFrontierView>>,
    knownRivalLegendaryLandmarks: [] as readonly PlayerKnownLandmarkView[],
  };
  const scope = computePlaythroughScope(state);
  const digest = fnv1a32(streamSource(['player-view', scope, viewerId, JSON.stringify(payload)])).toString(16).padStart(8, '0');
  const view = freezePublishedState<PlayerView>({
    ...payload,
    revisionKey: `player:${scope}:${viewerId}:${digest}`,
  });
  const dirtyTileKeys = previous ? Object.keys(previous.view.tiles).sort(compareIds) : [];
  return {
    view,
    dirtyTileKeys,
    reusedTileCount: 0,
    rebuiltTileCount: 0,
    visibleTileSourceRefs: new Map(),
    fogSnapshotRefs: new Map(),
    fogRecentFlags: new Map(),
  };
}

function projectFogTile(
  key: string,
  state: GameState,
  snapshot: LastSeenTilePresentation | undefined,
  completedTechSet: ReadonlySet<string>,
): { readonly tile: PlayerFogTileView; readonly recent: boolean } {
  if (isTrustedObservedLastSeenTile(snapshot)) {
    const age = state.turn - snapshot.observedTurn;
    const recent = Number.isFinite(age) && age >= 0 && decayRememberedConfidence(age) > 0;
    const rememberedCity: PlayerRememberedCitySnapshot | null = isRememberedCity(snapshot.city)
      ? {
          id: snapshot.city.id,
          name: snapshot.city.name,
          owner: snapshot.city.owner,
          population: snapshot.city.population,
          ...(recent && snapshot.city.defense ? { defense: snapshot.city.defense } : {}),
          ...(recent && snapshot.city.hpBand ? { hpBand: snapshot.city.hpBand } : {}),
        }
      : null;
    const rememberedUnits: PlayerRememberedUnitSnapshot[] = recent && Array.isArray(snapshot.units)
      ? snapshot.units
          .filter(isRememberedUnit)
          .map(unit => ({
            id: unit.id,
            owner: unit.owner,
            type: unit.type,
            healthBand: unit.healthBand,
          }))
          .sort((left, right) => compareIds(left.id, right.id))
      : [];
    const observation: PlayerFogObservation = {
      terrain: snapshot.terrain,
      elevation: snapshot.elevation,
      resource: resolveRevealedResource(snapshot.resource, completedTechSet),
      improvement: snapshot.improvement,
      improvementTurnsLeft: snapshot.improvementTurnsLeft,
      owner: snapshot.owner,
      hasRiver: snapshot.hasRiver,
      wonder: snapshot.wonder,
      hasRoad: Boolean(snapshot.hasRoad),
      hasRail: Boolean(snapshot.hasRail),
      city: rememberedCity,
      units: rememberedUnits,
    };
    return {
      recent,
      tile: {
        visibility: 'fog',
        coord: { q: snapshot.coord.q, r: snapshot.coord.r },
        trusted: true,
        observedTurn: snapshot.observedTurn,
        observation,
      },
    };
  }

  const parsedCoord = parseHexKeyCoord(key) ?? { q: 0, r: 0 };
  return {
    recent: false,
    tile: {
      visibility: 'fog',
      coord: parsedCoord,
      trusted: false,
      observedTurn: null,
      observation: null,
    },
  };
}

function projectFreshOrIncremental(
  state: GameState,
  viewerId: string,
  previous?: PlayerViewCacheEntry,
): {
  readonly view: PlayerView;
  readonly dirtyTileKeys: readonly string[];
  readonly reusedTileCount: number;
  readonly rebuiltTileCount: number;
  readonly visibleTileSourceRefs: ReadonlyMap<string, HexTile>;
  readonly fogSnapshotRefs: ReadonlyMap<string, LastSeenTilePresentation | undefined>;
  readonly fogRecentFlags: ReadonlyMap<string, boolean>;
} {
  const viewer = getMajorCiv(state.civilizations, viewerId);
  if (!viewer) {
    return buildEmptyUnknownViewerView(state, viewerId, previous);
  }

  const completedTechs = [...optionalArray(optionalTechState(viewer)?.completed)].sort(compareIds);
  const completedTechSet = new Set<string>(completedTechs);
  const techSignature = computeTechSignature(completedTechs);
  const canReuseByTech = previous !== undefined && previous.inputs.viewerTechsSignature === techSignature;

  // Index visible cities by tile key.
  const allCities = optionalRecord(state.cities);
  const cityByTileKey = new Map<string, CityState>();
  for (const city of Object.values(allCities)) {
    const key = hexKey(city.position);
    if (!cityByTileKey.has(key)) cityByTileKey.set(key, city);
  }

  // Index authorized currently observed units (own + non-concealed apparent foreign units).
  const observedUnitsById = new Map<string, PlayerUnitView>();
  const visibleUnitIdsByTile = new Map<string, string[]>();
  const ownUnitIdsSet = new Set<string>();
  const ownUnitsList = Array.isArray(viewer.units) ? getOwnUnits(state, viewerId) : [];
  for (const unit of ownUnitsList) {
    ownUnitIdsSet.add(unit.id);
    const pos = state.map.wrapsHorizontally ? wrapHexCoord(unit.position, state.map.width) : unit.position;
    const key = hexKey(pos);
    observedUnitsById.set(unit.id, {
      id: unit.id,
      owner: unit.owner,
      type: unit.type,
      position: { q: pos.q, r: pos.r },
      health: unit.health,
      healthBand: healthBand(unit.health),
      movementPointsLeft: unit.movementPointsLeft,
      hasMoved: Boolean(unit.hasMoved),
      hasActed: Boolean(unit.hasActed),
      transportId: unit.transportId ?? null,
      airBase: copyAirBase(unit.airBase),
      confidence: 'visible',
      lastSeenTurn: state.turn,
      isOwn: true,
    });
    if (!unit.transportId && !unit.airBase) {
      const bucket = visibleUnitIdsByTile.get(key) ?? [];
      bucket.push(unit.id);
      visibleUnitIdsByTile.set(key, bucket);
    }
  }

  const allUnits = optionalRecord(state.units);
  for (const candidate of Object.values(allUnits)) {
    if (ownUnitIdsSet.has(candidate.id)) continue;
    if (typeof candidate.health === 'number' && (!Number.isFinite(candidate.health) || candidate.health <= 0)) continue;
    const projected = getObservedUnitForViewer(state, viewerId, candidate);
    if (!projected) continue;
    const pos = state.map.wrapsHorizontally ? wrapHexCoord(projected.position, state.map.width) : projected.position;
    const key = hexKey(pos);
    const isOwn = projected.owner === viewerId;
    if (isOwn) ownUnitIdsSet.add(projected.id);
    observedUnitsById.set(projected.id, {
      id: projected.id,
      owner: projected.owner,
      type: projected.type,
      position: { q: pos.q, r: pos.r },
      health: isOwn ? projected.health : null,
      healthBand: healthBand(projected.health),
      movementPointsLeft: isOwn ? projected.movementPointsLeft : null,
      hasMoved: isOwn ? Boolean(projected.hasMoved) : null,
      hasActed: isOwn ? Boolean(projected.hasActed) : null,
      transportId: isOwn ? (projected.transportId ?? null) : null,
      airBase: isOwn ? copyAirBase(projected.airBase) : null,
      confidence: 'visible',
      lastSeenTurn: state.turn,
      isOwn,
    });
    const bucket = visibleUnitIdsByTile.get(key) ?? [];
    bucket.push(projected.id);
    visibleUnitIdsByTile.set(key, bucket);
  }
  for (const bucket of visibleUnitIdsByTile.values()) {
    bucket.sort(compareIds);
  }

  // Project explored tiles with structural sharing against `previous`.
  const viewerVis = optionalVisibility(viewer);
  const visTiles = optionalRecord(viewerVis?.tiles);
  const lastSeenMap = viewerVis?.lastSeen;
  const mapTiles = state.map.tiles;
  const exploredKeys = Object.keys(visTiles)
    .filter(key => {
      const status = visTiles[key];
      return status === 'visible' || status === 'fog';
    })
    .sort(compareIds);

  const tilesRecord: Record<string, PlayerExploredTileView> = {};
  const visibleTileKeys: string[] = [];
  const fogTileKeys: string[] = [];
  const dirtyTileKeys: string[] = [];
  const visibleTileSourceRefs = new Map<string, HexTile>();
  const fogSnapshotRefs = new Map<string, LastSeenTilePresentation | undefined>();
  const fogRecentFlags = new Map<string, boolean>();
  let reusedTileCount = 0;
  let rebuiltTileCount = 0;
  let allTilesIdenticalToPrevious = previous !== undefined;

  for (const key of exploredKeys) {
    const status = visTiles[key];
    const prevTile = previous?.view.tiles[key];

    if (status === 'visible') {
      const liveTile = entryOf(mapTiles, key);
      if (!liveTile) continue;
      visibleTileKeys.push(key);
      visibleTileSourceRefs.set(key, liveTile);
      const city = cityByTileKey.get(key);
      const cityId = city ? city.id : null;
      const unitIds = visibleUnitIdsByTile.get(key) ?? [];
      const ownerCiv = liveTile.owner ? getMajorCiv(state.civilizations, liveTile.owner) : undefined;
      const ownerTechs = optionalTechState(ownerCiv)?.completed;
      const hasRail = resolveTileHasRail(Boolean(liveTile.hasRoad), liveTile.owner, ownerTechs);

      if (
        canReuseByTech
        && prevTile?.visibility === 'visible'
        && previous.visibleTileSourceRefs.get(key) === liveTile
        && prevTile.observedTurn === state.turn
        && prevTile.hasRail === hasRail
        && prevTile.cityId === cityId
        && sameStringArray(prevTile.unitIds, unitIds)
      ) {
        tilesRecord[key] = prevTile;
        reusedTileCount += 1;
        continue;
      }

      const nextVisible: PlayerVisibleTileView = {
        visibility: 'visible',
        coord: { q: liveTile.coord.q, r: liveTile.coord.r },
        terrain: liveTile.terrain,
        elevation: liveTile.elevation,
        resource: resolveRevealedResource(liveTile.resource, completedTechSet),
        improvement: liveTile.improvement,
        improvementTurnsLeft: liveTile.improvementTurnsLeft,
        owner: liveTile.owner,
        hasRiver: liveTile.hasRiver,
        wonder: liveTile.wonder,
        hasRoad: Boolean(liveTile.hasRoad),
        roadTurnsLeft: liveTile.roadTurnsLeft ?? 0,
        hasRail,
        cityId,
        unitIds,
        observedTurn: state.turn,
      };
      if (sameExploredTile(prevTile, nextVisible)) {
        tilesRecord[key] = prevTile!;
        reusedTileCount += 1;
      } else {
        tilesRecord[key] = nextVisible;
        rebuiltTileCount += 1;
        dirtyTileKeys.push(key);
        allTilesIdenticalToPrevious = false;
      }
      continue;
    }

    // Fogged tile — strictly uses trusted frozen lastSeen snapshot, NEVER live state.map.tiles.
    fogTileKeys.push(key);
    const snapshot = lastSeenMap ? entryOf(lastSeenMap, key) : undefined;
    fogSnapshotRefs.set(key, snapshot);
    const trustedSnapshot = isTrustedObservedLastSeenTile(snapshot) ? snapshot : undefined;
    const recent = trustedSnapshot !== undefined
      && Number.isFinite(state.turn - trustedSnapshot.observedTurn)
      && (state.turn - trustedSnapshot.observedTurn) >= 0
      && decayRememberedConfidence(state.turn - trustedSnapshot.observedTurn) > 0;
    fogRecentFlags.set(key, recent);

    if (
      canReuseByTech
      && prevTile?.visibility === 'fog'
      && previous.fogSnapshotRefs.get(key) === snapshot
      && previous.fogRecentFlags.get(key) === recent
    ) {
      tilesRecord[key] = prevTile;
      reusedTileCount += 1;
      continue;
    }

    const projected = projectFogTile(key, state, snapshot, completedTechSet);
    if (sameExploredTile(prevTile, projected.tile)) {
      tilesRecord[key] = prevTile!;
      reusedTileCount += 1;
    } else {
      tilesRecord[key] = projected.tile;
      rebuiltTileCount += 1;
      dirtyTileKeys.push(key);
      allTilesIdenticalToPrevious = false;
    }
  }

  // Record removed explored tiles as dirty (e.g., after load or visibility reset).
  if (previous) {
    for (const prevKey of Object.keys(previous.view.tiles)) {
      if (!Object.prototype.hasOwnProperty.call(tilesRecord, prevKey)) {
        dirtyTileKeys.push(prevKey);
        allTilesIdenticalToPrevious = false;
      }
    }
    dirtyTileKeys.sort(compareIds);
  }

  const finalTiles: Readonly<Record<string, PlayerExploredTileView>> =
    allTilesIdenticalToPrevious && previous ? previous.view.tiles : tilesRecord;

  // Cities: own cities + currently visible foreign cities + remembered cities from trusted fogged snapshots.
  const citiesById = new Map<string, PlayerCityView>();
  const viewerCityIds = optionalArray(viewer.cities);
  for (const cityId of viewerCityIds) {
    const city = entryOf(allCities, cityId);
    if (!city || city.owner !== viewerId) continue;
    const buildings = optionalArray(city.buildings);
    citiesById.set(city.id, {
      id: city.id,
      name: city.name,
      owner: city.owner,
      position: { q: city.position.q, r: city.position.r },
      population: city.population,
      defense: buildings.includes('walls') || buildings.includes('star_fort') ? 'fortified' : 'open',
      hpBand: healthBand(typeof city.hp === 'number' && Number.isFinite(city.hp) ? city.hp : 100),
      confidence: 'visible',
      observedTurn: state.turn,
      isOwn: true,
    });
  }

  for (const key of visibleTileKeys) {
    const city = cityByTileKey.get(key);
    if (!city || citiesById.has(city.id)) continue;
    const buildings = optionalArray(city.buildings);
    citiesById.set(city.id, {
      id: city.id,
      name: city.name,
      owner: city.owner,
      position: { q: city.position.q, r: city.position.r },
      population: city.population,
      defense: buildings.includes('walls') || buildings.includes('star_fort') ? 'fortified' : 'open',
      hpBand: healthBand(typeof city.hp === 'number' && Number.isFinite(city.hp) ? city.hp : 100),
      confidence: 'visible',
      observedTurn: state.turn,
      isOwn: city.owner === viewerId,
    });
  }

  // Remembered cities and remembered units from trusted fogged tiles (sorted newest turn first, then key).
  const fogTrustedEntries: Array<{ readonly key: string; readonly tile: PlayerFogTileView & { readonly observation: PlayerFogObservation; readonly observedTurn: number } }> = [];
  for (const key of fogTileKeys) {
    const tileView = finalTiles[key];
    if (tileView?.visibility === 'fog' && tileView.trusted && tileView.observation !== null && tileView.observedTurn !== null) {
      fogTrustedEntries.push({
        key,
        tile: tileView as PlayerFogTileView & { readonly observation: PlayerFogObservation; readonly observedTurn: number },
      });
    }
  }
  fogTrustedEntries.sort((left, right) =>
    (right.tile.observedTurn - left.tile.observedTurn) || compareIds(left.key, right.key));

  const rememberedMinorCivIds = new Set<string>();
  for (const { tile } of fogTrustedEntries) {
    const obsCity = tile.observation.city;
    if (obsCity && !citiesById.has(obsCity.id)) {
      citiesById.set(obsCity.id, {
        id: obsCity.id,
        name: obsCity.name,
        owner: obsCity.owner,
        position: { q: tile.coord.q, r: tile.coord.r },
        population: obsCity.population,
        ...(obsCity.defense ? { defense: obsCity.defense } : {}),
        ...(obsCity.hpBand ? { hpBand: obsCity.hpBand } : {}),
        confidence: 'remembered',
        observedTurn: tile.observedTurn,
        isOwn: false,
      });
      if (classifyOwner(obsCity.owner) === 'minor') {
        rememberedMinorCivIds.add(obsCity.owner);
      }
    }
    for (const unit of tile.observation.units) {
      if (observedUnitsById.has(unit.id)) continue;
      observedUnitsById.set(unit.id, {
        id: unit.id,
        owner: unit.owner,
        type: unit.type,
        position: { q: tile.coord.q, r: tile.coord.r },
        health: null,
        healthBand: unit.healthBand,
        movementPointsLeft: null,
        hasMoved: null,
        hasActed: null,
        transportId: null,
        airBase: null,
        confidence: 'remembered',
        lastSeenTurn: tile.observedTurn,
        isOwn: false,
      });
    }
  }

  const citiesRecord: Record<string, PlayerCityView> = {};
  for (const cityId of [...citiesById.keys()].sort(compareIds)) {
    citiesRecord[cityId] = citiesById.get(cityId)!;
  }

  const unitsRecord: Record<string, PlayerUnitView> = {};
  for (const unitId of [...observedUnitsById.keys()].sort(compareIds)) {
    unitsRecord[unitId] = observedUnitsById.get(unitId)!;
  }

  // Known major civilizations (self + contacted + current visible evidence).
  let visibleOwnersCache: ReadonlySet<string> | undefined;
  const visibleTerritoryOwners = (): ReadonlySet<string> => {
    if (!visibleOwnersCache) {
      visibleOwnersCache = getOwnersWithVisibleTerritory(state, viewerId);
    }
    return visibleOwnersCache;
  };
  const viewerDip = optionalDiplomacy(viewer);
  const contactedSet = new Set<string>(viewerDip ? getContactedCivIds(state, viewerId) : []);
  const viewerAtWar = new Set<string>(optionalArray(viewerDip?.atWarWith));
  const viewerRelationships = viewerDip?.relationships;
  const knownCivIds: string[] = [];
  const knownCivs: Record<string, PlayerKnownCivView> = {};
  for (const civId of Object.keys(state.civilizations).sort(compareIds)) {
    const civ = requireMajorCiv(state.civilizations, civId, 'projectFreshOrIncremental');
    const isSelf = civId === viewerId;
    const hasDipAndUnits = viewerDip !== undefined && Array.isArray(civ.cities) && Array.isArray(civ.units);
    const listed = isSelf
      || (hasDipAndUnits ? shouldListMajorCivForViewer(state, viewerId, civId, visibleTerritoryOwners) : (
        visibleTerritoryOwners().has(civId)
        || [...observedUnitsById.values()].some(unit => unit.owner === civId)
        || [...citiesById.values()].some(city => city.owner === civId)
      ));
    if (!listed) continue;
    knownCivIds.push(civId);
    const hasEvidence = isSelf
      || (hasDipAndUnits ? hasCurrentVisibleEvidence(state, viewerId, civId, visibleTerritoryOwners) : (
        visibleTerritoryOwners().has(civId)
        || [...observedUnitsById.values()].some(unit => unit.owner === civId && unit.confidence === 'visible')
        || [...citiesById.values()].some(city => city.owner === civId && city.confidence === 'visible')
      ));
    const relationshipValue = isSelf ? null : (viewerRelationships?.[civId] ?? null);
    knownCivs[civId] = {
      id: civ.id,
      name: civ.name,
      color: civ.color,
      civType: civ.civType,
      isEliminated: Boolean(civ.isEliminated),
      isSelf,
      hasContact: isSelf || contactedSet.has(civId),
      hasCurrentVisibleEvidence: hasEvidence,
      atWar: !isSelf && viewerAtWar.has(civId),
      relationship: typeof relationshipValue === 'number' && Number.isFinite(relationshipValue) ? relationshipValue : null,
    };
  }

  // Known minor civilizations (discovered or visible/remembered city).
  const knownMinorCivIds: string[] = [];
  const knownMinorCivs: Record<string, PlayerKnownMinorCivView> = {};
  const visibleCityIds = new Set<string>(
    visibleTileKeys
      .map(key => finalTiles[key])
      .filter((tile): tile is PlayerVisibleTileView => tile?.visibility === 'visible' && tile.cityId !== null)
      .map(tile => tile.cityId!),
  );
  const allMinorCivs = optionalRecord(state.minorCivs);
  const minorDefsById = new Map(MINOR_CIV_DEFINITIONS.map(def => [def.id, def]));
  for (const minorId of Object.keys(allMinorCivs).sort(compareIds)) {
    const minor = requireIndex(allMinorCivs, minorId);
    const isKnown = hasDiscoveredMinorCiv(state, viewerId, minorId)
      || visibleCityIds.has(minor.cityId)
      || rememberedMinorCivIds.has(minorId);
    if (!isKnown) continue;
    knownMinorCivIds.push(minorId);
    const minorDef = minorDefsById.get(minor.definitionId);
    const minorAtWar = optionalArray(isRecord(minor.diplomacy) ? minor.diplomacy.atWarWith : undefined);
    knownMinorCivs[minorId] = {
      id: minor.id,
      name: minorDef?.name ?? minor.definitionId,
      color: minorDef?.color ?? '#8b9bb4',
      isDestroyed: Boolean(minor.isDestroyed),
      atWar: viewerAtWar.has(minorId) || minorAtWar.includes(viewerId),
      cityId: minor.cityId,
    };
  }

  // Known resources (revealed by viewer's completed tech, across both visible and trusted fogged tiles).
  const knownResources: PlayerKnownResourceView[] = [];
  for (const key of exploredKeys) {
    const tileView = finalTiles[key];
    if (!tileView) continue;
    if (tileView.visibility === 'visible' && tileView.resource !== null) {
      knownResources.push({
        resource: tileView.resource,
        position: { q: tileView.coord.q, r: tileView.coord.r },
        owner: tileView.owner,
        confidence: 'visible',
        observedTurn: tileView.observedTurn,
      });
    } else if (
      tileView.visibility === 'fog'
      && tileView.trusted
      && tileView.observation !== null
      && tileView.observation.resource !== null
      && tileView.observedTurn !== null
    ) {
      knownResources.push({
        resource: tileView.observation.resource,
        position: { q: tileView.coord.q, r: tileView.coord.r },
        owner: tileView.observation.owner,
        confidence: 'remembered',
        observedTurn: tileView.observedTurn,
      });
    }
  }

  // Territory frontiers strictly on currently visible tiles.
  const visibleFrontiers: Record<string, PlayerTerritoryFrontierView> = {};
  const rawFrontiers = state.territoryFrontiers;
  if (rawFrontiers) {
    for (const key of visibleTileKeys) {
      const frontier = entryOf(rawFrontiers, key);
      if (!frontier) continue;
      const holderCity = entryOf(allCities, frontier.holderCityId);
      const challengerCity = entryOf(allCities, frontier.challengerCityId);
      const holderCiv = getMajorCiv(state.civilizations, frontier.holderCivId);
      const challengerCiv = getMajorCiv(state.civilizations, frontier.challengerCivId);
      const frontierCoord = isRecord(frontier.coord)
        && typeof frontier.coord.q === 'number'
        && typeof frontier.coord.r === 'number'
        ? { q: frontier.coord.q, r: frontier.coord.r }
        : (parseHexKeyCoord(key) ?? { q: 0, r: 0 });
      visibleFrontiers[key] = {
        coord: frontierCoord,
        holderCivId: frontier.holderCivId,
        challengerCivId: frontier.challengerCivId,
        holderCityId: frontier.holderCityId,
        challengerCityId: frontier.challengerCityId,
        holderLabel: holderCity?.name ?? holderCiv?.name ?? frontier.holderCivId,
        challengerLabel: challengerCity?.name ?? challengerCiv?.name ?? frontier.challengerCivId,
        progress: frontier.progress,
        trend: frontier.trend,
        reason: frontier.reason,
      };
    }
  }

  // Known completed rival legendary landmarks (viewer-scoped wonder intel).
  const completedRivalKeys = new Set(
    getLegendaryWonderIntelForViewer(state, viewerId)
      .filter(entry => entry.kind === 'completed')
      .map(entry => `${entry.wonderId}:${entry.civId}`),
  );
  const knownRivalLegendaryLandmarks: PlayerKnownLandmarkView[] = getLegendaryWonderHostLocationIntelForViewer(state, viewerId)
    .filter(entry => completedRivalKeys.has(`${entry.wonderId}:${entry.civId}`))
    .map(entry => ({
      id: entry.id,
      wonderId: entry.wonderId,
      wonderName: getLegendaryWonderDefinition(entry.wonderId)?.name ?? entry.wonderId,
      civId: entry.civId,
      cityName: entry.cityName,
      coord: { q: entry.coord.q, r: entry.coord.r },
      learnedTurn: entry.learnedTurn,
    }))
    .sort((left, right) =>
      compareIds(hexKey(left.coord), hexKey(right.coord))
      || compareIds(left.wonderId, right.wonderId)
      || compareIds(left.civId, right.civId));

  const viewerSummary: PlayerSeatSummary = {
    id: viewer.id,
    name: viewer.name,
    color: viewer.color,
    civType: viewer.civType,
    isHuman: Boolean(viewer.isHuman),
    isEliminated: Boolean(viewer.isEliminated),
    era: resolveCivilizationEra(completedTechs),
    completedTechs,
    ownCityIds: [...viewerCityIds].sort(compareIds),
    ownUnitIds: [...ownUnitIdsSet].sort(compareIds),
  };

  const map: PlayerMapMeta = {
    width: state.map.width,
    height: state.map.height,
    wrapsHorizontally: Boolean(state.map.wrapsHorizontally),
  };

  const payload = {
    kind: 'player' as const,
    viewerId,
    viewerExists: true,
    playthroughId: state.playthroughId ?? null,
    turn: state.turn,
    isActiveSeat: state.currentPlayer === viewerId,
    map,
    viewer: viewerSummary,
    tiles: finalTiles,
    visibleTileKeys,
    fogTileKeys,
    knownCivIds,
    knownCivs,
    knownMinorCivIds,
    knownMinorCivs,
    cities: citiesRecord,
    units: unitsRecord,
    knownResources,
    visibleFrontiers,
    knownRivalLegendaryLandmarks,
  };

  const scope = computePlaythroughScope(state);
  const digest = fnv1a32(streamSource(['player-view', scope, viewerId, JSON.stringify(payload)])).toString(16).padStart(8, '0');
  const revisionKey = `player:${scope}:${viewerId}:${digest}`;

  const view = freezePublishedState<PlayerView>({
    ...payload,
    revisionKey,
  });

  return {
    view,
    dirtyTileKeys,
    reusedTileCount,
    rebuiltTileCount,
    visibleTileSourceRefs,
    fogSnapshotRefs,
    fogRecentFlags,
  };
}

/**
 * Fresh uncached reference projection of `PlayerView` (#2468).
 * Use in tests and differential verifiers to prove cached projections match a clean rebuild.
 */
export function buildPlayerViewReference(state: GameState, viewerId: string): PlayerView {
  return projectFreshOrIncremental(state, viewerId).view;
}

/**
 * Projects a viewer- and playthrough-scoped `PlayerView` using `cache`, returning revision metadata,
 * dirty tile keys, and structural-sharing counts (#2468).
 */
export function projectPlayerView(
  state: GameState,
  viewerId: string,
  cache: PlayerViewCache = defaultPlayerViewCache,
): PlayerViewProjectionResult {
  const scopeKey = computeScopeKey(state, viewerId);
  const inputs = captureInputs(state, viewerId);
  const previous = cache.entries.get(scopeKey);

  if (previous && inputsExactlyMatch(previous.inputs, inputs)) {
    // Refresh LRU ordering.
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

  const built = projectFreshOrIncremental(state, viewerId, previous);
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
 * Builds (or reuses via cache) the immutable, serializable `PlayerView` for `viewerId` (#2468).
 * Never falls back permissively for an unknown viewer.
 */
export function buildPlayerView(
  state: GameState,
  viewerId: string,
  cache: PlayerViewCache = defaultPlayerViewCache,
): PlayerView {
  return projectPlayerView(state, viewerId, cache).view;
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
