export { reconcileLegendaryWonderAvailability } from './availability.turn';
export { getEligibleLegendaryWonders, getReachableLegendaryWonderProjects } from './buildable-wonders.rules';
export { loseLegendaryWonderRace, startLegendaryWonderBuild } from './construction.commands';
export { getLegendaryWonderEligibility } from './eligibility.queries';
export { getWonderCombatBonus } from './natural-wonder-combat.queries';
export { processWonderDiscovery } from './natural-wonder-discovery.commands';
export { processWonderEffects } from './natural-wonder-effects.turn';
export { placeWonders } from './natural-wonder-placement.commands';
export { initializeLegendaryWonderProjectsForAllCities, initializeLegendaryWonderProjectsForCity } from './project-seeding.commands';
export { getEffectiveLegendaryWonderInvestment } from './project-table.queries';
export {
  getLegendaryWonderHostLocationIntelForViewer,
  getLegendaryWonderRivalIntelSummariesForViewer,
  getSocialMediaRivalProjectDetails,
  isLegendaryWonderVisibleToPlayer,
  type LegendaryWonderRivalIntelSummary,
} from './rival-intel.view';
export { applyLegendaryWonderTrainingEffects, claimTacticalFirstOwnerTurnInterception } from './tactical-effects.commands';
export {
  getLegendaryWonderTacticalEffectAiValue,
  getTacticalAdjacentCitadelDefense,
  getTacticalFortOccupantHealingBonus,
  getTacticalSamRadius,
} from './tactical-effects.queries';
export { transferLegendaryWondersForCity } from './wonder-handover.commands';
export {
  appendLegendaryWonderMilitaryFacts,
  appendLegendaryWonderNetworkPlanResolutions,
  recordLegendaryWonderDiscoverySite,
} from './wonder-history.commands';
export { getLegendaryWonderIntelForViewer } from './wonder-intel.queries';
export { tickLegendaryWonderProjects } from './wonder-race.turn';
export { getLegendaryWonderCityYieldBonus, getLegendaryWonderCivYieldBonus } from './wonder-yields.queries';
export type { LegendaryWonderStartedIntelEntry } from './wonder.types';
