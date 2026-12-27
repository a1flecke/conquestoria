import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';

// #2056 B4: the warm-up the game-session controller is handed. It must start every loader the controller used to call
// itself, ask for the sprites the campaign's state needs, and never let a loader failure escape.
const loaders = vi.hoisted(() => ({
  initSprites: vi.fn(() => Promise.resolve()),
  collectSpriteDemand: vi.fn(() => [{ id: 'demand' }]),
  preloads: {} as Record<string, Mock<() => Promise<void>>>,
}));
const preload = (name: string) => {
  loaders.preloads[name] = vi.fn(() => Promise.resolve());
  return () => fixtureValue(loaders.preloads[name])();
};

vi.mock('@/adapters/renderer/sprites/sprite-loader', () => ({
  initSprites: (...args: unknown[]) => loaders.initSprites(...(args as [])),
  collectSpriteDemand: (...args: unknown[]) => loaders.collectSpriteDemand(...(args as [])),
}));
vi.mock('@/adapters/renderer/improvements/resource-outpost-marker', () => ({ preloadOutpostMarker: preload('outpost') }));
vi.mock('@/adapters/renderer/improvements/fort-marker', () => ({ preloadFortMarker: preload('fort') }));
vi.mock('@/adapters/renderer/improvements/crisis-badge-markers', () => ({ preloadCrisisBadgeMarkers: preload('crisis') }));
vi.mock('@/adapters/renderer/improvements/religion-badge-marker', () => ({ preloadReligionBadgeMarker: preload('religion') }));
vi.mock('@/adapters/renderer/improvements/loyalty-pressure-badge-marker', () => ({ preloadLoyaltyPressureBadgeMarker: preload('loyalty') }));
vi.mock('@/adapters/renderer/improvements/rail-segment-loader', () => ({ preloadRailSegment: preload('rail') }));
vi.mock('@/adapters/renderer/terrain/terrain-tile-loader', () => ({ preloadTerrainTiles: preload('terrain') }));
vi.mock('@/adapters/renderer/terrain/wonder-tile-loader', () => ({ preloadNaturalWonderTiles: preload('natural-wonder') }));
vi.mock('@/adapters/renderer/wonders/legendary-wonder-art-loader', () => ({ preloadLegendaryWonderArt: preload('legendary-wonder') }));

const { warmCampaignAssets } = await import('@/adapters/renderer/campaign-asset-warmup');

describe('warmCampaignAssets', () => {
  beforeEach(() => {
    loaders.initSprites.mockClear();
    loaders.collectSpriteDemand.mockClear();
    for (const fn of Object.values(loaders.preloads)) fn.mockReset().mockResolvedValue(undefined);
  });

  it("asks for the campaign's sprites in each civilization's colour and starts every map loader once", async () => {
    const state = createNewGame(undefined, 'campaign-asset-warmup', 'small');
    const ready = warmCampaignAssets(state);

    const civColors = Object.fromEntries(Object.entries(state.civilizations).map(([id, civ]) => [id, civ.color]));
    expect(loaders.collectSpriteDemand).toHaveBeenCalledWith(state);
    expect(loaders.initSprites).toHaveBeenCalledWith(civColors, [{ id: 'demand' }]);
    expect(Object.keys(loaders.preloads).sort()).toEqual(
      ['crisis', 'fort', 'legendary-wonder', 'loyalty', 'natural-wonder', 'outpost', 'rail', 'religion', 'terrain'],
    );
    for (const fn of Object.values(loaders.preloads)) expect(fn).toHaveBeenCalledTimes(1);
    await expect(ready).resolves.toBeUndefined();
  });

  it('never lets a loader failure escape, and the returned promise carries only the sprite outcome', async () => {
    fixtureValue(loaders.preloads.terrain).mockRejectedValue(new Error('offline'));
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const state = createNewGame(undefined, 'campaign-asset-warmup-failure', 'small');
      await expect(warmCampaignAssets(state)).resolves.toBeUndefined();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
