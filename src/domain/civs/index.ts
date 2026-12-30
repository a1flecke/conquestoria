export { copyObjectiveTarget, isObjectiveTarget } from './ai-objective-target.queries';
export { getCapitalCity, getCapitalCityId } from './capital.queries';
export { getOwnedCities, getOwnedCityCount } from './city-ownership.queries';
export { replaceCity, withCity } from './city-record.commands';
export { CIV_DEFINITIONS, getCivDefinition } from './civ-definitions.catalog';
export type { CivBonusEffect, CivDefinition, CustomCivDefinition, PersonalityTraits } from './civ-definition.types';
export { getPlayableCivDefinitions, resolveCivDefinition } from './civ-registry.queries';
export { getCivilizationLiveness, getMajorCiv, requireMajorCiv } from './civilization-liveness.queries';
export { getCivilizationStatusForViewer } from './civilization-status.view';
export { CUSTOM_CIV_PRIMARY_TRAITS } from './custom-civ-traits.catalog';
export { buildCustomCivId, customCivDefinitionsEqual, mergeCustomCivDefinitions, validateCustomCivDefinition } from './custom-civs.queries';
export { getRelationship, hasAllianceTreaty, hasTreatyBetween, isAtWar } from './diplomacy.queries';
export { createEmptyMajorCivPlanPortfolio, createEmptyOpponentAIState } from './empty-opponent-ai-state.catalog';
export { civilizationEraFromNumber, worldAgeFromNumber } from './era.queries';
export type { CivilizationEra, WorldAge } from './era.types';
export {
  getLegacyAccordDefenseMultiplier,
  getLegacyCityGrowthMultiplier,
  getLegacyDiplomaticGainMultiplier,
  getLegacyExtraTradeRouteCap,
  getLegacyTradeCityProductionMultiplier,
  getLegacyTradeGoldMultiplier,
  getLegacyWonderProductionMultiplier,
  getRecordedStage,
  hasCompetitiveFoundingRecords,
} from './legacy-victory-rewards.queries';
export { updateMajorCiv, withMajorCiv } from './major-civ-record.commands';
export { MINOR_CIV_DEFINITIONS } from './minor-civ-definitions.catalog';
export { isMinorCivAtWar, isMinorCivHostileToOwner } from './minor-civ-hostility.queries';
export { endMinorCivQuestForWar, replaceMinorCiv, retireMinorCiv, withMinorCiv } from './minor-civ-record.commands';
export { OPPONENT_CHALLENGE_PROFILES } from './opponent-challenge.catalog';
export {
  applyPendingChallengeForCiv,
  applyPendingOpponentChallenge,
  setPendingChallengeForCiv,
  setPendingOpponentChallenge,
} from './opponent-challenge.commands';
export {
  getChallengeProfileForCiv,
  isOpponentChallenge,
  resolveChallengeForCiv,
  resolveOpponentChallenge,
  resolvePressureSeverityForCiv,
} from './opponent-challenge.queries';
export { isHostileOwnerTo } from './owner-hostility.queries';
export { formatCityReference } from './player-facing-labels.view';
export { getFreeStandingOwnedUnits, getOwnedUnitCount, getOwnedUnits } from './unit-ownership.queries';
export { withUnit } from './unit-record.commands';
export { canTurnIndependentThreatOn, getCrisisEligibleCivIds, isCrisisPressureEligible, isPiratePressureEligible } from './world-pressure-eligibility.queries';
export { resolveWorldPressureFlags } from './world-pressure-flags.queries';
