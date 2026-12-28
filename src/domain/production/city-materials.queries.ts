import type { City, GameState } from '@/core/types';
import {
  type ActiveMaterialCommitment,
  type ActiveSoftMaterialTerms,
  createNeutralCityProductionMaterials,
  type MaterialCostRow,
  type ReserveLedger,
} from '@/core/types/commerce';
import { getCivMaterialLedger } from '@/domain/resources';
import { evaluateMaterialFunding, getMaterialRecipe, type MaterialFundingRow } from './material-recipes.queries';

export interface CityMaterialProjection {
  itemId: string | null;
  /**
   * False only for an item id with no valid material recipe and no recognized material-free
   * special (a legendary wonder). An unknown id is an honest denial, never a free recipe.
   */
  known: boolean;
  recipe: readonly MaterialCostRow[];
  commitment: ActiveMaterialCommitment | null;
  /** Frozen optional soft terms for the active item, if any (#1507 MR10). */
  softTerms: ActiveSoftMaterialTerms | null;
  /** True when the active item's full recipe is available (own reservation counts as available). */
  funded: boolean;
  /** Every aggregated recipe row with required/committed/free/available/missing, including satisfied rows. */
  rows: readonly MaterialFundingRow[];
  /** Only rows with a positive deficit, convenient for waiting copy. */
  missing: readonly MaterialFundingRow[];
}

function softTermsOf(city: City): ActiveSoftMaterialTerms | null {
  const materials = materialsOf(city);
  const terms = materials.softTerms;
  if (!terms) return null;
  if (terms.itemId !== city.productionQueue[0]) return null;
  if (terms.occurrence !== materials.activeOccurrence) return null;
  return terms;
}

export function materialsOf(city: City) {
  return city.productionMaterials ?? createNeutralCityProductionMaterials();
}

export function commitmentOf(city: City): ActiveMaterialCommitment | null {
  const materials = materialsOf(city);
  const commitment = materials.commitment;
  if (!commitment) return null;
  if (commitment.ref.cityId !== city.id || commitment.ref.ownerCivId !== city.owner) return null;
  if (commitment.ref.occurrence !== materials.activeOccurrence) return null;
  return commitment;
}

/** The item's quantity currently held by *this* commitment, so already-reserved work reads funded. */
export function ownCommitmentByGood(
  ledger: ReserveLedger,
  commitment: ActiveMaterialCommitment | null,
): Record<string, number> {
  const own: Record<string, number> = {};
  if (!commitment) return own;
  for (const reservationId of commitment.reservationIds) {
    const reservation = ledger.reservations.find(candidate => candidate.id === reservationId);
    if (!reservation) continue;
    own[reservation.goodId] = (own[reservation.goodId] ?? 0) + reservation.amount;
  }
  return own;
}

/**
 * The player/AI-facing projection for this city's active item. No mutation, no rendering.
 * `missing` is empty for a legally plannable resource-free item. An item id that is neither a
 * catalog item nor the recognized legendary-wonder queue form is `known: false, funded: false`.
 */
export function getCityMaterialProjection(state: GameState, cityId: string): CityMaterialProjection {
  const city = state.cities[cityId];
  if (!city) {
    return { itemId: null, known: true, recipe: [], commitment: null, softTerms: null, funded: false, rows: [], missing: [] };
  }
  const itemId = city.productionQueue[0] ?? null;
  if (!itemId) {
    return { itemId: null, known: true, recipe: [], commitment: null, softTerms: null, funded: true, rows: [], missing: [] };
  }

  const lookup = getMaterialRecipe(itemId);
  const commitment = commitmentOf(city);
  const softTerms = softTermsOf(city);
  // Legendary wonders are deliberately outside the unit/building catalogs; the queue's
  // `legendary:<wonderId>` form is the one recognized material-free special.
  if (!lookup.known && !itemId.startsWith('legendary:')) {
    return { itemId, known: false, recipe: [], commitment, softTerms, funded: false, rows: [], missing: [] };
  }
  const recipe = lookup.known ? lookup.recipe.rows : [];
  if (recipe.length === 0) {
    return { itemId, known: true, recipe, commitment, softTerms, funded: true, rows: [], missing: [] };
  }
  const ledger = getCivMaterialLedger(state, city.owner);
  const funding = evaluateMaterialFunding(ledger, lookup.known ? lookup.recipe : { itemId, kind: 'unit', rows: [] }, ownCommitmentByGood(ledger, commitment));
  return {
    itemId,
    known: true,
    recipe,
    commitment,
    softTerms,
    funded: funding.funded,
    rows: funding.rows,
    missing: funding.rows.filter(row => row.missing > 0),
  };
}
