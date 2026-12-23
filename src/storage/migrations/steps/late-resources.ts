import type { GameState } from '@/core/types';
import { draftOf } from '@/core/types/immutability';
import { createRng } from '@/systems/deterministic-rng';
import { placeLateResources } from '@/systems/late-resource-placement';
import { createMarketplaceState } from '@/systems/marketplace-system';
import { BUILDINGS, TRAINABLE_UNITS } from '@/systems/city-system';
import { stableLegacyGameId } from './tech-identity';
import { asLegacyMarketplace, withLegacyPurchasedResources } from '../legacy-save-shapes';

/**
 * Schema 2 — place the late-era resource deposits that did not exist when the
 * save was written, seeded from the save's own `gameId` so the placement is
 * reproducible for that campaign.
 */

export function migrateLateResources(state: GameState): GameState {
  const gameId = state.gameId ?? stableLegacyGameId(state);
  const saved: Partial<GameState> = state;
  const tiles = draftOf(saved.map?.tiles ?? {});
  placeLateResources(
    tiles,
    createRng(`${gameId}-late-resources`),
    Object.values(state.cities ?? {}).map(city => city.position),
  );

  // #1516 MR19: the world-price mirror is retired, so this frozen migration no longer seeds price
  // history. It still guarantees the legacy access list exists for the later ordered migration.
  const legacyMarketplace = asLegacyMarketplace(state.marketplace);
  const marketplace = legacyMarketplace
    ? withLegacyPurchasedResources(legacyMarketplace, legacyMarketplace.purchasedResources ?? [])
    : createMarketplaceState();

  const cities = Object.fromEntries(Object.entries(state.cities ?? {}).map(([cityId, city]) => {
    const grandfathered = city.productionQueue.filter(item => {
      const building = BUILDINGS[item];
      const unit = TRAINABLE_UNITS.find(candidate => candidate.type === item);
      return (building?.resourceRequired?.length ?? unit?.resourceRequired?.length ?? 0) > 0;
    });
    return [cityId, grandfathered.length > 0
      ? { ...city, legacyResourceGrace: [...new Set([...(city.legacyResourceGrace ?? []), ...grandfathered])] }
      : city];
  }));

  return { ...state, gameId, map: { ...state.map, tiles }, marketplace, cities };
}
