import type { CivDefinition, CustomCivDefinition } from './civ-definition.types';
import { CIV_DEFINITIONS, getCivDefinition } from './civ-definitions.catalog';
import { normalizeCustomCivDefinitions } from './custom-civs.queries';

function getCustomCivDefinitions(customCivilizations: readonly CustomCivDefinition[] | undefined): CivDefinition[] {
  return normalizeCustomCivDefinitions(customCivilizations ?? []);
}

export function resolveCivDefinition(
  stateLike: { settings?: { customCivilizations?: readonly CustomCivDefinition[] } },
  civId: string,
): CivDefinition | undefined {
  const custom = getCustomCivDefinitions(stateLike.settings?.customCivilizations)
    .find(definition => definition.id === civId);
  return custom ?? getCivDefinition(civId);
}

export function getPlayableCivDefinitions(
  settingsLike: { customCivilizations?: readonly CustomCivDefinition[] },
): CivDefinition[] {
  return [...CIV_DEFINITIONS, ...getCustomCivDefinitions(settingsLike.customCivilizations)];
}
