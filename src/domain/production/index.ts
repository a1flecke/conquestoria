export {
  estimateTurnsToComplete,
  getProductionOutputProfileForEra,
  getTargetTurnWindow,
  resolveBuildingPacingBand,
  resolveUnitPacingBand,
} from './build-pacing.queries';
export { BUILDINGS } from './buildings.catalog';
export {
  advanceCityMaterialRevision,
  beginCityMaterialOccurrence,
  consumeCityMaterialCommitment,
  releaseCityMaterialCommitment,
  spendActiveMaterialRecipe,
  syncCityMaterialCommitment,
} from './city-materials.commands';
export { getCityMaterialProjection, ownCommitmentByGood } from './city-materials.queries';
export { LEGENDARY_WONDER_DEFINITIONS } from './legendary-wonders.catalog';
export {
  getLegendaryWonderDefinition,
  getLegendaryWonderDefinitions,
  readLegendaryWonderDefinition,
  readLegendaryWonderDefinitions,
} from './legendary-wonders.queries';
export type {
  LegendaryWonderDefinition,
  LegendaryWonderQuestStepDefinition,
  LegendaryWonderTacticalEffect,
} from './legendary-wonders.types';
export { getLocalCityHealingBonus } from './local-infrastructure.queries';
export { consumeMaterialRecipe } from './material-recipes.commands';
export {
  aggregateMaterialRows,
  evaluateMaterialFunding,
  getMaterialRecipe,
  type MaterialFundingRow,
  type MaterialRecipe,
} from './material-recipes.queries';
export { evaluateProductionPrerequisites } from './prerequisites.queries';
export {
  createProductionCostContext,
  getCatalogProductionCost,
  getProductionCostForItem,
  type ProductionCostContext,
} from './production-cost.queries';
export {
  describeDroppedProductionItem,
  getKnownBuildingIcon,
  getProductionDisplayName,
  getProductionIconForItem,
  PRODUCTION_ICON_FALLBACK,
} from './production-labels.view';
export type { Building, DroppedProductionItem, TrainableUnitEntry } from './production.types';
export {
  getRecommendedTechCost,
  getRecommendedTechTurnWindow,
  getResearchOutputProfileForTech,
  type ResearchOutputProfile,
  resolveTechPacingBand,
} from './research-pacing.queries';
export { getResourceAdvantagesForItem } from './resource-advantages.queries';
export { chooseCircularManufacturingMaterial } from './soft-material-terms.commands';
export { CIRCULAR_MANUFACTURING_MATERIALS, getCircularManufacturingMaterial, selectSoftMaterialTerms } from './soft-material-terms.queries';
export { buildTechUnlockIndex, getUnitUnlockTech, type TechUnlockIndex } from './tech-unlocks.queries';
export { getTrainableUnit, TECH_GRACE_UNITS, TRAINABLE_UNITS } from './trainable-units.catalog';
export {
  getLegendaryWonderDisplayName,
  getLegendaryWonderProductionCost,
  getLegendaryWonderQueueItemId,
  getLegendaryWonderQueueItemMetadata,
  isLegendaryQueueItem,
  legendaryWonderIdFromQueueItem,
} from './wonder-queue.queries';
