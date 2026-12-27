import type { CivDefinition, CustomCivDefinition } from './civ-definition.types';
import { CIV_DEFINITIONS } from './civ-definitions.catalog';
import { CUSTOM_CIV_PRIMARY_TRAITS } from './custom-civ-traits.catalog';

const BUILT_IN_IDS = new Set(CIV_DEFINITIONS.map(def => def.id));
const PRIMARY_TRAIT_MAP = new Map(CUSTOM_CIV_PRIMARY_TRAITS.map(trait => [trait.id, trait]));
const VALID_TEMPERAMENT_TRAITS = new Set(['aggressive', 'diplomatic', 'expansionist', 'trader']);
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

function trimAndFilter(values: readonly string[]): string[] {
  return values.map(value => value.trim()).filter(Boolean);
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function buildCustomCivId(name: string, existingDefinitions: readonly CustomCivDefinition[]): string {
  const baseSlug = slugify(name) || 'civilization';
  const baseId = `custom-${baseSlug}`;
  const existingIds = new Set(existingDefinitions.map(def => def.id));
  if (!existingIds.has(baseId)) {
    return baseId;
  }
  let suffix = 2;
  while (existingIds.has(`${baseId}-${suffix}`)) {
    suffix += 1;
  }
  return `${baseId}-${suffix}`;
}

export function mergeCustomCivDefinitions(...definitionSets: ReadonlyArray<readonly CustomCivDefinition[]>): CustomCivDefinition[] {
  const merged = new Map<string, CustomCivDefinition>();
  for (const definitions of definitionSets) {
    for (const definition of definitions) {
      merged.set(definition.id, definition);
    }
  }
  return Array.from(merged.values());
}

export function customCivDefinitionsEqual(a: CustomCivDefinition, b: CustomCivDefinition): boolean {
  return a.id === b.id
    && a.name === b.name
    && a.color === b.color
    && a.leaderName === b.leaderName
    && a.primaryTrait === b.primaryTrait
    && a.temperamentTraits.length === b.temperamentTraits.length
    && a.temperamentTraits.every((trait, index) => trait === b.temperamentTraits[index])
    && a.cityNames.length === b.cityNames.length
    && a.cityNames.every((name, index) => name === b.cityNames[index]);
}

export function validateCustomCivDefinition(definition: CustomCivDefinition): void {
  if (BUILT_IN_IDS.has(definition.id)) {
    throw new Error('Custom civilization ID collides with a built-in civilization');
  }
  if (!definition.id.startsWith('custom-')) {
    throw new Error('Custom civilization ID must start with "custom-"');
  }
  if (!HEX_COLOR_PATTERN.test(definition.color)) {
    throw new Error('Custom civilization color must be a valid hex color');
  }
  if (!PRIMARY_TRAIT_MAP.has(definition.primaryTrait)) {
    throw new Error(`Unknown primary trait: ${definition.primaryTrait}`);
  }
  if (definition.temperamentTraits.length < 1 || definition.temperamentTraits.length > 2) {
    throw new Error('Custom civilization must choose 1-2 temperament traits');
  }
  for (const trait of definition.temperamentTraits) {
    if (!VALID_TEMPERAMENT_TRAITS.has(trait)) {
      throw new Error(`Unknown temperament trait: ${trait}`);
    }
  }
  const cityNames = trimAndFilter(definition.cityNames);
  if (cityNames.length < 6) {
    throw new Error('Custom civilization requires a city-name pool of at least 6 names');
  }
  if (new Set(cityNames.map(name => name.toLowerCase())).size !== cityNames.length) {
    throw new Error('Custom civilization city-name pool must use unique names');
  }
}

export function normalizeCustomCivDefinition(definition: CustomCivDefinition): CivDefinition {
  validateCustomCivDefinition(definition);
  const primaryTrait = PRIMARY_TRAIT_MAP.get(definition.primaryTrait);
  if (!primaryTrait) {
    throw new Error(`Unknown primary trait: ${definition.primaryTrait}`);
  }

  return {
    id: definition.id.trim(),
    name: definition.name.trim(),
    color: definition.color.trim(),
    leaderName: definition.leaderName.trim(),
    cityNames: trimAndFilter(definition.cityNames),
    bonusName: primaryTrait.bonusName,
    bonusDescription: primaryTrait.bonusDescription,
    bonusEffect: primaryTrait.bonusEffect,
    personality: {
      traits: [...definition.temperamentTraits],
      warLikelihood: primaryTrait.personalityBase.warLikelihood,
      diplomacyFocus: primaryTrait.personalityBase.diplomacyFocus,
      expansionDrive: primaryTrait.personalityBase.expansionDrive,
    },
  };
}

export function normalizeCustomCivDefinitions(definitions: readonly CustomCivDefinition[]): CivDefinition[] {
  const seen = new Set<string>();
  return definitions.map(definition => {
    if (seen.has(definition.id)) {
      throw new Error('Duplicate custom civilization ID');
    }
    seen.add(definition.id);
    return normalizeCustomCivDefinition(definition);
  });
}
