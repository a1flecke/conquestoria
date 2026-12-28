// #1507 MR10: state adapter for finite, optional soft-material terms.
//
// The pure selector lives in `resource-advantages.queries.ts` so the canonical pricing core can use it
// without reading game state. This adapter supplies the owning civ's live inputs, including the
// material its Circular Manufacturing Network stands in for.
import type { GameState } from '@/core/types';
import type { ReserveLedger } from '@/core/types/commerce';
import type { ResourceType } from '@/core/types/resources';
import { getCivAvailableResources, getCivMaterialLedger } from '@/domain/resources';
import { type SelectedSoftMaterialTerms, selectSoftMaterialTermsFromInputs } from './resource-advantages.queries';

const CIRCULAR_MANUFACTURING_NETWORK = 'circular_manufacturing_network';

export const CIRCULAR_MANUFACTURING_MATERIALS = [
  'aluminum',
  'rare-earth-elements',
  'battery-minerals',
] as const satisfies readonly ResourceType[];

export function circularManufacturingKey(civId: string): string {
  return `${civId}:${CIRCULAR_MANUFACTURING_NETWORK}`;
}

/**
 * The Circular Manufacturing Network supplies one player-selected soft material
 * advantage. It deliberately never changes hard production eligibility.
 */
export function getCircularManufacturingMaterial(
  state: GameState,
  civId: string,
): ResourceType | undefined {
  if (state.civilizations[civId]?.isEliminated) return undefined;
  const key = circularManufacturingKey(civId);
  if (!state.builtNationalProjects?.[key]) return undefined;
  const choice = state.nationalProjectChoices?.[key];
  return CIRCULAR_MANUFACTURING_MATERIALS.includes(choice as typeof CIRCULAR_MANUFACTURING_MATERIALS[number])
    ? choice
    : undefined;
}

export interface SoftMaterialSelectionOptions {
  availableResources?: ReadonlySet<ResourceType>;
  substitution?: ResourceType;
  ledger?: ReserveLedger;
}

/**
 * Select every eligible soft advantage for one item from the owning civ's live state.
 *
 * - stock is preferred when the full soft allotment is free;
 * - a permitted Circular Manufacturing substitution supplies the term without creating stock,
 *   a hard-material row, or fuel;
 * - an insufficient allotment yields no term (normal-cost production remains);
 * - non-stock access goods (Ivory) keep their explicitly scoped access term.
 */
export function selectSoftMaterialTerms(
  state: GameState,
  civId: string,
  itemId: string,
  options: SoftMaterialSelectionOptions = {},
): SelectedSoftMaterialTerms {
  return selectSoftMaterialTermsFromInputs(itemId, {
    availableResources: options.availableResources ?? getCivAvailableResources(state, civId),
    substitution: options.substitution ?? getCircularManufacturingMaterial(state, civId),
    ledger: options.ledger ?? getCivMaterialLedger(state, civId),
  });
}
