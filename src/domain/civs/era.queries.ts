import type { CivilizationEra, WorldAge } from './era.types';

function normalizeEraNumber(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return Math.max(1, Math.floor(value));
}

/**
 * Semantic boundary: an already-stored numeric World Age (a persisted
 * `GameState.era`, which stays a plain number on disk) becomes typed.
 * Normalizes like the production-cost era clamp so corrupt or legacy values
 * cannot smuggle a non-era into a World Age slot.
 */
export function worldAgeFromNumber(value: number): WorldAge {
  return normalizeEraNumber(value) as WorldAge;
}

/**
 * Semantic boundary: a numeric era becomes a typed CivilizationEra. For test
 * fixtures, definition-era constants used as "the acting civ's era", and the
 * single documented minor-civ exception (a local pressure tier standing in
 * where no `Civilization` record exists to derive an era from). Gameplay code
 * for a major civilization must use `resolveCivilizationEra` instead.
 */
export function civilizationEraFromNumber(value: number): CivilizationEra {
  return normalizeEraNumber(value) as CivilizationEra;
}
