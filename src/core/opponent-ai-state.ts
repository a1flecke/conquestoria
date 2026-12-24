import type { GameState } from './types';
import type {
  AIStrategicPlan,
  AITarget,
  MajorCivPlanPortfolio,
  NationalIntent,
  NationalIntentReason,
  NationalIntentState,
} from '@/core/types/ai';
import type { Draft } from '@/kernel/immutability';
import { copyObjectiveTarget, isObjectiveTarget } from '@/systems/ai-objective-target';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';
import { createEmptyOpponentAIState } from '@/systems/empty-opponent-ai-state';

const PLAN_PHASES = new Set<AIStrategicPlan['phase']>([
  'scouting',
  'mobilizing',
  'advancing',
  'attacking',
  'consolidating',
  'withdrawing',
  'complete',
  'abandoned',
]);
const PLAN_REASONS = new Set<AIStrategicPlan['reasonCodes'][number]>([
  'urgent-defense',
  'nearby-opportunity',
  'retaliate-recent-attack',
  'continue-active-war',
  'personality-war',
  'refused-tribute',
  'overmatched-rival',
  'alliance-obligation',
  'critical-resource',
  'no-local-alternative',
  'homeland-secure',
  'recover-damaged-force',
  'modernization-gap',
  'camp-defense',
  'opportunistic-raid',
]);
const STRATEGIC_ROLES = new Set<keyof AIStrategicPlan['requiredRoles']>([
  'capture',
  'frontline',
  'ranged',
  'siege',
  'mobile',
  'air-combat',
  'naval-combat',
  'transport',
  'escort',
  'recon',
  'detection',
  'settlement',
  'worker',
  'resource-expedition',
  'trade',
  'espionage',
]);
const MAX_PLAN_ROLE_REQUIREMENT = 32;
const NATIONAL_INTENTS = new Set<NationalIntent>([
  'expand', 'develop', 'dominate', 'deter', 'recover',
]);
const NATIONAL_INTENT_REASONS = new Set<NationalIntentReason>([
  'intent-initial-selection',
  'intent-shock-recover',
  'intent-shock-resolved',
  'intent-sustained-evidence',
  'intent-hysteresis-retained',
  'intent-personality-bias',
  'intent-domination-pursuit',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSetMember<T>(options: ReadonlySet<T>, value: unknown): value is T {
  const candidates: ReadonlySet<unknown> = options;
  return candidates.has(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isFiniteCoord(value: unknown): value is { q: number; r: number } {
  if (!value || typeof value !== 'object') return false;
  const coord = value as { q?: unknown; r?: unknown };
  return Number.isFinite(coord.q) && Number.isFinite(coord.r);
}

function isIndependentThreatId(threatId: unknown): threatId is string {
  if (typeof threatId !== 'string') return false;
  return (
    threatId.startsWith('barbarian:')
    || threatId.startsWith('pirate:')
    || threatId.startsWith('beast:')
  ) && Boolean(threatId.split(':')[1]);
}

function isTarget(value: unknown): value is AITarget {
  if (!value || typeof value !== 'object') return false;
  const target = value as Record<string, unknown>;
  if (target.kind === 'resource') {
    return typeof target.resource === 'string' && isFiniteCoord(target.position);
  }
  if (target.kind === 'region') {
    return typeof target.id === 'string' && isFiniteCoord(target.anchor);
  }
  return (
    (target.kind === 'city' || target.kind === 'unit' || target.kind === 'camp')
    && typeof target.id === 'string'
    && isFiniteCoord(target.lastKnownPosition)
  );
}

function normalizePlan(
  state: GameState,
  actorId: string,
  plan: unknown,
): Draft<AIStrategicPlan> | null {
  if (
    !isRecord(plan)
    || typeof plan.id !== 'string'
    || plan.id.length === 0
    || plan.actorId !== actorId
    || !isTarget(plan.target)
    || !isSetMember(PLAN_PHASES, plan.phase)
    || typeof plan.theaterId !== 'string'
    || !isFiniteNumber(plan.createdTurn)
    || !isFiniteNumber(plan.reconsiderAfterTurn)
    || !isFiniteNumber(plan.expiresAfterTurn)
    || !isFiniteNumber(plan.lastProgressTurn)
  ) {
    return null;
  }
  // #2299: a saved pair of objective and target that no plan can hold is dropped like any other malformed plan.
  const aim = { objective: plan.objective, target: plan.target };
  if (!isObjectiveTarget(aim)) return null;

  const requiredRoles: Draft<AIStrategicPlan['requiredRoles']> = {};
  if (isRecord(plan.requiredRoles)) {
    for (const [role, count] of Object.entries(plan.requiredRoles)) {
      if (isSetMember(STRATEGIC_ROLES, role) && isFiniteNumber(count) && count > 0) {
        requiredRoles[role] = Math.min(
          MAX_PLAN_ROLE_REQUIREMENT,
          Math.floor(count),
        );
      }
    }
  }
  const supportRoles: Draft<NonNullable<AIStrategicPlan['supportRoles']>> = {};
  if (isRecord(plan.supportRoles)) {
    for (const [role, count] of Object.entries(plan.supportRoles)) {
      if (isSetMember(STRATEGIC_ROLES, role) && isFiniteNumber(count) && count > 0) {
        supportRoles[role] = Math.min(MAX_PLAN_ROLE_REQUIREMENT, Math.floor(count));
      }
    }
  }

  return {
    id: plan.id,
    actorId,
    ...copyObjectiveTarget(aim),
    theaterId: plan.theaterId,
    phase: plan.phase,
    reasonCodes: Array.isArray(plan.reasonCodes)
      ? plan.reasonCodes.filter(reason => isSetMember(PLAN_REASONS, reason))
      : [],
    commitment: Math.max(0, Math.min(1, isFiniteNumber(plan.commitment) ? plan.commitment : 0)),
    createdTurn: Math.max(0, Math.floor(plan.createdTurn)),
    reconsiderAfterTurn: Math.max(0, Math.floor(plan.reconsiderAfterTurn)),
    expiresAfterTurn: Math.max(0, Math.floor(plan.expiresAfterTurn)),
    lastProgressTurn: Math.max(0, Math.floor(plan.lastProgressTurn)),
    requiredRoles,
    ...(Object.keys(supportRoles).length > 0 ? { supportRoles } : {}),
    assignedUnitIds: Array.isArray(plan.assignedUnitIds)
      ? [...new Set(plan.assignedUnitIds.filter(unitId =>
          typeof unitId === 'string'
          && (
            state.units[unitId]?.owner === actorId
            || state.barbarianCamps[actorId]
              && state.units[unitId]?.owner === 'barbarian'
              && state.opponentAI?.barbarianHomeCampByUnitId?.[unitId] === actorId
          )))]
      : [],
    ...(isFiniteCoord(plan.rallyPoint) ? { rallyPoint: { ...plan.rallyPoint } } : { rallyPoint: undefined }),
  };
}

// #1086: malformed/unrecognized entries are dropped (returns null), not replaced with a
// synthetic "fresh" state -- prepareMajorCivStrategicPlan's own `?? null` fallback already
// triggers the evaluator's first-selection path identically to a never-before-tracked civ,
// so there is no need for a second "initial state" concept here.
function normalizeNationalIntentState(
  intent: unknown,
): Draft<NationalIntentState> | null {
  if (
    !isRecord(intent)
    || !isSetMember(NATIONAL_INTENTS, intent.current)
    || (intent.previous !== null && !isSetMember(NATIONAL_INTENTS, intent.previous))
    || !isFiniteNumber(intent.selectedTurn)
    || !isFiniteNumber(intent.reconsiderAfterTurn)
  ) {
    return null;
  }
  return {
    current: intent.current,
    previous: intent.previous,
    selectedTurn: Math.max(0, Math.floor(intent.selectedTurn)),
    reconsiderAfterTurn: Math.max(0, Math.floor(intent.reconsiderAfterTurn)),
    shockActive: Boolean(intent.shockActive),
    shockFreeStreak: isFiniteNumber(intent.shockFreeStreak)
      ? Math.max(0, Math.floor(intent.shockFreeStreak))
      : 0,
    reasonCodes: Array.isArray(intent.reasonCodes)
      ? intent.reasonCodes.filter(reason => isSetMember(NATIONAL_INTENT_REASONS, reason))
      : [],
  };
}

function normalizePortfolio(
  state: GameState,
  actorId: string,
  value: unknown,
): Draft<MajorCivPlanPortfolio> {
  const portfolio = value && typeof value === 'object'
    ? value as Partial<MajorCivPlanPortfolio>
    : {};
  const defensePlansByCityId: Record<string, Draft<AIStrategicPlan<'defend'>>> = {};
  for (const [cityId, planValue] of Object.entries(portfolio.defensePlansByCityId ?? {})) {
    if (state.cities[cityId]?.owner !== actorId) continue;
    const plan = normalizePlan(state, actorId, planValue);
    if (
      plan?.objective === 'defend'
      && plan.target.kind === 'city'
      && plan.target.id === cityId
    ) {
      defensePlansByCityId[cityId] = plan;
    }
  }
  const normalizedPrimary = normalizePlan(state, actorId, portfolio.primaryPlan);
  const effectivePrimary = normalizedPrimary?.objective === 'defend' ? null : normalizedPrimary;
  const seenPlanIds = new Set<string>(effectivePrimary ? [effectivePrimary.id] : []);
  const secondaryPlans: Draft<AIStrategicPlan>[] = [];
  if (Array.isArray(portfolio.secondaryPlans)) {
    for (const entry of portfolio.secondaryPlans) {
      if (secondaryPlans.length >= 2) break;
      const plan = normalizePlan(state, actorId, entry);
      if (!plan || plan.objective === 'defend' || seenPlanIds.has(plan.id)) continue;
      seenPlanIds.add(plan.id);
      secondaryPlans.push(plan);
    }
  }

  const upgradeRoutesByUnitId: Draft<MajorCivPlanPortfolio['upgradeRoutesByUnitId']> = {};
  for (const [unitId, route] of Object.entries(portfolio.upgradeRoutesByUnitId ?? {})) {
    if (!isRecord(route) || typeof route.cityId !== 'string') continue;
    const city = state.cities[route.cityId];
    if (
      state.units[unitId]?.owner === actorId
      && city?.owner === actorId
      && Number.isFinite(route.createdTurn)
    ) {
      upgradeRoutesByUnitId[unitId] = {
        cityId: String(route.cityId),
        createdTurn: Math.max(0, Math.floor(Number(route.createdTurn))),
      };
    }
  }

  return {
    primaryPlan: effectivePrimary,
    ...(secondaryPlans.length > 0 ? { secondaryPlans } : {}),
    defensePlansByCityId,
    upgradeRoutesByUnitId,
    modernizationDemand: Math.max(
      0,
      Math.min(100, Number.isFinite(portfolio.modernizationDemand) ? portfolio.modernizationDemand! : 0),
    ),
    researchTargetTechId: typeof portfolio.researchTargetTechId === 'string'
      ? portfolio.researchTargetTechId
      : null,
    lastPlannedTurn: Number.isFinite(portfolio.lastPlannedTurn)
      ? Math.max(-1, Math.floor(portfolio.lastPlannedTurn!))
      : -1,
    lastExecutedTurn: Number.isFinite(portfolio.lastExecutedTurn)
      ? Math.max(-1, Math.floor(portfolio.lastExecutedTurn!))
      : -1,
  };
}

export function normalizeOpponentAIState(state: GameState): GameState {
  // Missing and unsupported versions still need the per-human defaults below.
  const source = state.opponentAI?.version === 1 ? state.opponentAI : createEmptyOpponentAIState();

  const opponentAI = createEmptyOpponentAIState();
  opponentAI.migrationGraceRoundsRemaining = Math.min(
    2,
    Math.max(
      0,
      Number.isFinite(source.migrationGraceRoundsRemaining)
        ? Math.floor(source.migrationGraceRoundsRemaining)
        : 0,
    ),
  );
  opponentAI.lastPlannedRound = Number.isFinite(source.lastPlannedRound)
    ? source.lastPlannedRound
    : null;
  opponentAI.lastProcessedRound = Number.isFinite(source.lastProcessedRound)
    ? source.lastProcessedRound
    : null;
  opponentAI.lastFinalizedRound = Number.isFinite(source.lastFinalizedRound)
    ? source.lastFinalizedRound
    : null;

  for (const [actorId, value] of Object.entries(source.majorCivs ?? {})) {
    const civ = state.civilizations[actorId];
    if (!civ || civ.isHuman || !getCivilizationLiveness(state, actorId).living) continue;
    opponentAI.majorCivs[actorId] = normalizePortfolio(state, actorId, value);
  }

  // #1086: same population/filter as majorCivs (living, non-human majors) -- national
  // intent is scoped to exactly the same actors a plan portfolio exists for. Entries are
  // only normalized if already present; a civ with none yet is left absent, matching
  // majorCivs' own "no entry until first prepared" convention.
  for (const [actorId, value] of Object.entries(source.nationalIntentByCiv ?? {})) {
    const civ = state.civilizations[actorId];
    if (!civ || civ.isHuman || !getCivilizationLiveness(state, actorId).living) continue;
    const intent = normalizeNationalIntentState(value);
    if (intent) opponentAI.nationalIntentByCiv[actorId] = intent;
  }

  for (const [campId, value] of Object.entries(source.barbarianCamps ?? {})) {
    if (!state.barbarianCamps[campId]) continue;
    const plan = normalizePlan(state, campId, value);
    if (plan) opponentAI.barbarianCamps[campId] = plan;
  }

  for (const [unitId, campId] of Object.entries(source.barbarianHomeCampByUnitId ?? {})) {
    if (state.units[unitId]?.owner === 'barbarian' && state.barbarianCamps[campId]) {
      opponentAI.barbarianHomeCampByUnitId[unitId] = campId;
    }
  }

  for (const [minorId, value] of Object.entries(source.minorCivs ?? {})) {
    if (!state.minorCivs[minorId] || state.minorCivs[minorId].isDestroyed) continue;
    const plan = normalizePlan(state, minorId, value);
    if (plan) opponentAI.minorCivs[minorId] = plan;
  }

  const livingHumanIds = Object.values(state.civilizations)
    .filter(civ => civ.isHuman && getCivilizationLiveness(state, civ.id).living)
    .map(civ => civ.id)
    .sort();
  const savedPressure: unknown = source.pressureByCiv;
  const pressureByCiv = isRecord(savedPressure) ? savedPressure : {};
  // Pre-#526 saves used the pressureByHuman key.
  const legacyPressure = 'pressureByHuman' in source && isRecord(source.pressureByHuman)
    ? source.pressureByHuman
    : {};
  for (const humanId of livingHumanIds) {
    const savedLedger = pressureByCiv[humanId] ?? legacyPressure[humanId];
    const ledger = isRecord(savedLedger) ? savedLedger : {};
    const warnings = isRecord(ledger.lastWarningTurnByKey) ? ledger.lastWarningTurnByKey : {};
    opponentAI.pressureByCiv[humanId] = {
      activeIndependentThreatIds: Array.isArray(ledger.activeIndependentThreatIds)
        ? [...new Set(ledger.activeIndependentThreatIds.filter(isIndependentThreatId))].sort()
        : [],
      recoveryUntilTurn: isFiniteNumber(ledger.recoveryUntilTurn)
        ? Math.max(0, Math.floor(ledger.recoveryUntilTurn))
        : 0,
      lastResolvedThreatTurn: isFiniteNumber(ledger.lastResolvedThreatTurn)
        ? Math.max(0, Math.floor(ledger.lastResolvedThreatTurn))
        : null,
      lastWarningTurnByKey: Object.fromEntries(
        Object.entries(warnings)
          .filter((entry): entry is [string, number] => isFiniteNumber(entry[1]))
          .map(([key, turn]) => [key, Math.max(0, Math.floor(turn))]),
      ),
      lastStrategicAudioTurn: isFiniteNumber(ledger.lastStrategicAudioTurn)
        ? Math.max(0, Math.floor(ledger.lastStrategicAudioTurn))
        : null,
    };
  }

  return { ...state, opponentAI };
}
