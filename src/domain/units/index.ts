export { accessLossNotices } from './access-loss.queries';
export { fitAircraftToBases, resolveAirBaseLoss } from './air-base-loss.commands';
export {
  airDistance,
  getAirBaseCapacity,
  getAirBaseKind,
  getAirBasePosition,
  getAirBaseRoster,
  getLegalRebaseDestinations,
  isCompatibleBase,
  isSameAirBase,
} from './air-bases.queries';
export { withAirStrain } from './air-readiness.commands';
export {
  AIR_MISSION_DENIAL_MESSAGES,
  AIR_RECOVERY_PER_ROUND,
  AIR_WORN_COMBAT_MULTIPLIER,
  type AirMissionDenial,
  type AirMissionDenialReason,
  type AirReadinessStatus,
  getAirBaseSupport,
  getAirMissionDenial,
  getAirReadinessCombatPenalty,
  getAirReadinessState,
  getAirReadinessStatus,
  unitParticipatesInAirReadiness,
} from './air-readiness.queries';
export { resolveAirReadinessForCiv } from './air-readiness.turn';
export { applyAutoExploreOrder } from './auto-explore.commands';
export { type AutoExploreLeash, chooseAutoExploreMove, EXPLORE_TARGET_SEARCH_RADIUS } from './auto-explore.queries';
export { isBasedAirUnit } from './based-aircraft.queries';
export { markUnitsFought, restUnit } from './healing.commands';
export { canHeal, COMBAT_FATIGUE_HEAL_MULTIPLIER, hasFoughtRecently, HEAL_IN_CITY, HEAL_RESTING } from './healing.queries';
export { healUnitForTurn } from './healing.turn';
export { processImprovementTurns } from './improvements.turn';
export { advanceJourney } from './journey.commands';
export { moveUnitWithZoneOfControl } from './low-level-move.commands';
export { getTrainedMovementBonus } from './movement-bonus.queries';
export {
  getMovementCost,
  getMovementCostForUnit,
  getMovementCostForUnitInContext,
  getMovementStepCost,
  getMovementStepCostFor,
  isEnterableMovementTile,
  isPassableForParams,
  movementStepCostParamsForType,
} from './movement-cost.queries';
export {
  BLOCKING_MAP_ENTITY_MESSAGES,
  getBlockingMapEntitiesByHex,
  getBlockingMapEntityAt,
  getBlockingMapEntityKeys,
  getBlockingMapEntityKeysForOwner,
  getUnitMovementBudget,
  isBlockingCityFor,
} from './movement-legality.queries';
export { getMovementRange, getMovementRangeDetails, type MovementBlockerReason, type MovementRangeDetails } from './movement-range.queries';
export {
  type ExecuteUnitMoveOptions,
  getSeenForeignOccupiedKeys,
  isWorkerBusy,
  type MovementRejection,
  resolveUnitMoveIntent,
  validateUnitMove,
} from './movement-validation.queries';
export { fallbackMovementCommandPort, type MovementCommandPort } from './movement-command-port.commands';
export { abandonWorkerTask, applyPostStepVisibilityAndDiscovery, executeUnitMove, type ExecuteUnitMoveResult, type WonderDiscoveryResult } from './movement.commands';
export {
  getNavalEnduranceStatus,
  getNavalOperationsCombatPenalty,
  NAVAL_DEPLETED_COMBAT_MULTIPLIER,
  NAVAL_DEPLETED_MOVEMENT_PENALTY,
  NAVAL_EXTENDED_COMBAT_MULTIPLIER,
  type NavalOperationalStatus,
  unitParticipatesInNavalOperations,
} from './naval-endurance.queries';
export { getNavalOperationalState, getNavalPorts } from './naval-operations.queries';
export { resolveNavalOperationsForCiv } from './naval-operations.turn';
export {
  buildUnitOccupancy,
  getStackRelationship,
  getUnitIdsAtCoord,
  hasHostileUnitAtCoord,
  sortUnitsForStackPicker,
} from './occupancy.queries';
export { canSpendUnitAction, getUnmovedUnits } from './order-state.queries';
export { performEstablishOutpost } from './outpost.commands';
export { findPath, findPathToCity, getPathMovementCost, minimumStepCost } from './pathfinding.queries';
export { getPromotionDefinition } from './promotions.catalog';
export { applyAiPromotions, applyUnitPromotion } from './promotions.commands';
export {
  getAvailablePromotions,
  getPendingPromotionCount,
  getPromotionCityDamageMultiplier,
  getPromotionStrength,
  type PromotionSituation,
  type PromotionState,
} from './promotions.queries';
export { applyRestOrder } from './rest.commands';
export { getRestActionAvailability, getRestAvailability } from './rest.queries';
export { formatRoadBlockerReason } from './road-blockers.view';
export {
  canConnectCityToCapitalByOwnedRoad,
  chooseRoadBuilderUnit,
  getCitiesConnectedToCapital,
  getOwnedRoadTileCount,
  getRoadBuildTarget,
} from './road-network.queries';
export { canBuildRoad, getRoadBlockerReason, getRoadBuildTurns } from './roads.queries';
export {
  buildSpawnPlacementIndex,
  filterLegalSpawnTiles,
  findCityUnitSpawnTile,
  findLegalSpawnTile,
  findSpyReturnTile,
  isLegalSpawnTile,
  isUnitOnEnterableTerrain,
  REBEL_SPAWN_OFFSETS,
  spawnNeighbours,
  type SpawnPlacementQuery,
} from './spawn-placement.queries';
export { settleStrandedUnits } from './stranded-units.commands';
export { findStrandedUnitExit } from './stranded-units.queries';
export {
  canUnitFulfillAIStrategicRole,
  countAIStrategicRoleCapabilities,
  getAIStrategicRoles,
  hasAICombatRole,
  hasAITradeRole,
  isLandPathfinderHull,
  isNavalReconnaissanceHull,
} from './strategic-roles.queries';
export {
  BORDER_OBEDIENCE,
  classifyBorderMover,
  classifyTerritorialRelation,
  getDeniedTerritoryOwners,
  getTerritorialAccessDenial,
  getTerritoryClosedToArmies,
  isTileDeniedBy,
  TERRITORIAL_ACCESS_MESSAGE,
} from './territorial-access.queries';
export {
  detachCargoForEmbarkedAssault,
  loadUnitOntoTransport,
  type TransportActionResult,
  syncTransportCargoPositions,
  unloadUnitFromTransport,
} from './transport.commands';
export {
  canLoadUnitOntoTransport,
  canUnloadUnitFromTransport,
  getTransportCapacity,
  getTransportCargo,
  getTransportCargoUsed,
  getUnitCargoSize,
  getUnloadDestinations,
  isCoastalLandDestination,
  isLandUnitCompatibleWithShip,
  isNavalTransportUnit,
  type TransportFailureReason,
} from './transport.queries';
export { createUnit, createUnitForCiv } from './unit-creation.commands';
export { withNewOwner } from './unit-handover.commands';
export { type ActiveNationalProject, formatPart, type ModifierPart, sourceIsActive } from './unit-modifiers.queries';
export {
  endedTradeRouteEvents,
  type EndedTradeRoute,
  releaseCapturedUnitCommitments,
  removeUnits,
  removeUnitsFromSlice,
  scrubPortfolio,
} from './unit-removal.commands';
export { resetUnitTurn } from './unit-reset.turn';
export { createUnitVisionBonus } from './unit-vision.queries';
export type { LandSupplyState, Unit, UnitLandSupplyStatus } from './unit.types';
export { placeVillages } from './villages.commands';
export { updateAndRefreshVisibility } from './vision-refresh.commands';
export { getLandUnitWaterRecovery, type LandUnitWaterRecovery, NO_LAND_UNIT_WATER_RECOVERY } from './water-recovery.queries';
export { getLandUnitWaterRecoveryPanelMessage, getLandUnitWaterRecoveryTapMessage } from './water-recovery.view';
export { applyWorkerAction, getWorkerReplacementOffer } from './worker-actions.commands';
export { DEFAULT_WORKER_CHARGES, getWorkerChargesRemaining } from './worker-charges.queries';
export {
  type CombatAdjacentTileCount,
  createCombatAdjacentTileCount,
  getZoneOfControlAt,
  getZoneOfControlKeys,
  isZocEligibleCombatUnit,
} from './zone-of-control.queries';
