// #1506 MR09: the one hard-material recipe authority and its pure evaluator.
//
// Every item that needs counted stock names it in `materialCosts` on its catalog entry. This module
// turns those rows into an aggregated, validated recipe and offers the arithmetic every consumer
// (production, rush-buy, upgrades, AI, UI) must share:
//
//   getMaterialRecipe(itemId)        -> discriminated known/unknown lookup, aggregated rows
//   evaluateMaterialFunding(...)     -> required / committed / available / missing per row
//
// `material-recipes.commands.ts` reserves, spends and releases a recipe. Nothing here mutates state,
// reads a save, or renders. `resourceRequired` on the catalogs is a derived compatibility projection of the same data, never a second editable list.
import type { MaterialCostRow, ReserveLedger, TradeGoodId } from '@/core/types/commerce';
import { findTradeGood, getFreeQuantity } from '@/domain/resources';
import { BUILDINGS } from './buildings.catalog';
import { getTrainableUnit, TRAINABLE_UNITS } from './trainable-units.catalog';

export type MaterialRecipeKind = 'unit' | 'building';

export interface MaterialRecipe {
  itemId: string;
  kind: MaterialRecipeKind;
  /** Aggregated: a good appears at most once. Empty is a valid resource-free recipe. */
  rows: readonly MaterialCostRow[];
}

export type MaterialRecipeLookup =
  | { known: true; recipe: MaterialRecipe }
  | { known: false; itemId: string };

/**
 * Sum repeated good rows in first-seen order. Recipes are persisted/read through this so a caller
 * can never reserve 5 iron twice and pay 5 instead of 10.
 */
export function aggregateMaterialRows(rows: readonly MaterialCostRow[]): MaterialCostRow[] {
  const order: TradeGoodId[] = [];
  const totals = new Map<TradeGoodId, number>();
  for (const row of rows) {
    if (!totals.has(row.goodId)) order.push(row.goodId);
    totals.set(row.goodId, (totals.get(row.goodId) ?? 0) + row.quantity);
  }
  return order.map(goodId => ({ goodId, quantity: totals.get(goodId) ?? 0 }));
}

function lookup(itemId: string): MaterialRecipe | null {
  const building = BUILDINGS[itemId];
  if (building) {
    return { itemId, kind: 'building', rows: aggregateMaterialRows(building.materialCosts ?? []) };
  }
  const unit = getTrainableUnit(itemId);
  if (unit) {
    return { itemId, kind: 'unit', rows: aggregateMaterialRows(unit.materialCosts ?? []) };
  }
  return null;
}

/** The single validated catalog lookup. An unknown item is a typed refusal, never a free recipe. */
export function getMaterialRecipe(itemId: string): MaterialRecipeLookup {
  const recipe = lookup(itemId);
  return recipe ? { known: true, recipe } : { known: false, itemId };
}

/**
 * Validate one aggregated recipe. Empty is valid (a known resource-free item). Rows must name a
 * known stored-quantity good with a material use and carry a positive safe-integer quantity.
 */
export function validateMaterialRecipe(recipe: MaterialRecipe): string[] {
  const errors: string[] = [];
  const seen = new Set<TradeGoodId>();
  for (const row of recipe.rows) {
    const label = `${recipe.itemId}: ${row.goodId || '<missing good>'}`;
    if (!row.goodId) {
      errors.push(`${recipe.itemId}: a material row must name a good`);
      continue;
    }
    if (seen.has(row.goodId)) {
      errors.push(`${label}: duplicate row must be aggregated before evaluation`);
    }
    seen.add(row.goodId);
    if (!Number.isSafeInteger(row.quantity) || row.quantity <= 0) {
      errors.push(`${label}: quantity must be a positive safe integer`);
    }
    const good = findTradeGood(row.goodId);
    if (!good) {
      errors.push(`${label}: unknown trade good`);
      continue;
    }
    if (good.settlement !== 'stored-quantity') {
      errors.push(`${label}: only a stored-quantity good can be a hard material`);
    }
    if (!good.uses.includes('material')) {
      errors.push(`${label}: the good has no material use`);
    }
  }
  return errors;
}

/** Validate every cataloged item's recipe. Empty means the hard catalog is coherent. */
export function validateMaterialCatalog(): string[] {
  const errors: string[] = [];
  const itemIds = [...Object.keys(BUILDINGS), ...TRAINABLE_UNITS.map(unit => unit.type)];
  for (const itemId of itemIds) {
    const found = getMaterialRecipe(itemId);
    if (found.known) errors.push(...validateMaterialRecipe(found.recipe));
  }
  return errors;
}

export interface MaterialFundingRow {
  goodId: TradeGoodId;
  /** Recipe quantity for this good (aggregated). */
  required: number;
  /** How much of `required` this item already holds in a reservation. */
  committed: number;
  /** Free stock plus this item's own commitment — what the item could pay with. */
  available: number;
  missing: number;
}

export interface MaterialFunding {
  itemId: string;
  rows: readonly MaterialFundingRow[];
  missingQuantity: number;
  funded: boolean;
}

/**
 * Pure funding projection. `ownCommitment` is the caller's existing reservation quantities: they are
 * not free stock, but they are already this item's to spend, so they count as available here.
 */
export function evaluateMaterialFunding(
  ledger: ReserveLedger,
  recipe: MaterialRecipe,
  ownCommitment: Readonly<Record<TradeGoodId, number>> = {},
): MaterialFunding {
  const rows = aggregateMaterialRows(recipe.rows).map(row => {
    const rawCommitted = ownCommitment[row.goodId] ?? 0;
    const committed = Number.isFinite(rawCommitted) ? Math.max(0, rawCommitted) : 0;
    const available = getFreeQuantity(ledger, row.goodId) + committed;
    return {
      goodId: row.goodId,
      required: row.quantity,
      committed,
      available,
      missing: Math.max(0, row.quantity - available),
    };
  });
  const missingQuantity = rows.reduce((total, row) => total + row.missing, 0);
  return { itemId: recipe.itemId, rows, missingQuantity, funded: missingQuantity === 0 };
}
