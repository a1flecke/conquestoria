import type { GameState } from '@/core/types';
import type { ResourceType } from '@/core/types/resources';
import { CIRCULAR_MANUFACTURING_MATERIALS, circularManufacturingKey } from './soft-material-terms.queries';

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
