import type { GameMap, GameState, HexCoord, HexTile, ResourceType, UnitType } from '@/core/types';
import { getMajorCiv } from '@/domain/civs';
import { getResourceDefinition } from '@/domain/resources';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { getMovementCost, getMovementCostForUnitInContext, getSeenForeignOccupiedKeys } from '@/domain/units';
import { getVisibility, isTrustedObservedLastSeenTile, type KnownMap } from '@/domain/visibility';
import type { PlayerView } from '@/engine/views';
import { compareIds } from '@/kernel/compare';
import { entryOf } from '@/kernel/record-entry';

function resolveRevealedResource(
  rawResource: string | null | undefined,
  completedTechs: ReadonlySet<string>,
): ResourceType | null {
  if (!rawResource) return null;
  const definition = getResourceDefinition(rawResource as ResourceType);
  return definition && completedTechs.has(definition.tech) ? definition.id : null;
}

function copyAuthorizedFreightPassage(
  passage: HexTile['freightPassage'],
  civId: string,
): HexTile['freightPassage'] {
  if (
    !passage
    || !(passage.ownerId === civId
      || (Array.isArray(passage.allowedOperatorIds) && passage.allowedOperatorIds.includes(civId)))
    || !Array.isArray(passage.approaches)
  ) {
    return undefined;
  }
  return {
    id: passage.id,
    ownerId: passage.ownerId,
    open: passage.open,
    allowedOperatorIds: [...passage.allowedOperatorIds],
    approaches: [
      { q: passage.approaches[0].q, r: passage.approaches[0].r },
      { q: passage.approaches[1].q, r: passage.approaches[1].r },
    ] as [HexCoord, HexCoord],
  };
}

/**
 * Terrain and ownership actually observed by this actor, aligned with M3.1 `PlayerView` (#2469 / M3.2).
 * Masks unrevealed strategic resources on both visible and fogged tiles, excludes untrusted fog snapshots
 * and unexplored tiles, and restricts river edges to tiles currently in view.
 */
export function buildKnownPathMap(
  state: Readonly<GameState>,
  civId: string,
  playerView?: PlayerView,
): KnownMap {
  if (playerView && playerView.viewerId === civId) {
    if (!playerView.viewerExists) return { ...state.map, tiles: {}, rivers: [] } as GameMap as KnownMap;
    // Last-seen tiles remember the presence of a river, not its exact edge. Never
    // consult a hidden live edge to optimize a belief route.
    const rivers = state.map.rivers.filter(edge =>
      entryOf(playerView.tiles, hexKey(edge.from))?.visibility === 'visible'
      || entryOf(playerView.tiles, hexKey(edge.to))?.visibility === 'visible');

    const known: Record<string, HexTile> = {};
    const liveTiles = state.map.tiles;
    for (const [key, tileView] of Object.entries(playerView.tiles)) {
      const liveTile = entryOf(liveTiles, key);
      if (tileView.visibility === 'visible') {
        const visiblePassage = copyAuthorizedFreightPassage(liveTile?.freightPassage, civId);
        known[key] = {
          coord: { q: tileView.coord.q, r: tileView.coord.r },
          terrain: tileView.terrain,
          elevation: tileView.elevation,
          resource: tileView.resource,
          improvement: tileView.improvement,
          improvementTurnsLeft: tileView.improvementTurnsLeft,
          owner: tileView.owner,
          hasRiver: tileView.hasRiver,
          wonder: tileView.wonder,
          hasRoad: tileView.hasRoad,
          ...(tileView.roadTurnsLeft > 0 ? { roadTurnsLeft: tileView.roadTurnsLeft } : {}),
          ...(liveTile?.regionKey !== undefined ? { regionKey: liveTile.regionKey } : {}),
          ...(visiblePassage ? { freightPassage: visiblePassage } : {}),
        };
        continue;
      }
      if (!tileView.trusted || !tileView.observation) continue;
      const obs = tileView.observation;
      known[key] = {
        coord: { q: tileView.coord.q, r: tileView.coord.r },
        terrain: obs.terrain,
        elevation: obs.elevation,
        resource: obs.resource,
        improvement: obs.improvement,
        improvementTurnsLeft: obs.improvementTurnsLeft,
        owner: obs.owner,
        hasRiver: obs.hasRiver,
        wonder: obs.wonder,
        hasRoad: obs.hasRoad,
        // The landmass key is fixed at map generation. This hex was already observed.
        ...(liveTile?.regionKey !== undefined ? { regionKey: liveTile.regionKey } : {}),
      };
    }
    return { ...state.map, tiles: known, rivers } as GameMap as KnownMap;
  }

  // Fast path matching `PlayerView` tile rules byte-for-byte without hashing/freezing non-tile view sections
  // during high-frequency tactical lookahead queries.
  const actor = getMajorCiv(state.civilizations, civId);
  if (!actor) return { ...state.map, tiles: {}, rivers: [] } as GameMap as KnownMap;
  const visibilityTiles = actor.visibility.tiles;
  const lastSeen = actor.visibility.lastSeen;
  const completedTechSet = new Set<string>(actor.techState.completed);
  const rivers = state.map.rivers.filter(edge =>
    visibilityTiles[hexKey(edge.from)] === 'visible'
    || visibilityTiles[hexKey(edge.to)] === 'visible');
  const known: Record<string, HexTile> = {};
  const liveTiles = state.map.tiles;
  const exploredKeys = Object.keys(visibilityTiles)
    .filter(key => visibilityTiles[key] === 'visible' || visibilityTiles[key] === 'fog')
    .sort(compareIds);
  for (const key of exploredKeys) {
    const status = visibilityTiles[key];
    const liveTile = entryOf(liveTiles, key);
    if (status === 'visible') {
      if (!liveTile) continue;
      const visiblePassage = copyAuthorizedFreightPassage(liveTile.freightPassage, civId);
      known[key] = {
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
        ...(liveTile.roadTurnsLeft && liveTile.roadTurnsLeft > 0 ? { roadTurnsLeft: liveTile.roadTurnsLeft } : {}),
        ...(liveTile.regionKey !== undefined ? { regionKey: liveTile.regionKey } : {}),
        ...(visiblePassage ? { freightPassage: visiblePassage } : {}),
      };
      continue;
    }
    const snapshot = lastSeen ? entryOf(lastSeen, key) : undefined;
    if (!isTrustedObservedLastSeenTile(snapshot)) continue;
    known[key] = {
      coord: { q: snapshot.coord.q, r: snapshot.coord.r },
      terrain: snapshot.terrain,
      elevation: snapshot.elevation,
      resource: resolveRevealedResource(snapshot.resource, completedTechSet),
      improvement: snapshot.improvement,
      improvementTurnsLeft: snapshot.improvementTurnsLeft,
      owner: snapshot.owner,
      hasRiver: snapshot.hasRiver,
      wonder: snapshot.wonder,
      hasRoad: Boolean(snapshot.hasRoad),
      ...(liveTile?.regionKey !== undefined ? { regionKey: liveTile.regionKey } : {}),
    };
  }
  return { ...state.map, tiles: known, rivers } as GameMap as KnownMap;
}

/**
 * #1866: the nearest land tile, walking over known land from `origins`, that borders a tile this civ has never
 * explored: where a scout should go to see more of its own landmass. Null once everything reachable on foot has been
 * seen. Reads only the civ's own known map and visibility (`isUnexplored`), so it cannot learn anything hidden. Breadth
 * first, so the first frontier found is the nearest; neighbours are visited in `mapNeighbors` order, origins in the
 * order given.
 *
 * #1934: `isBlocked` names the known tiles the walker may never enter (a foreign city, a camp). The search does not
 * walk through them: a frontier only reachable past one is no frontier for that walker, and the planner left a scout
 * beside such a city to an auto-explore that had no move.
 */
export function findLandFrontier(
  knownMap: KnownMap,
  origins: readonly HexCoord[],
  isUnexplored: (coord: HexCoord) => boolean,
  isBlocked: (key: string) => boolean = () => false,
): HexCoord | null {
  return findFrontier(knownMap, origins.filter(origin => {
    const tile = entryOf(knownMap.tiles, hexKey(origin));
    return tile !== undefined && Number.isFinite(getMovementCost(tile.terrain));
  }), isUnexplored, tile => Number.isFinite(getMovementCost(tile.terrain)) && !isBlocked(hexKey(tile.coord)));
}

/**
 * #1934: where a walk along `route` (a believed route over the civ's known map, start first) should stop: its last step
 * before the first one the civ cannot see, or null when it has none in sight. Past sight, a city founded or a camp raised
 * since the civ last looked may close the way; the executor then refused the journey before the unit moved, so the unit
 * never saw why, and the same journey was ordered every round. Nothing unseen stands on a visible tile, so this leg can
 * be walked; from its end the unit plans again with what it has seen. When the whole route is in sight it is the
 * route's end. It never ends where `canStopAt` refuses: a tile another civ's unit stands on in sight would refuse the
 * journey there (the walk itself goes round such a tile).
 */
export function lastStepInSight(
  route: readonly HexCoord[] | null,
  isVisible: (coord: HexCoord) => boolean,
  canStopAt: (coord: HexCoord) => boolean = () => true,
): HexCoord | null {
  let end: HexCoord | null = null;
  for (const step of route?.slice(1) ?? []) {
    if (!isVisible(step)) break;
    if (canStopAt(step)) end = step;
  }
  return end ? { ...end } : null;
}

/**
 * #1934: the sea counterpart of `findLandFrontier`: the nearest known water tile `hull` can sail, from `origins` (a port
 * on land, or the ship itself), that borders a tile this civ has never explored. Where a ship should go to see more of
 * the world: a civ alone on its landmass meets no one any other way. The port itself is never the answer.
 */
export function findSeaFrontier(
  knownMap: KnownMap,
  origins: readonly HexCoord[],
  isUnexplored: (coord: HexCoord) => boolean,
  hull: UnitType,
): HexCoord | null {
  const sailable = (tile: HexTile) => Number.isFinite(getMovementCostForUnitInContext({ type: hull }, tile.terrain));
  return findFrontier(knownMap, origins.filter(origin => entryOf(knownMap.tiles, hexKey(origin)) !== undefined), isUnexplored, sailable);
}

/**
 * Breadth first from `origins` over known tiles `canEnter` accepts, to the first such tile with an unexplored neighbour.
 * Origins start the search whether or not they can be entered (a port city on land), but only an enterable tile is
 * ever the answer.
 */
function findFrontier(
  knownMap: KnownMap,
  origins: readonly HexCoord[],
  isUnexplored: (coord: HexCoord) => boolean,
  canEnter: (tile: HexTile) => boolean,
): HexCoord | null {
  const enterable = (key: string): boolean => {
    const tile = entryOf(knownMap.tiles, key);
    return tile !== undefined && canEnter(tile);
  };
  const visited = new Set<string>();
  let layer: HexCoord[] = [];
  for (const origin of origins) {
    const key = hexKey(origin);
    if (visited.has(key)) continue;
    visited.add(key);
    layer.push(origin);
  }
  while (layer.length > 0) {
    const next: HexCoord[] = [];
    for (const current of layer) {
      const neighbors = mapNeighbors(knownMap, current);
      if (enterable(hexKey(current)) && neighbors.some(neighbor => isUnexplored(neighbor))) return current;
      for (const neighbor of neighbors) {
        const key = hexKey(neighbor);
        if (visited.has(key) || !enterable(key)) continue;
        visited.add(key);
        next.push(neighbor);
      }
    }
    layer = next;
  }
  return null;
}

/** #1934: the tiles where this civ sees another civ's unit standing. No journey of its ends on one, and no settler of
 * its may walk through one. Fog-safe: units of civs it has not met count, since it sees them; a concealed unit does not. */
export function visibleForeignUnitKeys(state: GameState, civId: string): Set<string> {
  // #1934: the resolver's own rule, so a concealed unit stays out of the AI's plans as it stays out of a detour.
  return getSeenForeignOccupiedKeys(state, civId, civId);
}

/** #1693 / #2469: the barbarian camps this civ has explored, via `PlayerView` when available. */
export function knownCampKeys(state: GameState, civId: string, playerView?: PlayerView): Set<string> {
  if (playerView && playerView.viewerId === civId) {
    if (!playerView.viewerExists) return new Set();
    return new Set(Object.values(state.barbarianCamps)
      .filter(camp => Object.prototype.hasOwnProperty.call(playerView.tiles, hexKey(camp.position)))
      .map(camp => hexKey(camp.position)));
  }
  const visibility = getMajorCiv(state.civilizations, civId)?.visibility;
  if (!visibility) return new Set();
  return new Set(Object.values(state.barbarianCamps)
    .filter(camp => getVisibility(visibility, camp.position) !== 'unexplored')
    .map(camp => hexKey(camp.position)));
}

/** #1934: the tiles no settler of this civ may walk through or settle on, as far as it knows: another civ's unit it
 * sees standing there, or a camp it remembers (no unit of a civ may enter a camp's tile). */
export function settlerClosedKeys(state: GameState, civId: string): Set<string> {
  return new Set([...visibleForeignUnitKeys(state, civId), ...knownCampKeys(state, civId)]);
}
