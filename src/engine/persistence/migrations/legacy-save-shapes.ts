import type { ResourceType } from '@/core/types/resources';

/**
 * @deprecated #1516 MR19 / #1977 — legacy save shape only. The instant access market is retired;
 * the ordered `retired-market-access` migration consumes these entries once, then the field is
 * never written in live runtime state.
 */
export interface PersistedLegacyPurchasedResourceEntry {
  readonly civId: string;
  readonly resource: ResourceType;
  readonly expiresOnTurn: number;
}

/**
 * @deprecated #1516 MR19 / #1977 — legacy save shape only. Global world prices, price history,
 * fashion cycles and instant purchased-resource entries are retired and confined strictly to
 * `src/engine/persistence/migrations/**`.
 */
export interface PersistedLegacyMarketplaceFields {
  readonly prices?: Readonly<Record<string, number>>;
  readonly priceHistory?: Readonly<Record<string, readonly number[]>>;
  readonly fashionable?: ResourceType | null;
  readonly fashionTurnsLeft?: number;
  readonly purchasedResources?: readonly PersistedLegacyPurchasedResourceEntry[];
}

export type PersistedLegacyMarketplaceState<T extends object = object> =
  T & PersistedLegacyMarketplaceFields;

export function asLegacyMarketplace<T extends object>(
  marketplace: T | undefined,
): PersistedLegacyMarketplaceState<T> | undefined {
  return marketplace as PersistedLegacyMarketplaceState<T> | undefined;
}

export function withLegacyPurchasedResources<T extends object>(
  marketplace: T,
  purchasedResources: readonly PersistedLegacyPurchasedResourceEntry[],
): T {
  const next: PersistedLegacyMarketplaceState<T> = { ...marketplace, purchasedResources };
  return next;
}
