import type { Camera } from '@/application/view-models/camera';
import { getVisibility, type VisibilityMap } from '@/domain/visibility';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, hexToPixel } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { getVisibleHexViewportCopies } from './city-renderer';
import { drawMeadowGust } from './hex-renderer';
import { spriteCache } from './sprites/sprite-loader';
import { LOD_SPRITE_ZOOM_THRESHOLD } from './sprites/sprite-system';
import { getDamage, type GameState } from './unit-map-presentation';
import { getMovementAnimationPosition, type UnitMovementAnimation } from './unit-movement-animation';
import { drawUnitGlyph } from './unit-renderer';
import { resolveUnitVisual } from './unit-visual-resolver';
import { getHorizontalWrapRenderCoords } from './wrap-rendering';

type TimedMovement = UnitMovementAnimation & { startTime: number };

export interface MovementTerrainAccent {
  animation: TimedMovement;
  anchor: HexCoord;
  step: number;
  x: number;
  y: number;
}

function isVisibleMeadow(state: GameState, visibility: VisibilityMap, coord: HexCoord): boolean {
  if (getVisibility(visibility, coord) !== 'visible') return false;
  const tile = state.map.tiles[hexKey(coord)];
  return tile?.terrain === 'grassland' && tile.improvement === 'none'
    && !tile.hasRoad && !tile.hasRiver && !tile.wonder && !tile.freightPassage;
}

/** Choose at most one on-screen accent when an ordinary scout movement starts. */
export function selectMovementAccent(
  state: GameState, camera: Camera, animation: TimedMovement,
): MovementTerrainAccent | undefined {
  const viewer = state.currentPlayer;
  const visibility = state.civilizations[viewer]?.visibility;
  if (!visibility) return;

  const { width, height } = camera;
  for (let i = 1; i < animation.path.length; i++) {
    const anchor = requireIndex(animation.path, i);
    if (!isVisibleMeadow(state, visibility, anchor)) continue;
    const copies = getVisibleHexViewportCopies(state, camera, viewer, anchor);
    const copy = copies.find(({ x, y }) => x >= 0 && x < width && y >= 0 && y < height);
    if (copy) return { animation, anchor, step: i - 1, x: copy.x, y: copy.y };
  }
}

/** Return false when the anchor has lost its eligibility. The movement owns all paint scheduling. */
export function paintMovementAccent(
  ctx: CanvasRenderingContext2D, state: GameState, size: number, visibility: VisibilityMap | undefined,
  accent: MovementTerrainAccent, now: number,
): boolean {
  if (!visibility || !isVisibleMeadow(state, visibility, accent.anchor)) return false;
  const { animation, step, x, y } = accent;
  // Use the scout tween's equal-duration segments. Only the selected meadow reacts on a long route.
  const progress = ((now - animation.startTime) / animation.duration) * (animation.path.length - 1) - step;
  if (progress > 0 && progress < 1) drawMeadowGust(ctx, x, y, size, progress);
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
