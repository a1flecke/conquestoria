// #1505 MR08: the reserve kernel — integer native/imported stock, commitments, incoming claims and
// the arithmetic every later consumer must share.
//
// #1506 MR09: reservations now lock their provenance. Before this, a reservation recorded only an
// amount and consumption chose provenance at spend time, so a different consumer could take the
// imported portion another item had already claimed. Each reservation therefore records the exact
// native/imported split it holds, and free/exportable quantities subtract commitments *by provenance*.
//
// Definitions the whole project reads from here:
//   stored     = native + imported
//   committedNative/Imported = sum of each reservation's locked split
//   free       = (native - committedNative) + (imported - committedImported)
//   exportable = max(0, freeNative - protectedReserve)   (imported stock never raises it)
//
// Invariants: every quantity is a nonnegative safe integer; a reservation can never exceed free
// stock; a release never happens twice; domestic consumption debits imported stock first, then
// native, and records that provenance; export may debit only native stock. Corrupt ledgers are
// rejected by `validateReserveLedger`, never silently clamped by `Math.max`.
import type { ReserveBalance, ReserveLedger, TradeGoodId } from '@/core/types/commerce';
import { DEFAULT_NATIVE_PER_SOURCE_PER_ROUND, DEFAULT_STORAGE_PER_GOOD } from './trade-goods.catalog';

export function createEmptyReserveLedger(): ReserveLedger {
  return { balances: {}, reservations: [], incoming: [] };
}

export function getReserveBalance(ledger: ReserveLedger, goodId: TradeGoodId): ReserveBalance {
  return ledger.balances[goodId] ?? { native: 0, imported: 0 };
}

export function getStoredQuantity(ledger: ReserveLedger, goodId: TradeGoodId): number {
  const balance = getReserveBalance(ledger, goodId);
  return balance.native + balance.imported;
}

export function getCommittedNativeQuantity(ledger: ReserveLedger, goodId: TradeGoodId): number {
  return ledger.reservations
    .filter(reservation => reservation.goodId === goodId)
    .reduce((total, reservation) => total + reservation.allocation.native, 0);
}

export function getCommittedImportedQuantity(ledger: ReserveLedger, goodId: TradeGoodId): number {
  return ledger.reservations
    .filter(reservation => reservation.goodId === goodId)
    .reduce((total, reservation) => total + reservation.allocation.imported, 0);
}

export function getCommittedQuantity(ledger: ReserveLedger, goodId: TradeGoodId): number {
  return getCommittedNativeQuantity(ledger, goodId) + getCommittedImportedQuantity(ledger, goodId);
}

export function getIncomingQuantity(ledger: ReserveLedger, goodId: TradeGoodId): number {
  return ledger.incoming
    .filter(claim => claim.goodId === goodId)
    .reduce((total, claim) => total + claim.amount, 0);
}

/** Native stock not held by a commitment. Corrupt ledgers may read negative; validation rejects them. */
export function getFreeNativeQuantity(ledger: ReserveLedger, goodId: TradeGoodId): number {
  return getReserveBalance(ledger, goodId).native - getCommittedNativeQuantity(ledger, goodId);
}

/** Imported stock not held by a commitment. */
export function getFreeImportedQuantity(ledger: ReserveLedger, goodId: TradeGoodId): number {
  return getReserveBalance(ledger, goodId).imported - getCommittedImportedQuantity(ledger, goodId);
}

/** Stored minus active commitments: what any consumer may actually spend. */
export function getFreeQuantity(ledger: ReserveLedger, goodId: TradeGoodId): number {
  return getFreeNativeQuantity(ledger, goodId) + getFreeImportedQuantity(ledger, goodId);
}

/**
 * Free *native* stock after the protected reserve — the only quantity that may be exported.
 *
 * The reserve is subtracted from native free stock, never from the combined free stock: otherwise
 * imported units would silently satisfy part of the seller's protected reserve and increase exports
 * (#1508 golden fixture: native 30, committed 10, reserve 12 => 8 even with imported stock).
 */
export function getExportableQuantity(
  ledger: ReserveLedger,
  goodId: TradeGoodId,
  protectedReserve = 0,
): number {
  if (!Number.isFinite(protectedReserve)) return 0;
  const freeNative = getFreeNativeQuantity(ledger, goodId);
  return Math.max(0, freeNative - Math.max(0, protectedReserve));
}

/** Room for new stock, counting incoming claims that will need the same space on arrival. */
export function getStorageHeadroom(
  ledger: ReserveLedger,
  goodId: TradeGoodId,
  capacity = DEFAULT_STORAGE_PER_GOOD,
): number {
  if (!Number.isFinite(capacity)) return 0;
  return Math.max(0, capacity - getStoredQuantity(ledger, goodId) - getIncomingQuantity(ledger, goodId));
}

export function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Structural validation for a persisted ledger. Empty means valid. */
export function validateReserveLedger(ledger: ReserveLedger): string[] {
  const errors: string[] = [];
  const reservationIds = new Set<string>();
  const claimIds = new Set<string>();

  for (const [goodId, balance] of Object.entries(ledger.balances)) {
    if (!isCount(balance.native)) errors.push(`${goodId}: native stock must be a nonnegative integer`);
    if (!isCount(balance.imported)) errors.push(`${goodId}: imported stock must be a nonnegative integer`);
  }
  if (ledger.lastAccruedTurn !== undefined && !Number.isSafeInteger(ledger.lastAccruedTurn)) {
    errors.push('lastAccruedTurn must be a safe integer when present');
  }
  for (const reservation of ledger.reservations) {
    if (reservationIds.has(reservation.id)) errors.push(`duplicate reservation id ${reservation.id}`);
    reservationIds.add(reservation.id);
    if (!isCount(reservation.amount)) errors.push(`${reservation.id}: amount must be a nonnegative integer`);
    const allocation = reservation.allocation;
    if (!isCount(allocation.native) || !isCount(allocation.imported)) {
      errors.push(`${reservation.id}: allocation must be nonnegative integers`);
    } else if (allocation.native + allocation.imported !== reservation.amount) {
      errors.push(`${reservation.id}: allocation must sum to the committed amount`);
    }
    if (reservation.reason !== 'protected-reserve' && !reservation.consumer) {
      errors.push(`${reservation.id}: ${reservation.reason} requires a production consumer`);
    }
    if (reservation.migrationGrantImported !== undefined) {
      if (
        reservation.reason !== 'migration-grant'
        || !isCount(reservation.migrationGrantImported)
        || reservation.migrationGrantImported > allocation.imported
      ) {
        errors.push(`${reservation.id}: invalid restricted migration grant`);
      }
    }
  }
  for (const claim of ledger.incoming) {
    if (claimIds.has(claim.id)) errors.push(`duplicate incoming claim id ${claim.id}`);
    claimIds.add(claim.id);
    if (!isCount(claim.amount)) errors.push(`${claim.id}: amount must be a nonnegative integer`);
  }
  for (const goodId of new Set(ledger.reservations.map(reservation => reservation.goodId))) {
    const balance = getReserveBalance(ledger, goodId);
    if (getCommittedNativeQuantity(ledger, goodId) > balance.native) {
      errors.push(`${goodId}: reserved more native stock than is stored`);
    }
    if (getCommittedImportedQuantity(ledger, goodId) > balance.imported) {
      errors.push(`${goodId}: reserved more imported stock than is stored`);
    }
    const granted = ledger.reservations
      .filter(reservation => reservation.goodId === goodId)
      .reduce((total, reservation) => total + (reservation.migrationGrantImported ?? 0), 0);
    if (granted > balance.imported) {
      errors.push(`${goodId}: migration grant exceeds imported stock`);
    }
  }
  return errors;
}

export type StartingNativeStock = Record<TradeGoodId, number>;

/**
 * The MR09 starter reserve: a bounded native seed for every good whose sources the civ actually owns.
 * A reserve never starts with imported stock, and the seed is a function of *source count*, not of a
 * stored number, so it can be computed once at migration and never re-granted on reload. The live
 * caller applies the storage cap; this pure helper does not clamp.
 */
export function computeStartingNativeStock(
  sourceCounts: Readonly<Record<TradeGoodId, number>>,
  perSource = DEFAULT_NATIVE_PER_SOURCE_PER_ROUND,
): StartingNativeStock {
  const stock: StartingNativeStock = {};
  for (const [goodId, count] of Object.entries(sourceCounts)) {
    const sources = Math.max(0, Math.floor(count));
    const amount = sources * perSource;
    if (amount > 0) stock[goodId] = amount;
  }
  return stock;
}
