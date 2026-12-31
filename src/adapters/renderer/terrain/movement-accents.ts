import type { Camera } from '@/application/view-models/camera';
import type { MapRenderView } from '@/application/view-models/map-render-view.types';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapNeighborEdges } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { drawMeadowGust } from '../hex-renderer';
import type { UnitMovementAnimation } from '../unit-movement-animation';
import { getHexViewportCopies } from '../wrap-rendering';
import { riverReflectionAtCrossing } from './river-crossings';
import {
  drawWaterMovementAccent, FISH_SCHOOL_DURATION_MS, hasFishSchoolClearance, isLiveWaterAccent,
  selectRiverRipple, selectShoreCrest, type FishSchoolFrame, type WaterMovementAccent,
} from './water-movement-accent';
import { drawWoodlandDeer } from './woodland-movement-accent';

type TimedMovement = UnitMovementAnimation & { startTime: number };
interface AccentAnchor {
  animation: TimedMovement;
  anchor: HexCoord;
  step: number;
  x: number;
  y: number;
}

type OverlayAccent = AccentAnchor & (
  | { kind: 'meadow' }
  | { kind: 'deer'; woodland: HexCoord; facing: number }
  | { kind: 'river'; water: WaterMovementAccent<'river'> }
  | { kind: 'shore'; water: WaterMovementAccent<'shore'> }
);
type SelectedAccent = OverlayAccent | (AccentAnchor & { kind: 'fish'; water: WaterMovementAccent<'fish'> });
export type MovementTerrainAccent = SelectedAccent
  | { kind: 'pending'; animation: TimedMovement; revealedTiles?: readonly HexCoord[] };

interface AccentScene {
  view: Pick<MapRenderView, 'viewerExists' | 'map' | 'tiles' | 'rivers'>;
  units: readonly { coord: HexCoord }[];
  pirateBases: readonly { coord: HexCoord }[];
}

interface OverlayFrame {
  accent: OverlayAccent;
  progress: number;
}

interface AccentFrame {
  active: SelectedAccent;
  tilePaint?: FishSchoolFrame;
  overlayPaint?: OverlayFrame;
}

function isVisibleMeadow(view: AccentScene['view'], coord: HexCoord): boolean {
  const tile = view.tiles[hexKey(coord)];
  return tile?.visibility === 'visible' && tile.terrain === 'grassland' && tile.improvement === 'none'
    && !tile.hasRoad && !tile.hasRiver && !tile.wonder && !tile.freightPassage;
}

function isClearWoodlandEdge(scene: AccentScene, coord: HexCoord): boolean {
  const key = hexKey(coord);
  const tile = scene.view.tiles[key];
  if (tile?.visibility !== 'visible') return false;
  if ((tile.terrain !== 'grassland' && tile.terrain !== 'plains') || tile.improvement !== 'none'
    || tile.improvementTurnsLeft || tile.hasRoad || tile.roadTurnsLeft || tile.hasRiver
    || tile.wonder || tile.freightPassage) return false;
  return !tile.hasProjectedCity && !tile.isVillage && !tile.lairGlyph
    && !tile.resource
    && !scene.units.some(unit => hexKey(unit.coord) === key)
    && !scene.pirateBases.some(base => hexKey(base.coord) === key);
}

function isLiveWoodland(view: AccentScene['view'], coord: HexCoord): boolean {
  const tile = view.tiles[hexKey(coord)];
  return tile?.visibility === 'visible' && tile.terrain === 'forest';
}

/** Choose at most one eligible, on-screen accent from the active viewer's actual move. */
function selectMovementAccent(
  scene: AccentScene, camera: Camera,
  { animation, revealedTiles }: Extract<MovementTerrainAccent, { kind: 'pending' }>,
): SelectedAccent | undefined {
  const { view } = scene;
  const type = animation.unit.type;
  const domain = UNIT_DEFINITIONS[type].domain ?? 'land';
  if (domain !== 'land' && domain !== 'naval') return;

  const { width, height } = camera;
  const onScreen = (coord: HexCoord) => getHexViewportCopies(view.map, camera, coord)
    .find(({ x, y }) => x >= 0 && x < width && y >= 0 && y < height);
  const steps = animation.path.length - 1;
  if (domain === 'land' && steps >= 3 && revealedTiles?.length
    && view.tiles[hexKey(animation.to)]?.visibility === 'visible') {
    for (const { neighbor: anchor } of mapNeighborEdges(view.map, animation.to)) {
      const key = hexKey(anchor);
      if (!revealedTiles.some(coord => hexKey(coord) === key)
        || animation.path.some(coord => hexKey(coord) === key)
        || !isClearWoodlandEdge(scene, anchor)) continue;
      const woodland = mapNeighborEdges(view.map, anchor)
        .find(({ neighbor }) => isLiveWoodland(view, neighbor));
      if (!woodland) continue;
      const copy = onScreen(anchor);
      if (copy) {
        const facing = woodland.direction < 3 ? 1 : -1;
        return { kind: 'deer', animation, anchor, step: 0, ...copy, woodland: woodland.neighbor, facing };
      }
    }
  }

  const stepDuration = animation.duration / steps;
  for (let i = 1; i < animation.path.length; i++) {
    const from = requireIndex(animation.path, i - 1);
    const to = requireIndex(animation.path, i);
    const water = domain === 'naval'
      ? selectShoreCrest(view, from, to)
      : selectRiverRipple(view, from, to);
    if (water) {
      const copy = onScreen(from);
      if (!copy) continue;
      const anchor = { animation, anchor: from, step: i - 1, ...copy };
      if (water.kind === 'river') return { ...anchor, kind: 'river', water };
      if (steps >= 3 && (steps - i + 1) * stepDuration >= FISH_SCHOOL_DURATION_MS
        && hasFishSchoolClearance(view, from)) {
        return { ...anchor, kind: 'fish', water: { ...water, kind: 'fish' } };
      }
      return { ...anchor, kind: 'shore', water };
    }

    if (type !== 'scout' || !isVisibleMeadow(view, to)) continue;
    const copy = onScreen(to);
    if (copy) return { kind: 'meadow', animation, anchor: to, step: i - 1, ...copy };
  }
}

/** Resolve pending moves against the same viewer scene used for paint-time revalidation. */
export function prepareMovementAccentFrame(
  accent: MovementTerrainAccent, scene: AccentScene, camera: Camera, now: number,
): AccentFrame | undefined {
  const { view } = scene;
  if (!view.viewerExists) return;
  const active = accent.kind === 'pending' ? selectMovementAccent(scene, camera, accent) : accent;
  if (!active) return;
  const { animation, anchor, step, x, y } = active;
  const steps = animation.path.length - 1;
  const stepDuration = animation.duration / steps;
  const elapsed = now - animation.startTime - step * stepDuration;
  switch (active.kind) {
    case 'fish': {
      const next = requireIndex(animation.path, step + 1);
      if (elapsed >= FISH_SCHOOL_DURATION_MS || view.tiles[hexKey(next)]?.visibility !== 'visible'
        || !isLiveWaterAccent(view, anchor, active.water)
        || !hasFishSchoolClearance(view, anchor)) return;
      const tilePaint = elapsed > 0 ? { x, y, water: active.water, progress: elapsed / FISH_SCHOOL_DURATION_MS } : undefined;
      return { active, tilePaint };
    }
    case 'deer': {
      if (!isClearWoodlandEdge(scene, anchor) || !isLiveWoodland(view, active.woodland)) return;
      // The command commits sight before the slide. Let the last movement frames clear the pose.
      const progress = elapsed / animation.duration;
      if (progress >= 0.85) return;
      return { active, overlayPaint: progress > 0.18 ? { accent: active, progress: (progress - 0.18) / 0.67 } : undefined };
    }
    case 'river': {
      if (!isLiveWaterAccent(view, anchor, active.water)) return;
      const reflection = riverReflectionAtCrossing(view.map, view.rivers, anchor, active.water.otherSide);
      if (!reflection || reflection.dx !== active.water.dx || reflection.dy !== active.water.dy) return;
      break;
    }
    case 'shore':
      if (!isLiveWaterAccent(view, anchor, active.water)) return;
      break;
    case 'meadow':
      if (!isVisibleMeadow(view, anchor)) return;
      break;
  }

  const duration = active.kind === 'shore' ? Math.min(420, (steps - step) * stepDuration) : stepDuration;
  return {
    active,
    overlayPaint: elapsed > 0 && elapsed < duration ? { accent: active, progress: elapsed / duration } : undefined,
  };
}

export function paintMovementAccent(ctx: CanvasRenderingContext2D, camera: Camera, frame?: OverlayFrame): void {
  if (!frame) return;
  const size = camera.hexSize * camera.zoom;
  const { accent, progress } = frame;
  const { x, y } = accent;
  switch (accent.kind) {
    case 'deer': drawWoodlandDeer(ctx, x, y, size, accent.facing, progress); break;
    case 'meadow': drawMeadowGust(ctx, x, y, size, progress); break;
    case 'river':
    case 'shore': drawWaterMovementAccent(ctx, x, y, size, accent.water, progress); break;
  }
}
