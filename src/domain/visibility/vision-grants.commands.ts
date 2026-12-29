import type { GameMap, GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { VisibilityMap, VisibilityState } from './visibility.types';
import { withMajorCiv } from '@/domain/civs';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { canonicalVisibilityCoord, getVisibilityRange } from './visibility-map.queries';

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
  if (!viewer || viewer.isEliminated || !visibility) return state;

  const atWarWith = new Set(viewer.diplomacy.atWarWith);
  for (const [otherCivId, otherCiv] of Object.entries(state.civilizations)) {
    if (otherCivId !== viewerCivId && !otherCiv.isEliminated && otherCiv.diplomacy.atWarWith.includes(viewerCivId)) {
      atWarWith.add(otherCivId);
    }
  }
  for (const [minorId, minor] of Object.entries(state.minorCivs)) {
    if (!minor.isDestroyed && minor.diplomacy.atWarWith.includes(viewerCivId)) {
      atWarWith.add(minorId);
    }
  }
  if (atWarWith.size === 0) return state;

  let nextTiles: Record<string, VisibilityState> | null = null;
  for (const unit of Object.values(state.units)) {
    if (
      unit.owner === viewerCivId
      || unit.transportId
      || unit.airBase
      || !Number.isFinite(unit.health)
      || unit.health <= 0
    ) continue;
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
