import { getMarketOffersForBuyer, refreshMarketOffers } from '@/systems/resource-market-offers';

/**
 * The offers a trader loading now would see. Before anyone loads this round this is the same snapshot the loader would
 * build; previewing it never publishes the snapshot or resets market counters.
 */
export function previewMarketOffers(state: Parameters<typeof refreshMarketOffers>[0], buyerCivId: string): ReturnType<typeof getMarketOffersForBuyer> {
  return getMarketOffersForBuyer(refreshMarketOffers(state), buyerCivId);
}
