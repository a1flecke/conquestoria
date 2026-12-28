import type { GameState } from '@/core/types';
import type { ReserveLedger, TradeGoodId } from '@/core/types/commerce';
import { createEmptyReserveLedger } from './reserve-ledger.queries';
import { listResourceSources } from './resource-sources.queries';
import { findTradeGood, isStoredQuantityGood, resourceGoodId } from './trade-goods.catalog';

/**
 * Native source counts per *quantitative* good, from the shared source predicate. `allowCityCenter`
 * is correct here: the city-center exception is a legitimate native source for access and for the
 * reserve seed. Purchased access is never a source, and the helper already deduplicates by coordinate.
 */
export function countNativeSourcesByGood(
  state: GameState,
  civId: string,
): Record<TradeGoodId, number> {
  const counts: Record<TradeGoodId, number> = {};
  for (const source of listResourceSources(state, civId, { allowCityCenter: true })) {
    const goodId = resourceGoodId(source.resource);
    const good = findTradeGood(goodId);
    if (!good || !isStoredQuantityGood(good)) continue;
    counts[goodId] = (counts[goodId] ?? 0) + 1;
  }
  return counts;
}

/**
 * Read boundary for every production/UI/AI consumer. An absent ledger is empty — current-schema
 * initialization or the one-time migration is the only writer that may seed it. A read never grants.
 */
export function getCivMaterialLedger(state: GameState, civId: string): ReserveLedger {
  return state.materialReservesByCiv?.[civId] ?? createEmptyReserveLedger();
}
