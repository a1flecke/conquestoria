import { collectSpriteDemand, initSprites } from './sprites/sprite-loader';
import { preloadOutpostMarker } from './improvements/resource-outpost-marker';
import { preloadFortMarker } from './improvements/fort-marker';
import { preloadCrisisBadgeMarkers } from './improvements/crisis-badge-markers';
import { preloadReligionBadgeMarker } from './improvements/religion-badge-marker';
import { preloadLoyaltyPressureBadgeMarker } from './improvements/loyalty-pressure-badge-marker';
import { preloadRailSegment } from './improvements/rail-segment-loader';
import { preloadTerrainTiles } from './terrain/terrain-tile-loader';
import { preloadNaturalWonderTiles } from './terrain/wonder-tile-loader';
import { preloadLegendaryWonderArt } from './wonders/legendary-wonder-art-loader';

/** What the warm-up reads of a campaign: each civilization's colour, plus the sprite demand's units, cities and queues. */
export type CampaignAssetState = Parameters<typeof collectSpriteDemand>[0] & {
  readonly civilizations: Readonly<Record<string, { readonly color: string }>>;
};

/**
 * Starts loading the art a campaign's map draws: the sprites its civilizations, units and queues need, the improvement
 * and badge markers, terrain and wonder tiles (#2056 B4: `main.ts` hands this to the game-session controller). Never
 * blocks and never throws: the map draws its emoji and flat colours until each image is ready. The returned promise
 * settles when the sprites are ready (`startGame` returns it); a sprite failure rejects it.
 */
export function warmCampaignAssets(state: CampaignAssetState): Promise<void> {
  const civColors: Record<string, string> = {};
  for (const [civId, civ] of Object.entries(state.civilizations)) {
    civColors[civId] = civ.color;
  }
  const spritesReady = initSprites(civColors, collectSpriteDemand(state));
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
