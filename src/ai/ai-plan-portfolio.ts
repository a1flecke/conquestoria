import type { HexCoord } from '@/core/types/hex';
import type { Draft } from '@/core/types/immutability';
import type {
  AIPlanReason,
  AIStrategicObjective,
  AIStrategicPlan,
  AIStrategicRole,
  AITarget,
  MajorCivPlanPortfolio,
} from '@/core/types/ai';
import { hexKey } from '@/systems/hex-utils';
import type { CivilizationEra, WorldAge } from '@/systems/era-types';
import { targetStableKey } from './ai-objective-scoring';
import { createEmptyMajorCivPlanPortfolio } from '@/systems/empty-opponent-ai-state';

export interface AIPlanCandidate {
  objective: AIStrategicObjective;
  target: AITarget;
  theaterId: string;
  score: number;
  reasonCodes: AIPlanReason[];
  requiredRoles: Partial<Record<AIStrategicRole, number>>;
  supportRoles?: Partial<Record<AIStrategicRole, number>>;
  commitment: number;
  targetValid: boolean;
  reasonValid: boolean;
  expectedLossRatio: number;
  progress: boolean;
}

export interface AICityThreat {
  cityId: string;
  position: HexCoord;
  theaterId?: string;
  travelTurns: number;
  alreadyAttackedTerritory: boolean;
  captureRisk: number;
  hostileStrength: number;
  isCapital: boolean;
  isLastCity: boolean;
  threatStillValid: boolean;
  consecutiveBeyondSixPhases?: number;
}

export interface AIModernizationFactors {
  bestTrainableStrength: number;
  deployedStrength: number;
  /** The acting civilization's own era. Never World Age (`state.era`). */
  actorEra: CivilizationEra;
  /** Global campaign progression. Never a civilization's own era. */
  globalEra: WorldAge;
  knownRivalMaxStrength: number;
  obsoleteUnitShare: number;
  treasuryCanAct: boolean;
}

export interface AIPortfolioContext {
  actorId: string;
  turn: number;
  actorEliminated: boolean;
  portfolio: MajorCivPlanPortfolio;
  candidates: readonly AIPlanCandidate[];
  cityThreats: readonly AICityThreat[];
  /**
   * #1088: cities this civ currently owns (id set), so `currentPlanIsValid` can tell a
   * `consolidating` capture plan's target is still held without needing a matching
   * opportunity `AIPlanCandidate` -- `objectiveCandidates()` never emits a `capture`
   * candidate for a city the civ already owns (correctly -- that's not an opportunity),
   * which is exactly why a consolidating plan could never be retained past the single
   * round it entered that phase. See
   * `docs/superpowers/specs/2026-09-18-issue-1088-military-operations-competence-design.md`
   * for the full trace.
   */
  ownedCityIds: ReadonlySet<string>;
  modernization: AIModernizationFactors;
}

export interface AIPortfolioRefreshResult {
  portfolio: MajorCivPlanPortfolio;
  unplannedDefenseCityIds: string[];
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.max(minimum, Math.min(maximum, value));
}

export function createEmptyMajorCivPortfolio(): Draft<MajorCivPlanPortfolio> {
  return createEmptyMajorCivPlanPortfolio();
}

function planMatchesCandidate(
  plan: AIStrategicPlan,
  candidate: AIPlanCandidate,
): boolean {
  return plan.objective === candidate.objective
    && targetStableKey(plan.target) === targetStableKey(candidate.target);
}

/** This round's candidate for a plan the portfolio holds, if it still has one. */
export function findPlanCandidate(
  plan: AIStrategicPlan,
  candidates: readonly AIPlanCandidate[],
): AIPlanCandidate | undefined {
  return candidates.find(candidate => planMatchesCandidate(plan, candidate));
}

/**
 * How far a challenger must outscore the primary plan to displace it: a small gap (fog noise, a minor reveal) must not
 * evict a committed plan, a large one must.
 */
export function primaryPlanSwitchingBonus(plan: Pick<AIStrategicPlan, 'commitment'>): number {
  return 10 + 20 * clamp(plan.commitment, 0, 1);
}

function deterministicPlanId(
  actorId: string,
  objective: AIStrategicObjective,
  target: AITarget,
  createdTurn: number,
): string {
  return `ai-plan:${actorId}:${objective}:${targetStableKey(target)}:${createdTurn}`;
}

function normalizedTheater(theaterId: string | undefined, anchor: HexCoord): string {
  const trimmed = theaterId?.trim();
  return trimmed ? trimmed : `local:${hexKey(anchor)}`;
}

function targetAnchor(target: AITarget): HexCoord {
  switch (target.kind) {
    case 'city':
    case 'unit':
    case 'camp':
      return target.lastKnownPosition;
    case 'resource':
      return target.position;
    case 'region':
      return target.anchor;
  }
}

function createPlan(
  context: Pick<AIPortfolioContext, 'actorId' | 'turn'>,
  candidate: AIPlanCandidate,
): AIStrategicPlan {
  return {
    id: deterministicPlanId(
      context.actorId,
      candidate.objective,
      candidate.target,
      context.turn,
    ),
    actorId: context.actorId,
    objective: candidate.objective,
    target: structuredClone(candidate.target),
    theaterId: normalizedTheater(candidate.theaterId, targetAnchor(candidate.target)),
    phase: 'mobilizing',
    reasonCodes: [...candidate.reasonCodes],
    commitment: clamp(candidate.commitment, 0, 1),
    createdTurn: context.turn,
    reconsiderAfterTurn: context.turn + 3,
    expiresAfterTurn: context.turn + 12,
    lastProgressTurn: context.turn,
    requiredRoles: { ...candidate.requiredRoles },
    ...(candidate.supportRoles ? { supportRoles: { ...candidate.supportRoles } } : {}),
    assignedUnitIds: [],
  };
}

/**
 * #1088: a `consolidating` plan is no longer chasing an opportunity -- it already
 * captured its target and is holding/healing/garrisoning it -- so requiring a live
 * matching `AIPlanCandidate` (the normal retention rule below) is the wrong question to
 * ask of it. `objectiveCandidates()` structurally never emits a `capture` candidate for
 * a city the civ already owns, so without this exemption a consolidating plan was
 * discarded the very next planning round, every time, regardless of any real threat.
 */
function isConsolidatingAndStillOwned(
  context: Pick<AIPortfolioContext, 'ownedCityIds'>,
  plan: AIStrategicPlan,
): boolean {
  return plan.phase === 'consolidating'
    && plan.target.kind === 'city'
    && context.ownedCityIds.has(plan.target.id);
}

function currentPlanIsValid(
  context: Pick<AIPortfolioContext, 'ownedCityIds'>,
  plan: AIStrategicPlan,
  candidate: AIPlanCandidate | undefined,
  turn: number,
): boolean {
  const exempt = isConsolidatingAndStillOwned(context, plan);
  if (!exempt && (!candidate?.targetValid || !candidate.reasonValid)) return false;
  if (candidate && candidate.expectedLossRatio > 1.5) return false;
  // #1934: stalled means no progress for a whole reconsideration window, not none before the reconsideration turn.
  // Preparation runs before the round's moves, so progress is at most last round's: the old test dropped every plan
  // at `reconsiderAfterTurn`, and a capture force was sent back to mobilizing every three rounds mid-march.
  const window = plan.reconsiderAfterTurn - plan.createdTurn;
  const progressedWithinWindow = plan.lastProgressTurn > turn - window;
  // Expiry frees a plan that never finishes, not one still progressing toward its target: lh-hotseat-medium's siege of
  // a last city expired the round its force killed the defender, and the fresh pick left the empty city standing. A
  // consolidating plan has taken its target, so it expires on time.
  if (turn > plan.expiresAfterTurn && (exempt || !progressedWithinWindow)) return false;
  const stalledPastReconsideration = turn >= plan.reconsiderAfterTurn
    && !(candidate?.progress ?? exempt)
    && !progressedWithinWindow;
  return !stalledPastReconsideration;
}

function selectPrimaryPlan(context: AIPortfolioContext): AIStrategicPlan | null {
  const ranked = [...context.candidates]
    .filter(candidate =>
      candidate.targetValid
      && candidate.reasonValid
      && candidate.expectedLossRatio <= 1.5)
    .sort((left, right) =>
      right.score - left.score
      || targetStableKey(left.target).localeCompare(targetStableKey(right.target)));
  const best = ranked[0];
  const current = context.portfolio.primaryPlan;
  const currentCandidate = current
    ? findPlanCandidate(current, context.candidates)
    : undefined;

  if (current && currentPlanIsValid(context, current, currentCandidate, context.turn)) {
    const switchingBonus = primaryPlanSwitchingBonus(current);
    // #1088: a consolidating plan has no opportunity score to compare against `best`
    // (it isn't chasing one) -- without this, the plain switching-bonus math below
    // always favored ANY scored candidate over a scoreless retained plan, silently
    // discarding a just-succeeded consolidation the instant any other opportunity
    // existed, which defeated the currentPlanIsValid exemption above entirely.
    if (
      isConsolidatingAndStillOwned(context, current)
      || !best
      || (currentCandidate?.score ?? Number.NEGATIVE_INFINITY) + switchingBonus >= best.score
    ) {
      return {
        ...current,
        // A matching candidate is regenerated fresh every round from live state
        // (crisisDispatchPlanCandidates snapshots a MOVING unit's current position
        // each time), so a retained plan must adopt its target/theaterId too --
        // otherwise a repel plan against a moving unit keeps its plan-creation-time
        // lastKnownPosition forever while the real unit walks away, eventually
        // failing targetWasPerceived once the actor's fog forgets the stale tile.
        target: currentCandidate ? structuredClone(currentCandidate.target) : current.target,
        theaterId: currentCandidate
          ? normalizedTheater(currentCandidate.theaterId, targetAnchor(currentCandidate.target))
          : current.theaterId,
        lastProgressTurn: currentCandidate?.progress ? context.turn : current.lastProgressTurn,
        // #1934: kept past its expiry only because it is still progressing (`currentPlanIsValid`), so renewed for
        // another span from now: reconsidered this round, it is not a plan that outlived its expiry.
        expiresAfterTurn: context.turn > current.expiresAfterTurn
          ? context.turn + (current.expiresAfterTurn - current.createdTurn)
          : current.expiresAfterTurn,
        commitment: clamp(current.commitment, 0, 1),
        reasonCodes: currentCandidate ? [...currentCandidate.reasonCodes] : [...current.reasonCodes],
        requiredRoles: currentCandidate
          ? { ...currentCandidate.requiredRoles }
          : { ...current.requiredRoles },
        // Optional support is live target assessment, not a commitment made at
        // plan creation. A matching candidate that no longer asks for it must
        // clear the saved request; otherwise a weakened city keeps consuming
        // siege production and assignments forever.
        ...(currentCandidate
          ? (currentCandidate.supportRoles
            ? { supportRoles: { ...currentCandidate.supportRoles } }
            : { supportRoles: undefined })
          : (current.supportRoles ? { supportRoles: { ...current.supportRoles } } : {})),
      };
    }
  }

  return best ? createPlan(context, best) : null;
}

function createDefensePlan(
  context: AIPortfolioContext,
  threat: AICityThreat,
): AIStrategicPlan {
  const target: AITarget = {
    kind: 'city',
    id: threat.cityId,
    lastKnownPosition: { ...threat.position },
  };
  return {
    id: deterministicPlanId(context.actorId, 'defend', target, context.turn),
    actorId: context.actorId,
    objective: 'defend',
    target,
    theaterId: normalizedTheater(threat.theaterId, threat.position),
    phase: 'mobilizing',
    reasonCodes: ['urgent-defense'],
    commitment: 1,
    createdTurn: context.turn,
    reconsiderAfterTurn: context.turn + 1,
    expiresAfterTurn: context.turn + 6,
    lastProgressTurn: context.turn,
    rallyPoint: { ...threat.position },
    requiredRoles: { frontline: 1, ranged: 1 },
    assignedUnitIds: [],
  };
}

function rankUrgentThreats(threats: readonly AICityThreat[]): AICityThreat[] {
  const unique = new Map<string, AICityThreat>();
  for (const threat of threats) {
    const existing = unique.get(threat.cityId);
    if (
      !existing
      || threat.alreadyAttackedTerritory && !existing.alreadyAttackedTerritory
      || threat.captureRisk > existing.captureRisk
    ) {
      unique.set(threat.cityId, threat);
    }
  }
  return [...unique.values()]
    .filter(threat =>
      threat.threatStillValid
      && (threat.alreadyAttackedTerritory || threat.travelTurns <= 3))
    .sort((left, right) =>
      Number(right.alreadyAttackedTerritory) - Number(left.alreadyAttackedTerritory)
      || right.captureRisk - left.captureRisk
      || Number(right.isCapital || right.isLastCity) - Number(left.isCapital || left.isLastCity)
      || right.hostileStrength - left.hostileStrength
      || left.cityId.localeCompare(right.cityId));
}

function rankRetainedThreats(
  context: AIPortfolioContext,
  urgentCityIds: ReadonlySet<string>,
): AICityThreat[] {
  return [...context.cityThreats]
    .filter(threat => {
      const existing = context.portfolio.defensePlansByCityId[threat.cityId];
      if (urgentCityIds.has(threat.cityId) || !existing || !threat.threatStillValid) {
        return false;
      }
      if (threat.travelTurns <= 6) return true;
      if (threat.consecutiveBeyondSixPhases !== undefined) {
        return threat.consecutiveBeyondSixPhases < 2;
      }
      return context.turn - existing.lastProgressTurn < 2;
    })
    .sort((left, right) =>
      left.travelTurns - right.travelTurns
      || right.captureRisk - left.captureRisk
      || left.cityId.localeCompare(right.cityId));
}

export function calculateModernizationDemand(
  factors: AIModernizationFactors,
): number {
  const trainable = Math.max(0, factors.bestTrainableStrength);
  const deployed = Math.max(0, factors.deployedStrength);
  const roleGap = trainable > 0 ? Math.max(0, trainable - deployed) / trainable : 0;
  const eraGap = Math.max(0, factors.globalEra - factors.actorEra) / Math.max(1, factors.globalEra);
  const rivalGap = factors.knownRivalMaxStrength > 0
    ? Math.max(0, factors.knownRivalMaxStrength - deployed) / factors.knownRivalMaxStrength
    : 0;
  const obsoleteShare = clamp(factors.obsoleteUnitShare, 0, 1);
  const raw = roleGap * 35 + eraGap * 20 + rivalGap * 25 + obsoleteShare * 20;
  return Math.round(clamp(raw * (factors.treasuryCanAct ? 1 : 0.8), 0, 100));
}

export function refreshMajorCivPortfolio(
  context: AIPortfolioContext,
): AIPortfolioRefreshResult {
  if (context.actorEliminated) {
    return {
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        lastPlannedTurn: context.turn,
      },
      unplannedDefenseCityIds: [],
    };
  }

  const urgentThreats = rankUrgentThreats(context.cityThreats);
  const urgentCityIds = new Set(urgentThreats.map(threat => threat.cityId));
  const retainedThreats = rankRetainedThreats(context, urgentCityIds);
  // shortlist-cut: membership: the threats left out are the ones without a plan
  const plannedThreats = [...urgentThreats, ...retainedThreats].slice(0, 4);
  const defensePlansByCityId = Object.fromEntries(plannedThreats.map(threat => {
    const existing = context.portfolio.defensePlansByCityId[threat.cityId];
    const retainExisting = existing && context.turn <= existing.expiresAfterTurn;
    return [
      threat.cityId,
      retainExisting
        ? {
            ...existing,
            lastProgressTurn: threat.travelTurns <= 6
              ? context.turn
              : existing.lastProgressTurn,
            target: structuredClone(existing.target),
            reasonCodes: [...existing.reasonCodes],
            requiredRoles: { ...existing.requiredRoles },
            ...(existing.supportRoles ? { supportRoles: { ...existing.supportRoles } } : {}),
            assignedUnitIds: [...existing.assignedUnitIds],
          }
        : createDefensePlan(context, threat),
    ];
  }));

  return {
    portfolio: {
      ...context.portfolio,
      primaryPlan: selectPrimaryPlan(context),
      defensePlansByCityId,
      upgradeRoutesByUnitId: { ...context.portfolio.upgradeRoutesByUnitId },
      modernizationDemand: calculateModernizationDemand(context.modernization),
      lastPlannedTurn: context.turn,
    },
    unplannedDefenseCityIds: urgentThreats
      .filter(threat => !plannedThreats.some(planned => planned.cityId === threat.cityId))
      .map(threat => threat.cityId),
  };
}
