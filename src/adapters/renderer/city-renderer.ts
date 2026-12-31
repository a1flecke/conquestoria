import type { HexCoord } from '@/kernel/hex';
import { hexToPixel } from '@/kernel/hex-utils';
import { Camera } from '@/application/view-models/camera';
import type { MapRenderView } from '@/application/view-models/map-render-view.types';
import { getHexViewportCopies, getHorizontalWrapRenderCoords } from './wrap-rendering';
import { LOD_SPRITE_ZOOM_THRESHOLD } from './sprites/sprite-system';
import { drawCityRenderItem, type CityRenderItem } from '@/adapters/renderer/city-render-passes';
import {
  getCityBadgeLayout,
  type CityBadgeSlot,
  type CityBadgeSlotLayout,
} from '@/adapters/renderer/city-badge-presentation';

export { getProductionBadgeIcon } from '@/adapters/renderer/city-render-passes';

export interface CityRenderOptions {
  reducedMotion?: boolean;
  nowMs?: number;
}

/**
 * Returns the on-screen centers of every visible render copy of one canonical
 * hex from a projected `MapRenderView` (zero raw GameState).
 */
export function getVisibleHexViewportCopies(
  view: Pick<MapRenderView, 'viewerExists' | 'map'>,
  camera: Camera,
  coord: HexCoord,
): Array<{ x: number; y: number }> {
  if (!view.viewerExists) return [];
  return getHexViewportCopies(view.map, camera, coord);
}

/**
 * Returns the badge geometry for visible, live city render copies from `MapRenderView`.
 */
export function getVisibleCityBadgeSlots(
  view: Pick<MapRenderView, 'viewerId' | 'viewerExists' | 'turn' | 'map' | 'cities'>,
  camera: Camera,
  cityId: string,
  slot: CityBadgeSlot,
): CityBadgeSlotLayout[] {
  return createCityRenderItems(view, camera, {})
    .filter(item => item.projection.isLive && item.liveDetails?.id === cityId)
    .map(item => getCityBadgeLayout(item.screen, item.size)[slot]);
}

export function drawCities(
  ctx: CanvasRenderingContext2D,
  view: Pick<MapRenderView, 'viewerId' | 'viewerExists' | 'turn' | 'map' | 'cities'>,
  camera: Camera,
  options: CityRenderOptions | boolean = {},
): void {
  const items = createCityRenderItems(view, camera, options);
  for (const item of items) {
    drawCityRenderItem(ctx, item);
  }
}

function createCityRenderItems(
  view: Pick<MapRenderView, 'viewerId' | 'viewerExists' | 'turn' | 'map' | 'cities'>,
  camera: Camera,
  options: CityRenderOptions | boolean,
): CityRenderItem[] {
  if (!view.viewerExists) return [];
  const reducedMotion = typeof options === 'boolean' ? options : options.reducedMotion ?? false;
  const nowMs = typeof options === 'boolean' ? view.turn * 1000 : options.nowMs ?? view.turn * 1000;
  const items: CityRenderItem[] = [];

  for (const cityView of view.cities) {
    const renderCoords = view.map.wrapsHorizontally
      ? getHorizontalWrapRenderCoords(cityView.projection.position, view.map.width, camera)
      : [cityView.projection.position];

    for (const renderCoord of renderCoords) {
      if (!camera.isHexVisible(renderCoord)) continue;

      const pixel = hexToPixel(renderCoord, camera.hexSize);
      const screen = camera.worldToScreen(pixel.x, pixel.y);
      const size = camera.hexSize * camera.zoom;

      items.push({
        projection: cityView.projection,
        liveDetails: cityView.liveDetails,
        presentation: cityView.presentation,
        screen,
        size,
        ownerColor: cityView.ownerColor,
        playerCivId: view.viewerId,
        isMinorCiv: cityView.isMinorCiv,
        minorCivIcon: cityView.minorCivIcon,
        breakaway: cityView.breakaway,
        intel: cityView.intel,
        landmarkEntries: cityView.landmarkEntries,
        contestTrophies: cityView.contestTrophies,
        lowZoom: camera.zoom < LOD_SPRITE_ZOOM_THRESHOLD,
        reducedMotion,
        nowMs,
        worldPressureCrisis: cityView.worldPressureCrisis,
        loyaltyPressure: cityView.loyaltyPressure,
        religionBadge: cityView.religionBadge,
      });
    }
  }

  return items;
}
