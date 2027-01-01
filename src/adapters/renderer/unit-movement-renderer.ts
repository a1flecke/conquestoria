import type { Camera } from '@/application/view-models/camera';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getVisibility, type VisibilityMap } from '@/domain/visibility';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, hexToPixel, mapNeighborEdges } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { getVisibleHexViewportCopies } from './city-renderer';
import { drawMeadowGust } from './hex-renderer';
import { spriteCache } from './sprites/sprite-loader';
import { LOD_SPRITE_ZOOM_THRESHOLD } from './sprites/sprite-system';
import { getDamage, type GameState } from './unit-map-presentation';
import { getMovementAnimationPosition, type UnitMovementAnimation } from './unit-movement-animation';
import { drawUnitGlyph } from './unit-renderer';
import { resolveUnitVisual } from './unit-visual-resolver';
import {
  drawWaterMovementAccent, FISH_SCHOOL_DURATION_MS, hasFishSchoolClearance, isLiveWaterAccent,
  selectRiverRipple, selectShoreCrest, type FishSchoolFrame, type WaterMovementAccent,
} from './terrain/water-movement-accent';
import { drawWoodlandDeer } from './terrain/woodland-movement-accent';
import { getHorizontalWrapRenderCoords } from './wrap-rendering';

type TimedMovement = UnitMovementAnimation & { startTime: number };

export interface MovementTerrainAccent {
  animation: TimedMovement;
  anchor: HexCoord;
  step: number;
  x: number;
  y: number;
  water?: WaterMovementAccent;
  deer?: { woodland: HexCoord; facing: number };
  rivers?: GameState['map']['rivers'];
}

function isVisibleMeadow(state: GameState, visibility: VisibilityMap, coord: HexCoord): boolean {
  if (getVisibility(visibility, coord) !== 'visible') return false;
  const tile = state.map.tiles[hexKey(coord)];
  return tile?.terrain === 'grassland' && tile.improvement === 'none'
    && !tile.hasRoad && !tile.hasRiver && !tile.wonder && !tile.freightPassage;
}

function isLiveClearing(map: GameState['map'], visibility: VisibilityMap, coord: HexCoord): boolean {
  if (getVisibility(visibility, coord) !== 'visible') return false;
  const tile = map.tiles[hexKey(coord)];
  return (tile?.terrain === 'grassland' || tile?.terrain === 'plains')
    && tile.improvement === 'none' && !tile.improvementTurnsLeft && !tile.hasRoad
    && !tile.roadTurnsLeft && !tile.hasRiver && !tile.wonder && !tile.freightPassage;
}

function isLiveWoodland(map: GameState['map'], visibility: VisibilityMap, coord: HexCoord): boolean {
  return getVisibility(visibility, coord) === 'visible' && map.tiles[hexKey(coord)]?.terrain === 'forest';
}

/** Choose at most one on-screen accent from the active viewer's actual movement path. */
export function selectMovementAccent(
  state: GameState, camera: Camera, animation: TimedMovement, revealedTiles?: readonly HexCoord[],
): MovementTerrainAccent | undefined {
  const viewer = state.currentPlayer;
  const visibility = state.civilizations[viewer]?.visibility;
  if (!visibility) return;

  const type = animation.unit.type;
  const domain = UNIT_DEFINITIONS[type].domain ?? 'land';
  if (domain !== 'land' && domain !== 'naval') return;

  const { width, height } = camera;
  const onScreen = (coord: HexCoord) => getVisibleHexViewportCopies(state, camera, viewer, coord)
    .find(({ x, y }) => x >= 0 && x < width && y >= 0 && y < height);
  const steps = animation.path.length - 1;
  if (domain === 'land' && steps >= 3 && revealedTiles?.length
    && getVisibility(visibility, animation.to) === 'visible') {
    for (const { neighbor: anchor } of mapNeighborEdges(state.map, animation.to)) {
      const key = hexKey(anchor);
      if (!revealedTiles.some(coord => hexKey(coord) === key)
        || animation.path.some(coord => hexKey(coord) === key)
        || !isLiveClearing(state.map, visibility, anchor)) continue;
      const woodland = mapNeighborEdges(state.map, anchor)
        .find(({ neighbor }) => isLiveWoodland(state.map, visibility, neighbor));
      if (!woodland) continue;
      const copy = onScreen(anchor);
      if (copy) {
        const facing = woodland.direction < 3 ? 1 : -1;
        return { animation, anchor, step: 0, ...copy, deer: { woodland: woodland.neighbor, facing } };
      }
    }
  }

  const stepDuration = animation.duration / steps;
  for (let i = 1; i < animation.path.length; i++) {
    const from = requireIndex(animation.path, i - 1);
    const to = requireIndex(animation.path, i);
    const water = domain === 'naval'
      ? selectShoreCrest(state.map, visibility, from, to)
      : selectRiverRipple(state.map, visibility, from, to);
    if (water) {
      const copy = onScreen(from);
      if (!copy) continue;
      if (water.kind === 'shore' && steps >= 3 && (steps - i + 1) * stepDuration >= FISH_SCHOOL_DURATION_MS
        && hasFishSchoolClearance(state.map, visibility, from)) {
        return { animation, anchor: from, step: i - 1, ...copy, water: { ...water, kind: 'fish' } };
      }
      return { animation, anchor: from, step: i - 1, ...copy, water, rivers: state.map.rivers };
    }

    if (type !== 'scout' || !isVisibleMeadow(state, visibility, to)) continue;
    const copy = onScreen(to);
    if (copy) return { animation, anchor: to, step: i - 1, ...copy };
  }
}

/** Prepare one tile-local paint beneath its markers. Null retires the accent. */
export function getFishSchoolFrame(
  state: GameState, visibility: VisibilityMap | undefined, accent: MovementTerrainAccent, now: number,
): FishSchoolFrame | undefined | null {
  const { animation, anchor, step, water, x, y } = accent;
  if (!visibility || water?.kind !== 'fish') return null;
  const stepDuration = animation.duration / (animation.path.length - 1);
  const elapsed = now - animation.startTime - step * stepDuration;
  const next = requireIndex(animation.path, step + 1);
  if (elapsed >= FISH_SCHOOL_DURATION_MS || getVisibility(visibility, next) !== 'visible'
    || !isLiveWaterAccent(state.map, visibility, anchor, water)
    || !hasFishSchoolClearance(state.map, visibility, anchor)) return null;
  if (elapsed > 0) return { x, y, water, progress: elapsed / FISH_SCHOOL_DURATION_MS };
}

/** Return false when the anchor has lost its eligibility. The movement owns all paint scheduling. */
export function paintMovementAccent(
  ctx: CanvasRenderingContext2D, state: GameState, size: number, visibility: VisibilityMap | undefined,
  accent: MovementTerrainAccent, now: number,
): boolean {
  if (!visibility) return false;
  const { animation, anchor, step, water, x, y } = accent;
  const stepDuration = animation.duration / (animation.path.length - 1);
  const elapsed = now - animation.startTime - step * stepDuration;
  if (accent.deer) {
    if (!isLiveClearing(state.map, visibility, anchor)
      || !isLiveWoodland(state.map, visibility, accent.deer.woodland)) return false;
    // The command commits sight before the slide. Place the pose within the
    // existing movement, then let the final movement paint clear it.
    const progress = elapsed / animation.duration;
    if (progress >= 0.85) return false;
    if (progress > 0.18) drawWoodlandDeer(ctx, x, y, size, accent.deer.facing, (progress - 0.18) / 0.67);
  } else if (water) {
    if ((water.kind === 'river' && accent.rivers !== state.map.rivers) ||
      !isLiveWaterAccent(state.map, visibility, anchor, water)) return false;
    const duration = water.kind === 'shore' ? Math.min(420, (animation.path.length - 1 - step) * stepDuration) : stepDuration;
    if (elapsed > 0 && elapsed < duration) drawWaterMovementAccent(ctx, x, y, size, water, elapsed / duration);
  } else {
    if (!isVisibleMeadow(state, visibility, anchor)) return false;
    if (elapsed > 0 && elapsed < stepDuration) drawMeadowGust(ctx, x, y, size, elapsed / stepDuration);
  }
  return true;
}

export function drawUnitMovementAnimations(
  ctx: CanvasRenderingContext2D, state: GameState, camera: Camera, animations: readonly TimedMovement[],
  now: number, colorLookup: Record<string, string>, viewerVisibility: VisibilityMap,
  overlayActiveIds: ReadonlySet<string>,
): void {
  for (const animation of animations) {
    const elapsed = now - animation.startTime;
    const progress = animation.duration <= 0
      ? 1
      : Math.min(1, Math.max(0, elapsed / animation.duration));
    const frame = getMovementAnimationPosition(animation, progress);
    if (getVisibility(viewerVisibility, animation.to) === 'unexplored') continue;
    const renderCoords = state.map.wrapsHorizontally
      ? getHorizontalWrapRenderCoords(frame.coord, state.map.width, camera)
      : [frame.coord];
    const visual = resolveUnitVisual(state, animation.unit, colorLookup, frame.motion);
    const useSprites = camera.zoom >= LOD_SPRITE_ZOOM_THRESHOLD;
    const sprite = useSprites
      ? spriteCache.getUnitMotion(animation.unit.type, visual.spriteOwnerId, frame.motion, getDamage(animation.unit))
      : null;
    for (const renderCoord of overlayActiveIds.has(animation.unit.id) ? [] : renderCoords) {
      if (!camera.isHexVisible(renderCoord)) continue;
      const pixel = hexToPixel(renderCoord, camera.hexSize);
      const screen = camera.worldToScreen(pixel.x, pixel.y);
      drawUnitGlyph(ctx, state, animation.unit, screen.x, screen.y, camera.hexSize * camera.zoom, colorLookup, {
        stackSize: 1,
        stackIndex: 0,
        motion: frame.motion,
        useSprites,
        spriteOverride: sprite,
      });
    }
  }
}
