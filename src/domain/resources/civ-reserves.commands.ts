// #1506 MR09: the one starting-state owner for the material reserve economy.
//
// Three separate jobs share this module so they cannot drift:
//
//  - a fresh game's bounded native seed (current-schema initialization, no grants);
//  - the neutral per-city occurrence bookkeeping every city starts with;
//  - a read boundary that treats an absent ledger as *empty*, never as an excuse to seed or grant.
//
// The historical transition is deliberately NOT here: `engine/persistence/migrations/steps/material-reserves.ts`
// owns the one-time 35→36 seed + active-work grants. Game creation must not import the migration graph,
// and migration must not re-run creation's seed on an already-current save.
import type { GameState } from '@/core/types';
import { type CityProductionMaterials, createNeutralCityProductionMaterials, type ReserveLedger } from '@/core/types/commerce';
import type { WorkingState } from '@/core/working-state';
import { replaceCity } from '@/domain/civs';
import { countNativeSourcesByGood, getCivMaterialLedger } from './civ-reserves.queries';
import { accrueNativeStock } from './reserve-ledger.commands';
import { createEmptyReserveLedger, getStorageHeadroom } from './reserve-ledger.queries';
import { DEFAULT_NATIVE_PER_SOURCE_PER_ROUND, DEFAULT_STORAGE_PER_GOOD, findTradeGood } from './trade-goods.catalog';

/** A ledger that has never accrued. The new phase advances this exactly once per completed round. */
const NO_MATERIAL_ACCRUAL_TURN = -1;

/** Neutral occurrence identity + no commitment. Re-exported so city creation and migration share it. */
export function createNeutralCityMaterials(): CityProductionMaterials {
  return createNeutralCityProductionMaterials();
}

/**
 * The bounded starter reserve: `min(capacity, sources × perSource)` native units per owned,
 * revealed quantitative good. No imported stock and no migration grant ever seeds a fresh game.
 */
export function buildStartingMaterialLedger(state: GameState, civId: string): ReserveLedger {
  let ledger = createEmptyReserveLedger();
  for (const [goodId, sources] of Object.entries(countNativeSourcesByGood(state, civId))) {
    const profile = findTradeGood(goodId)?.quantity;
    const capacity = profile?.storageCapacity ?? DEFAULT_STORAGE_PER_GOOD;
    const perSource = profile?.nativePerSourcePerRound ?? DEFAULT_NATIVE_PER_SOURCE_PER_ROUND;
    const amount = Math.min(capacity, sources * perSource);
    if (amount <= 0) continue;
    const accrued = accrueNativeStock(ledger, goodId, amount);
    if (accrued.ok) ledger = accrued.ledger;
  }
  return { ...ledger, lastAccruedTurn: NO_MATERIAL_ACCRUAL_TURN };
}

/**
 * Current-schema initialization for a game that has just been created. Mutates the fresh state in
 * place (both creation functions call it once, at the end), seeds only living civs, and never creates
 * a grant or an incoming claim.
 */
export function initializeMaterialState(state: WorkingState): void {
  const ledgers: Record<string, ReserveLedger> = {};
  for (const [civId, civ] of Object.entries(state.civilizations)) {
    if (civ.isEliminated) continue;
    ledgers[civId] = buildStartingMaterialLedger(state, civId);
  }
  state.materialReservesByCiv = ledgers;

  for (const [cityId, city] of Object.entries(state.cities)) {
    if (!city.productionMaterials) replaceCity(state, cityId, { productionMaterials: createNeutralCityMaterials() });
  }
}

/**
 * #1506 MR09 task 5 — one completed round of native extraction for one living civ.
 *
 * Revealed, usable, deduplicated sources only (the shared predicate), `min(headroom, sources × rate)` per
 * quantitative good. Headroom subtracts stored **and incoming claims**, so a bought manifest's reserved
 * space cannot be filled by domestic extraction. Already-owned overflow is retained and accrues nothing
 * until there is room. `lastAccruedTurn` is written in the same transition, making a repeat entry in the
 * same round a no-op; a later completed round accrues exactly once.
 */
export function accrueNativeStockForCompletedRound(
  state: GameState,
  civId: string,
  turn: number,
): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return state;
  const ledger = getCivMaterialLedger(state, civId);
  if (ledger.lastAccruedTurn === turn) return state;

  let next = ledger;
  for (const [goodId, sources] of Object.entries(countNativeSourcesByGood(state, civId))) {
    const profile = findTradeGood(goodId)?.quantity;
    const capacity = profile?.storageCapacity ?? DEFAULT_STORAGE_PER_GOOD;
    const perSource = profile?.nativePerSourcePerRound ?? DEFAULT_NATIVE_PER_SOURCE_PER_ROUND;
    const amount = Math.min(getStorageHeadroom(next, goodId, capacity), sources * perSource);
    if (amount <= 0) continue;
    const accrued = accrueNativeStock(next, goodId, amount);
    if (accrued.ok) next = accrued.ledger;
  }

  return {
    ...state,
    materialReservesByCiv: {
      ...(state.materialReservesByCiv ?? {}),
      [civId]: { ...next, lastAccruedTurn: turn },
    },
  };
}

export function withCivMaterialLedger(state: GameState, civId: string, ledger: ReserveLedger): GameState {
  return {
    ...state,
    materialReservesByCiv: { ...(state.materialReservesByCiv ?? {}), [civId]: ledger },
  };
}
