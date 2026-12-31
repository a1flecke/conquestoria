import type { RenderAssetDemand } from '@/application/view-models/map-render-view.types';
import { initSprites } from './sprites/sprite-loader';
import { preloadOutpostMarker } from './improvements/resource-outpost-marker';
import { preloadFortMarker } from './improvements/fort-marker';
import { preloadCrisisBadgeMarkers } from './improvements/crisis-badge-markers';
import { preloadReligionBadgeMarker } from './improvements/religion-badge-marker';
import { preloadLoyaltyPressureBadgeMarker } from './improvements/loyalty-pressure-badge-marker';
import { preloadRailSegment } from './improvements/rail-segment-loader';
import { preloadTerrainTiles } from './terrain/terrain-tile-loader';
import { preloadNaturalWonderTiles } from './terrain/wonder-tile-loader';
import { preloadLegendaryWonderArt } from './wonders/legendary-wonder-art-loader';

/**
 * Starts loading only the viewer-authorized map art projected in `demand` (#2056 B4, #2472 M3.5).
 * Never receives raw `GameState` and never preloads sprites for hidden enemy units, unmet civs,
 * or foreign production queues.
 */
export function warmCampaignAssets(demand: RenderAssetDemand): Promise<void> {
  const spritesReady = initSprites({ ...demand.civColors }, demand.items);
  void spritesReady.catch(() => {});
  for (const preload of [
    preloadOutpostMarker, preloadFortMarker, preloadCrisisBadgeMarkers, preloadReligionBadgeMarker,
    preloadLoyaltyPressureBadgeMarker, preloadRailSegment, preloadTerrainTiles, preloadNaturalWonderTiles,
    preloadLegendaryWonderArt,
  ]) {
    preload().catch(() => {});
  }
  return spritesReady;
}
