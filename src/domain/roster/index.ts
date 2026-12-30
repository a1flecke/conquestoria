export { BARBARIAN_ELIGIBILITY_BY_UNIT } from './barbarian-eligibility.catalog';
export {
  BEAST_DEFINITIONS,
  type BeastAttackEligibility,
  type BeastDefinition,
  canUnitAttackBeast,
  computeBeastCombatStrength,
  getBeastDefinitionByUnitType,
  getBeastTrophyGoldPerTurn,
  getEffectiveBeastLeashRadius,
} from './beast-definitions.catalog';
export { getBeastHabitat } from './beast-habitats.catalog';
export { CLASS_COUNTERS, type ClassCounter, COMBAT_EXCHANGE_RULES } from './combat-counters.catalog';
export {
  canPirateHullSail,
  PIRATE_HULL_DEFINITIONS,
  PIRATE_HULL_TYPES,
  type PirateHullDefinition,
  type PirateHullType,
  type PirateSfxFamily,
} from './pirate-hulls.catalog';
export { isSpyUnitType } from './spy-units.catalog';
export { getTradeCargoCapacity, isTradeUnitType, isTradeUnitTypeInDomain } from './trade-units.queries';
export { isMilitaryUnitType, UNIT_CLASS_BY_TYPE, type UnitClass } from './unit-classes.catalog';
export {
  describeCitySiegeRole,
  getCitySiegeRoleMultiplier,
  isGeneTherapyEligibleUnitType,
  isNavalTransportUnitType,
  UNIT_DEFINITIONS,
} from './unit-definitions.catalog';
export { UNIT_DESCRIPTIONS } from './unit-descriptions.catalog';
export { type ModifierMode, UNIT_MODIFIERS } from './unit-modifiers.catalog';
export { getTerminalCombatUnitReasons, getUnitRoleDefinition, UNIT_ROLE_DEFINITIONS } from './unit-roles.catalog';
export {
  getExperienceToNextTier,
  getVeterancyCombatModifier,
  getVeterancyTier,
  normalizedExperience,
  VETERANCY_TIERS,
} from './veterancy-tiers.catalog';
