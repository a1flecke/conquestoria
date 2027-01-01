import type { Camera } from '@/application/view-models/camera';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getVisibility, type VisibilityMap } from '@/domain/visibility';
import type { GameMap } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapNeighborEdges } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { drawMeadowGust, hasVisibleTerrainResource } from '../hex-renderer';
import type { UnitMovementAnimation } from '../unit-movement-animation';
import { getHexViewportCopies } from '../wrap-rendering';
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
  | { kind: 'river'; water: WaterMovementAccent<'river'>; rivers: GameMap['rivers'] }
  | { kind: 'shore'; water: WaterMovementAccent<'shore'> }
);
type SelectedAccent = OverlayAccent | (AccentAnchor & { kind: 'fish'; water: WaterMovementAccent<'fish'> });
export type MovementTerrainAccent = SelectedAccent
  | { kind: 'pending'; animation: TimedMovement; revealedTiles?: readonly HexCoord[] };

interface AccentScene {
  map: GameMap;
  visibility: VisibilityMap | undefined;
  cityTileKeys: ReadonlySet<string>;
  villagePositions: ReadonlySet<string>;
  beastLairGlyphs: ReadonlyMap<string, string> | undefined;
  viewerTechs: ReadonlySet<string>;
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

function isVisibleMeadow(map: GameMap, visibility: VisibilityMap, coord: HexCoord): boolean {
  if (getVisibility(visibility, coord) !== 'visible') return false;
  const tile = map.tiles[hexKey(coord)];
  return tile?.terrain === 'grassland' && tile.improvement === 'none'
    && !tile.hasRoad && !tile.hasRiver && !tile.wonder && !tile.freightPassage;
}

function isClearWoodlandEdge(scene: AccentScene, visibility: VisibilityMap, coord: HexCoord): boolean {
  if (getVisibility(visibility, coord) !== 'visible') return false;
  const key = hexKey(coord);
  const tile = scene.map.tiles[key];
  if ((tile?.terrain !== 'grassland' && tile?.terrain !== 'plains') || tile.improvement !== 'none'
    || tile.improvementTurnsLeft || tile.hasRoad || tile.roadTurnsLeft || tile.hasRiver
    || tile.wonder || tile.freightPassage) return false;
  return !scene.cityTileKeys.has(key) && !scene.villagePositions.has(key) && !scene.beastLairGlyphs?.has(key)
    && !(tile.resource && hasVisibleTerrainResource(tile.resource, scene.viewerTechs))
    && !scene.units.some(unit => hexKey(unit.coord) === key)
    && !scene.pirateBases.some(base => hexKey(base.coord) === key);
}

function isLiveWoodland(map: GameMap, visibility: VisibilityMap, coord: HexCoord): boolean {
  return getVisibility(visibility, coord) === 'visible' && map.tiles[hexKey(coord)]?.terrain === 'forest';
}

/** Choose at most one eligible, on-screen accent from the active viewer's actual move. */
function selectMovementAccent(
  scene: AccentScene, visibility: VisibilityMap, camera: Camera,
  { animation, revealedTiles }: Extract<MovementTerrainAccent, { kind: 'pending' }>,
): SelectedAccent | undefined {
  const { map } = scene;
  const type = animation.unit.type;
  const domain = UNIT_DEFINITIONS[type].domain ?? 'land';
  if (domain !== 'land' && domain !== 'naval') return;

  const { width, height } = camera;
  const onScreen = (coord: HexCoord) => getHexViewportCopies(map, camera, coord)
    .find(({ x, y }) => x >= 0 && x < width && y >= 0 && y < height);
  const steps = animation.path.length - 1;
  if (domain === 'land' && steps >= 3 && revealedTiles?.length
    && getVisibility(visibility, animation.to) === 'visible') {
    for (const { neighbor: anchor } of mapNeighborEdges(map, animation.to)) {
      const key = hexKey(anchor);
      if (!revealedTiles.some(coord => hexKey(coord) === key)
        || animation.path.some(coord => hexKey(coord) === key)
        || !isClearWoodlandEdge(scene, visibility, anchor)) continue;
      const woodland = mapNeighborEdges(map, anchor)
        .find(({ neighbor }) => isLiveWoodland(map, visibility, neighbor));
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
      ? selectShoreCrest(map, visibility, from, to)
      : selectRiverRipple(map, visibility, from, to);
    if (water) {
      const copy = onScreen(from);
      if (!copy) continue;
      const anchor = { animation, anchor: from, step: i - 1, ...copy };
      if (water.kind === 'river') return { ...anchor, kind: 'river', water, rivers: map.rivers };
      if (steps >= 3 && (steps - i + 1) * stepDuration >= FISH_SCHOOL_DURATION_MS
        && hasFishSchoolClearance(map, visibility, from)) {
        return { ...anchor, kind: 'fish', water: { ...water, kind: 'fish' } };
      }
      return { ...anchor, kind: 'shore', water };
    }

    if (type !== 'scout' || !isVisibleMeadow(map, visibility, to)) continue;
    const copy = onScreen(to);
    if (copy) return { kind: 'meadow', animation, anchor: to, step: i - 1, ...copy };
  }
}

/** Resolve pending moves against the same viewer scene used for paint-time revalidation. */
export function prepareMovementAccentFrame(
  accent: MovementTerrainAccent, scene: AccentScene, camera: Camera, now: number,
): AccentFrame | undefined {
  const { map, visibility } = scene;
  if (!visibility) return;
  const active = accent.kind === 'pending' ? selectMovementAccent(scene, visibility, camera, accent) : accent;
  if (!active) return;
  const { animation, anchor, step, x, y } = active;
  const steps = animation.path.length - 1;
  const stepDuration = animation.duration / steps;
  const elapsed = now - animation.startTime - step * stepDuration;
  switch (active.kind) {
    case 'fish': {
      const next = requireIndex(animation.path, step + 1);
      if (elapsed >= FISH_SCHOOL_DURATION_MS || getVisibility(visibility, next) !== 'visible'
        || !isLiveWaterAccent(map, visibility, anchor, active.water)
        || !hasFishSchoolClearance(map, visibility, anchor)) return;
      const tilePaint = elapsed > 0 ? { x, y, water: active.water, progress: elapsed / FISH_SCHOOL_DURATION_MS } : undefined;
      return { active, tilePaint };
    }
    case 'deer': {
      if (!isClearWoodlandEdge(scene, visibility, anchor) || !isLiveWoodland(map, visibility, active.woodland)) return;
      // The command commits sight before the slide. Let the last movement frames clear the pose.
      const progress = elapsed / animation.duration;
      if (progress >= 0.85) return;
      return { active, overlayPaint: progress > 0.18 ? { accent: active, progress: (progress - 0.18) / 0.67 } : undefined };
    }
    case 'river':
    case 'shore':
      if ((active.kind === 'river' && active.rivers !== map.rivers)
        || !isLiveWaterAccent(map, visibility, anchor, active.water)) return;
      break;
    case 'meadow':
      if (!isVisibleMeadow(map, visibility, anchor)) return;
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
