import type { ProductionMaterialRef, ReserveLedger, TradeGoodId } from '@/core/types/commerce';
import { consumeStock, getReserveBalance, type ReserveRefusalReason, type ReserveResult, reserveStock } from '@/domain/resources';
import type { Result } from '@/kernel/result';
import { aggregateMaterialRows, evaluateMaterialFunding, type MaterialFundingRow, type MaterialRecipe } from './material-recipes.queries';

export interface MaterialReservation {
  goodId: TradeGoodId;
  reservationId: string;
}

export type ReserveMaterialRecipeResult =
  | { ok: true; ledger: ReserveLedger; reservations: readonly MaterialReservation[] }
  | { ok: false; ledger: ReserveLedger; missing: readonly MaterialFundingRow[] };

/** One occurrence of one item owns one reservation per good. */
function defaultMaterialReservationId(
  consumer: ProductionMaterialRef,
  goodId: TradeGoodId,
): string {
  return `${consumer.cityId}:${consumer.occurrence}:${consumer.itemId}:${goodId}`;
}

/**
 * Reserve every row or none. The returned ledger is the input ledger on any failure, so no caller
 * can observe a half-funded recipe.
 */
export function reserveMaterialRecipe(
  ledger: ReserveLedger,
  recipe: MaterialRecipe,
  consumer: ProductionMaterialRef,
  reservationIdFor: (consumer: ProductionMaterialRef, goodId: TradeGoodId) => string = defaultMaterialReservationId,
): ReserveMaterialRecipeResult {
  const funding = evaluateMaterialFunding(ledger, recipe);
  if (!funding.funded) {
    return { ok: false, ledger, missing: funding.rows.filter(row => row.missing > 0) };
  }

  let next = ledger;
  const reservations: MaterialReservation[] = [];
  for (const row of funding.rows) {
    const reservationId = reservationIdFor(consumer, row.goodId);
    const result = reserveStock(next, {
      id: reservationId,
      goodId: row.goodId,
      ownerCivId: consumer.ownerCivId,
      amount: row.required,
      reason: 'active-production',
      consumer,
    });
    if (!result.ok) {
      return { ok: false, ledger, missing: [{ ...row, missing: row.required }] };
    }
    next = result.ledger;
    reservations.push({ goodId: row.goodId, reservationId });
  }
  return { ok: true, ledger: next, reservations };
}

export interface MaterialConsumption {
  goodId: TradeGoodId;
  imported: number;
  native: number;
}

export type ConsumeMaterialRecipeResult = Result<{ ledger: ReserveLedger; consumed: readonly MaterialConsumption[] }, ReserveRefusalReason, { ledger: ReserveLedger; goodId: TradeGoodId }>;

/**
 * Spend every row or none. `reservationIds` must name the reservation that holds each row for an
 * active item; a row without one is an unreserved free spend (free imported first, then native).
 */
export function consumeMaterialRecipe(
  ledger: ReserveLedger,
  recipe: MaterialRecipe,
  options: { reservationIds?: Readonly<Record<TradeGoodId, string>> } = {},
): ConsumeMaterialRecipeResult {
  let next = ledger;
  const consumed: MaterialConsumption[] = [];
  for (const row of aggregateMaterialRows(recipe.rows)) {
    const reservationId = options.reservationIds?.[row.goodId];
    const result = consumeStock(next, row.goodId, row.quantity, reservationId ? { reservationId } : {});
    if (!result.ok) {
      return { ok: false, ledger, reason: result.reason, goodId: row.goodId };
    }
    next = result.ledger;
    const spent = result.consumed ?? { imported: 0, native: 0 };
    consumed.push({ goodId: row.goodId, imported: spent.imported, native: spent.native });
  }
  return { ok: true, ledger: next, consumed };
}

/**
 * Release one reservation **and extinguish its still-tagged migration grant**.
 *
 * `releaseStock` deliberately never changes balances, which is right for ordinary commitments. A
 * migration grant is different: it is stock that exists only for the occurrence it assisted, so
 * releasing it must remove the remaining tagged imported units instead of turning them into general
 * free stock. The ordinary portion of the reservation is only un-reserved, never destroyed.
 */
export function releaseMaterialReservation(ledger: ReserveLedger, reservationId: string): ReserveResult {
  const reservation = ledger.reservations.find(candidate => candidate.id === reservationId);
  if (!reservation) return { ok: false, ledger, reason: 'unknown-reservation' };
  const granted = reservation.migrationGrantImported ?? 0;
  const balance = getReserveBalance(ledger, reservation.goodId);
  return {
    ok: true,
    ledger: {
      ...ledger,
      balances: granted > 0
        ? { ...ledger.balances, [reservation.goodId]: { ...balance, imported: balance.imported - granted } }
        : ledger.balances,
      reservations: ledger.reservations.filter(candidate => candidate.id !== reservationId),
    },
  };
}
