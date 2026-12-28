/**
 * Compatibility barrel for the city modules (#1008):
 *
 * - `city-lifecycle.ts`     founding, coastal geography, razing
 * - `city-availability.ts`  availability / obsolescence / trainability
 * - `city-turn.ts`          production completion + per-turn processing
 *
 * What can be built, what it costs and what it is called belong to `@/domain/production` (#2056).
 *
 * Dependency direction (lifecycle → availability → turn) is enforced by
 * `tests/application/architecture-boundaries.test.ts`. The barrel re-exports only the public surface the city
 * modules had before they were split; new code imports the specific module. It is not the home of any city rule.
 */
export {
  CITY_NAMES,
  civHasCoastalCity,
  foundCity,
  isCityCoastal,
  isPositionCoastal,
} from './city-lifecycle';
export type { FoundCityOptions } from './city-lifecycle';

export {
  cityFollowsOwnFaith,
  getAvailableBuildings,
  getDetectionUnitTypeForCiv,
  getTrainableUnitsForCiv,
  getTrainableUnitsForCity,
  isBuildingObsolete,
  isUnitObsolete,
} from './city-availability';

export { completeCityProductionItem, processCity } from './city-turn';
export type {
  CityProcessResult,
  ProductionDisposition,
  CityProductionCompletionResult,
  CompleteCityProductionItemOptions,
} from './city-turn';
