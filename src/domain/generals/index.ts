export { SEIZE_GRANT_MOVEMENT_POINTS, consumeLastStandHoldFormationWide, getBreachPreview, getBreachTargetCityIds, getHeroicCommandEligibility, getLastStandPreview, getRallyPreview, getSeizeTheMomentEligibleUnits, isCityBombardUnit, issueBreach, issueLastStand, issueRally, issueSeizeTheMoment, type BreachPreview, type LastStandPreview, type RallyPreview, type SeizeEligibleUnit } from './great-general-abilities.queries';
export { describeGeneralAbilityMoment, type GeneralAbilityMoment } from './great-general-ability.view';
export { appendGeneralCareerEvent, describeGeneralCareerHighlights, getGeneralCareerForViewer, summarizeGeneralCareer } from './great-general-career.queries';
export { getHallOfFameForViewer, type HallOfFameEntry } from './great-general-hall-of-fame.view';
export { getGeneralProfile } from './great-general-profiles.catalog';
export { GENERAL_SPECIALTY_ASSIGNMENTS, getGeneralSpecialtyPresentation, resolveGeneralMechanics } from './great-general-specialties.catalog';
export { resolveGeneralDefinition, type GeneralDefinition } from './great-general.catalog';
export { GENERAL_PROGRESS_AWARDS, GENERAL_PROGRESS_XP_RATIO, STRONGER_FORCE_MARGIN, awardGeneralProgress, checkAndQueueGeneralCandidateChoice, describeGeneralCareerEnd, getEffectiveCommandStats, getPassiveStabilizationTargets, getPendingGeneralChoiceForViewer, retireGeneralsAtTurnEnd, spawnGeneralForCiv } from './great-general.queries';
export { getGeneralIdentityForUnit, getGeneralPresentation, type GeneralCrestShape, type GeneralIdentity, type GeneralMotif, type GeneralPresentation, type GeneralRetirementMomentItem } from './great-general.view';
