/** The blank opponent-AI records (#2056): plain data, so a game rule can start one without the engine's save normalizer. */
import type { MajorCivPlanPortfolio, OpponentAIState } from '@/core/types/ai';
import type { Draft } from '@/core/types/immutability';

export function createEmptyOpponentAIState(): Draft<OpponentAIState> {
  return {
    version: 1,
    migrationGraceRoundsRemaining: 0,
    majorCivs: {},
    barbarianCamps: {},
    barbarianHomeCampByUnitId: {},
    minorCivs: {},
    pressureByCiv: {},
    nationalIntentByCiv: {},
    lastPlannedRound: null,
    lastProcessedRound: null,
    lastFinalizedRound: null,
  };
}

export function createEmptyMajorCivPlanPortfolio(): Draft<MajorCivPlanPortfolio> {
  return {
    primaryPlan: null,
    defensePlansByCityId: {},
    upgradeRoutesByUnitId: {},
    modernizationDemand: 0,
    researchTargetTechId: null,
    lastPlannedTurn: -1,
    lastExecutedTurn: -1,
  };
}
