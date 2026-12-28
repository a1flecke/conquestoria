export { getEraAdvancementTechs, resolveCivilizationEra, resolveWorldAge } from './civilization-era.queries';
export { ERA_PACING_PROFILES, type EraPacingProfile } from './era-pacing-profiles.catalog';
export { getEraAdvancementFraction, getFrontierPacingProfile, requireEraPacingProfile } from './era-pacing.queries';
export { estimateCombatEraForViewer, resolveCombatEra, resolveNeutralPressureEra } from './era-resolution.queries';
export { getFoundingBonusFood, getFoundingBonusProduction } from './founding-bonus.queries';
export {
  calculateCoordinatedCityScience,
  type CoordinatedResearchCityContribution,
  DIMINISHING_RESEARCH_POLICY,
  type ResearchCoordinationPolicy,
} from './research-coordination.rules';
export {
  applyResearchBonus,
  createTechState,
  grantFreeTech,
  processResearch,
  sanitizeResearchQueue,
  startResearch,
} from './research.commands';
export { TECH_TREE } from './tech-definitions.catalog';
export { getAuthoredTechPacingScope } from './tech-pacing-scope.catalog';
export { TECH_COST_DISCOUNTS, TECH_YIELD_MODIFIERS, type YieldKind } from './tech-yield-definitions.catalog';
export type { PacingBand, PacingContentType, PacingMetadata, Tech, TechState, TechTrack } from './tech.types';
export { getAvailableTechs, getEffectiveTechCost, getTechById } from './tech.queries';
