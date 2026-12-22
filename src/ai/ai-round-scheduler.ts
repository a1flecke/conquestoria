import { processPreparedAITurnInPlace } from '@/ai/basic-ai';
import type { EventBus } from '@/core/event-bus';
import { createEmptyMajorCivPlanPortfolio } from '@/systems/empty-opponent-ai-state';
import { normalizeOpponentAIState } from '@/core/opponent-ai-state';
import type { GameState } from '@/core/types';
import { hexKey } from '@/systems/hex-utils';
import { buildMajorCivKnownCities, refreshMajorCivIntel, withMapTileKeyCache } from './ai-perception';
import { assignNetworkIntentsForAI } from './ai-network-intents';
import { usePropagandistActionsForAI } from './ai-propagandist';
import type {
  ExecutePreparedMajorCivPlan,
  PrepareMajorCivPlan,
  PreparedMajorCivPlan,
} from './ai-prepared-turn';
import {
  DEFENSE_OVERFLOW_SOURCE_PREFIX,
  DOMINATION_THREAT_SOURCE_PREFIX,
  PLAN_AGNOSTIC_DEMAND_SOURCE_IDS,
  prepareMajorCivStrategicPlan,
} from './ai-prepared-turn';
import type { AIDecisionTrace } from './ai-decision-trace';
import { processAIGeneralCommand } from './ai-general-command';
import { plannedSeizeAttack, processSeizedUnitActions } from './ai-major-turn';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';
import {
  emitCivilizationLivenessTransitions,
  reconcileCivilizationLiveness,
} from '@/systems/civilization-elimination-system';

export function getLivingNonHumanMajorIds(state: GameState): string[] {
  return Object.entries(state.civilizations)
    .filter(([civId, civ]) => !civ.isHuman && getCivilizationLiveness(state, civId).living)
    .map(([civId]) => civId)
    .sort();
}

export function rotateIdsForRound(ids: readonly string[], turn: number): string[] {
  if (ids.length === 0) return [];
  const start = ((turn % ids.length) + ids.length) % ids.length;
  return [...ids.slice(start), ...ids.slice(0, start)];
}

export interface ProcessNonHumanRoundOptions {
  prepare?: PrepareMajorCivPlan;
  executePrepared?: ExecutePreparedMajorCivPlan;
  /**
   * The caller hands over a state nobody else reads (a completed round's own working copy), so the execution pass
   * runs on it instead of a copy (#1934). The planning snapshot is still a copy: plans may hold its objects.
   */
  ownsInput?: boolean;
}

export interface ProcessNonHumanRoundResult {
  state: GameState;
  traces: AIDecisionTrace[];
  planningErrors: Array<{
    actorId: string;
    phase: 'prepare';
    message: string;
  }>;
}

function planTargetIsStale(
  state: GameState,
  civId: string,
  plan: NonNullable<PreparedMajorCivPlan['portfolio']['primaryPlan']>,
): boolean {
  switch (plan.target.kind) {
    case 'city': {
      const city = state.cities[plan.target.id];
      if (!city) return true;
      if (plan.objective === 'defend') return city.owner !== civId;
      // #1088: "we now own the capture target" is exactly what `consolidating` means
      // -- the mirror image of the same bug fixed in `currentPlanIsValid`
      // (ai-plan-portfolio.ts): this belt-and-suspenders re-check ran right before
      // execution and wiped a just-retained consolidating plan a second time, this
      // time by treating "captured, so now owned" as staleness rather than success.
      // Matches ai-major-turn.ts's own `targetStillValid` treatment of this exact
      // case (`city.owner !== plan.actorId || plan.phase === 'consolidating'`).
      return plan.objective === 'capture'
        && city.owner === civId
        && plan.phase !== 'consolidating';
    }
    case 'unit':
      return !Object.prototype.hasOwnProperty.call(state.units, plan.target.id);
    case 'camp':
      return state.barbarianCamps[plan.target.id] === undefined;
    case 'resource': {
      const tile = state.map.tiles[hexKey(plan.target.position)];
      if (!tile || tile.resource !== plan.target.resource) return true;
      if (tile.owner === null) return false;
      if (tile.owner === civId) return true;
      return !state.civilizations[civId]?.diplomacy.atWarWith.includes(tile.owner);
    }
    case 'region':
      return state.map.tiles[hexKey(plan.target.anchor)] === undefined;
  }
}

function revalidatePreparedPlan(
  state: GameState,
  prepared: PreparedMajorCivPlan,
): PreparedMajorCivPlan {
  const primaryPlan = prepared.portfolio.primaryPlan
    && !planTargetIsStale(state, prepared.civId, prepared.portfolio.primaryPlan)
    ? prepared.portfolio.primaryPlan
    : null;
  const defensePlansByCityId = Object.fromEntries(
    Object.entries(prepared.portfolio.defensePlansByCityId)
      .filter(([, plan]) => !planTargetIsStale(state, prepared.civId, plan)),
  );
  const validPlanIds = new Set([
    ...(primaryPlan ? [primaryPlan.id] : []),
    ...Object.values(defensePlansByCityId).map(plan => plan.id),
  ]);
  const validUnitIds = new Set(
    Object.values(state.units)
      .filter(unit => unit.owner === prepared.civId)
      .map(unit => unit.id),
  );
  const assignmentsByPlanId = Object.fromEntries(
    Object.entries(prepared.assignments.assignmentsByPlanId)
      .filter(([planId]) => validPlanIds.has(planId))
      .map(([planId, unitIds]) => [
        planId,
        unitIds.filter(unitId => validUnitIds.has(unitId)),
      ]),
  );
  // #1116: a demand's sourcePlanIds can name either a real, potentially-stale
  // AIStrategicPlan (checked against validPlanIds below) or a plan-agnostic standing
  // demand recomputed fresh every round (PLAN_AGNOSTIC_DEMAND_SOURCE_IDS and its two
  // per-target prefixes) -- those never go stale and must never be checked against
  // validPlanIds. Before this, any plan-agnostic source missing from this allowlist
  // (worker-infrastructure, observed-armor/-air, remembered-armor/-air) was silently
  // dropped every round; see PLAN_AGNOSTIC_DEMAND_SOURCE_IDS's own doc comment.
  const forceDemands = prepared.forceDemands.flatMap(demand => {
    const sourcePlanIds = demand.sourcePlanIds.filter(sourceId => {
      if (PLAN_AGNOSTIC_DEMAND_SOURCE_IDS.has(sourceId)) return true;
      if (sourceId.startsWith(DEFENSE_OVERFLOW_SOURCE_PREFIX)) {
        const cityId = sourceId.slice(DEFENSE_OVERFLOW_SOURCE_PREFIX.length);
        return state.cities[cityId]?.owner === prepared.civId;
      }
      if (sourceId.startsWith(DOMINATION_THREAT_SOURCE_PREFIX)) return true;
      return validPlanIds.has(sourceId);
    });
    return sourcePlanIds.length > 0 ? [{ ...demand, sourcePlanIds }] : [];
  });
  const portfolio = {
    ...prepared.portfolio,
    primaryPlan: primaryPlan
      ? {
          ...primaryPlan,
          assignedUnitIds: primaryPlan.assignedUnitIds
            .filter(unitId => validUnitIds.has(unitId)),
        }
      : null,
    defensePlansByCityId: Object.fromEntries(
      Object.entries(defensePlansByCityId).map(([cityId, plan]) => [
        cityId,
        {
          ...plan,
          assignedUnitIds: plan.assignedUnitIds
            .filter(unitId => validUnitIds.has(unitId)),
        },
      ]),
    ),
  };
  return {
    ...prepared,
    portfolio,
    assignments: {
      ...prepared.assignments,
      portfolio,
      assignmentsByPlanId,
      recoveryUnitIds: prepared.assignments.recoveryUnitIds
        .filter(unitId => validUnitIds.has(unitId)),
      forceDemands,
    },
    forceDemands,
  };
}

function writePreparedPortfolios(
  state: GameState,
  preparedPlans: readonly PreparedMajorCivPlan[],
): GameState {
  const normalized = normalizeOpponentAIState(state);
  const majorCivs = { ...normalized.opponentAI!.majorCivs };
  const nationalIntentByCiv = { ...normalized.opponentAI!.nationalIntentByCiv };
  for (const prepared of preparedPlans) {
    majorCivs[prepared.civId] = structuredClone(prepared.portfolio);
    nationalIntentByCiv[prepared.civId] = structuredClone(prepared.nationalIntent);
  }
  return {
    ...normalized,
    opponentAI: {
      ...normalized.opponentAI!,
      majorCivs,
      nationalIntentByCiv,
      lastPlannedRound: normalized.turn,
    },
  };
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): Readonly<T> {
  if (!value || typeof value !== 'object') return value;
  const object = value as object;
  if (seen.has(object)) return value;
  seen.add(object);
  for (const child of Object.values(object)) deepFreeze(child, seen);
  return Object.freeze(value);
}

function withMajorPortfolio(
  state: GameState,
  civId: string,
  portfolio: NonNullable<GameState['opponentAI']>['majorCivs'][string],
): GameState {
  return {
    ...state,
    opponentAI: {
      ...state.opponentAI!,
      majorCivs: {
        ...state.opponentAI!.majorCivs,
        [civId]: portfolio,
      },
    },
  };
}

export function processNonHumanMajorRound(
  state: GameState,
  bus: EventBus,
  options: ProcessNonHumanRoundOptions = {},
): ProcessNonHumanRoundResult {
  return withMapTileKeyCache(() => processNonHumanMajorRoundInner(state, bus, options));
}

function processNonHumanMajorRoundInner(
  state: GameState,
  bus: EventBus,
  options: ProcessNonHumanRoundOptions = {},
): ProcessNonHumanRoundResult {
  let liveness = reconcileCivilizationLiveness(state, state);
  emitCivilizationLivenessTransitions(liveness, bus);
  let working = normalizeOpponentAIState(liveness.state);
  if (working.opponentAI!.lastProcessedRound === working.turn) {
    return { state: working, traces: [], planningErrors: [] };
  }

  const stableActorIds = getLivingNonHumanMajorIds(working);
  const actorIds = rotateIdsForRound(stableActorIds, working.turn);
  let refreshed = working;
  for (const civId of stableActorIds) {
    refreshed = refreshMajorCivIntel(refreshed, civId);
  }
  // #1956: the built-in `prepareMajorCivStrategicPlan` is pure and read-only, so cloning and deep-freezing the entire
  // multi-megabyte GameState every round is only needed when a caller injects a custom `prepare` hook.
  const planningSnapshot = options.prepare && stableActorIds.length > 0
    ? deepFreeze(structuredClone(refreshed))
    : refreshed;
  const prepare = options.prepare ?? prepareMajorCivStrategicPlan;
  const preparedPlans: PreparedMajorCivPlan[] = [];
  const planningErrors: ProcessNonHumanRoundResult['planningErrors'] = [];
  for (const civId of stableActorIds) {
    try {
      const prepared = prepare(planningSnapshot, civId);
      if (prepared.civId !== civId) {
        throw new Error(
          `Prepared actor mismatch: expected ${civId}, received ${prepared.civId}`,
        );
      }
      preparedPlans.push(prepared);
    } catch (error) {
      planningErrors.push({
        actorId: civId,
        phase: 'prepare',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const preparedByCiv = new Map(preparedPlans.map(prepared => [prepared.civId, prepared]));
  const traces = preparedPlans.flatMap(prepared => prepared.traces);
  working = writePreparedPortfolios(refreshed, preparedPlans);
  for (const civId of stableActorIds) {
    const knownCities = buildMajorCivKnownCities(working, civId);
    working = assignNetworkIntentsForAI(working, civId, {
      knownCityIds: new Set(knownCities
        .filter(city => city.position !== null)
        .map(city => city.id)),
    });
    working = usePropagandistActionsForAI(working, civId);
  }

  const executePrepared = options.executePrepared ?? processPreparedAITurnInPlace;
  // #1934: one clone for the whole execution pass. `working` still shares objects with the caller's `state` (the
  // intel refresh and portfolio writes above are shallow), so it is copied once here and every civilization's turn
  // then runs in place on that copy, rather than each turn cloning the whole state again. A caller that owns its
  // input needs no copy: nothing reads the objects `working` shares with it after this point.
  if (actorIds.length > 0 && !options.ownsInput) working = structuredClone(working);
  for (const civId of actorIds) {
    const prepared = preparedByCiv.get(civId);
    const civ = working.civilizations[civId];
    const portfolio = working.opponentAI?.majorCivs[civId];
    if (
      !prepared
      || !civ
      || civ.isHuman
      || !getCivilizationLiveness(working, civId).living
      || portfolio?.lastExecutedTurn === working.turn
    ) {
      continue;
    }
    const revalidated = revalidatePreparedPlan(working, prepared);
    // A copy, so a turn that changes its portfolio in place never reaches into the prepared plan it still reads.
    working = withMajorPortfolio(working, civId, structuredClone(revalidated.portfolio));
    // #544 MR5: Rally/Last Stand should be active before this civ's own
    // tactical actions resolve (healing before combat, bracing before
    // incoming attacks); Seize the Moment needs hasActed units, which only
    // exist after the tactical plan below has actually moved/attacked.
    working = processAIGeneralCommand(working, civId, 'pre-tactical', bus);
    working = executePrepared(working, revalidated, bus).state;
    working = processAIGeneralCommand(working, civId, 'post-tactical', bus, {
      deferSeizeSpending: true,
      plannedAttack: (probe, unitId) => {
        const action = plannedSeizeAttack(probe, revalidated, unitId);
        return action === undefined ? undefined : action !== null;
      },
    });
    // Seize's grant is issued after the tactical pass by definition (it needs units that
    // have already acted), so its one extra attack has to be spent here or the charge buys
    // nothing.
    working = processSeizedUnitActions(working, revalidated, bus);
    liveness = reconcileCivilizationLiveness(working, working);
    emitCivilizationLivenessTransitions(liveness, bus);
    working = normalizeOpponentAIState(liveness.state);
    if (!getCivilizationLiveness(working, civId).living) continue;
    const executedPortfolio = working.opponentAI!.majorCivs[civId]
      ?? createEmptyMajorCivPlanPortfolio();
    working = withMajorPortfolio(working, civId, {
      ...executedPortfolio,
      lastExecutedTurn: working.turn,
    });
  }

  working = normalizeOpponentAIState(working);
  return {
    state: {
      ...working,
      opponentAI: {
        ...working.opponentAI!,
        lastPlannedRound: working.turn,
        lastProcessedRound: working.turn,
      },
    },
    traces,
    planningErrors,
  };
}
