// src/systems/soft-material-terms.ts
// #1507 MR10: state adapter for finite, optional soft-material terms.
//
// The pure selector lives in `resource-advantages.ts` so the canonical pricing core can use it
// without reading game state. This adapter supplies the owning civ's live inputs, including the
// material its Circular Manufacturing Network stands in for.
import type { GameState } from '@/core/types';
import type { ResourceType } from '@/core/types/resources';
import type { ReserveLedger } from '@/core/types/commerce';
import {
  selectSoftMaterialTermsFromInputs,
  type SelectedSoftMaterialTerms,
} from './resource-advantages';
import { getCivAvailableResources, getCivMaterialLedger } from '@/domain/resources';

export type { SelectedSoftMaterialTerms };

const CIRCULAR_MANUFACTURING_NETWORK = 'circular_manufacturing_network';
export const CIRCULAR_MANUFACTURING_MATERIALS = [
  'aluminum',
  'rare-earth-elements',
  'battery-minerals',
] as const satisfies readonly ResourceType[];

function circularManufacturingKey(civId: string): string {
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

export function chooseCircularManufacturingMaterial(
  state: GameState,
  civId: string,
  material: ResourceType,
): GameState {
  if (state.civilizations[civId]?.isEliminated) {
    throw new Error('Civilization cannot choose Circular Manufacturing Network material.');
  }
  const key = circularManufacturingKey(civId);
  if (!state.builtNationalProjects?.[key]) {
    throw new Error('Circular Manufacturing Network is not built.');
  }
  if (!CIRCULAR_MANUFACTURING_MATERIALS.includes(material as typeof CIRCULAR_MANUFACTURING_MATERIALS[number])) {
    throw new Error('Choose aluminum, rare-earth elements, or battery minerals.');
  }
  return {
    ...state,
    nationalProjectChoices: {
      ...(state.nationalProjectChoices ?? {}),
      [key]: material,
    },
  };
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
