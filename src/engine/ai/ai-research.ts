import type {
  GameState,
  PersonalityTraits,
  ResourceType,
  Tech,
  TechState,
} from '@/core/types';
import { TECH_TREE } from '@/domain/research';
import {
  civHasCoastalCity,
  simulateResearchQueueTiming,
  wouldDiscardResearchOverflow,
} from '@/domain/cities';
import { dispatchEngineSelectTech } from '@/engine/commands';
import { BUILDINGS, buildTechUnlockIndex, getTrainableUnit, type TechUnlockIndex } from '@/domain/production';
import { calculateCivResearchOutput } from '@/systems/research-output-system';
import { getCivAvailableResources, getCivHappinessFromResources } from '@/domain/resources';
import { getUnrestPressureBreakdown } from '@/systems/faction-pressure';
import { UNREST_RELIEF_SOURCES } from '@/systems/faction-relief';
import { UNREST_TRIGGER_PRESSURE, createUnrestEvaluationContext } from '@/systems/faction-unrest-model';

import type { AIStrategicRole } from '@/core/types/ai';
import { techBlockedRoles } from './ai-blocked-needs';
import type { AIForceDemand } from './ai-unit-assignment';
import type { PreparedMajorCivPlan } from './ai-prepared-turn';
import { evaluateAITechCapabilities, type AITechCapabilities } from './ai-tech-evaluation';
import { directTowardVictory, techServesVictoryPath, type VictoryPath } from './ai-victory-director';
import { weightTechChoice } from './ai-personality';
import { NATIONAL_INTENT_POSTURE, type NationalIntentPosture } from './ai-national-intent-posture';
import { clamp } from '@/kernel/compare';
import { requireMajorCiv } from '@/domain/civs';

export interface AIResearchPlanningContext {
  techState: TechState;
  personality: PersonalityTraits;
  /** #1087: national-intent posture (#1086) -- required, mirrors ai-production.ts's precedent. */
  posture: NationalIntentPosture;
  modernizationDemand: number;
  forceDemands: readonly AIForceDemand[];
  coastalEmpire: boolean;
  availableResources: ReadonlySet<ResourceType>;
  sciencePerTurn: number;
  /**
   * #1479 follow-up: technologies to rank as if they were already completed, without touching `techState`.
   * The overflow guard is the only caller — it asks "what is the best successor to the technology that finishes
   * this round?", a question the plain frontier (every prerequisite completed *already*) cannot answer once the
   * only remaining selectable technology is the one it just started. Nothing is granted: the returned id is only
   * ever passed to the canonical `enqueueResearch`, which re-validates queueability against the real state.
   */
  assumeCompletedTechIds?: readonly string[];
  /**
   * City ids scoped to the relief building that can address their current
   * pressure. Identities, rather than counts, keep a future multi-building
   * unlock's bonus correct when its affected cities overlap.
   */
  pressuredReliefCityIdsByBuildingId?: Readonly<Record<string, readonly string[]>>;
  /** Compatibility for isolated planning callers; live AI supplies per-source counts. */
  pressuredReliefCityCount?: number;
  /**
   * #1127: how many of the civ's cities have zero science-yielding buildings.
   * Drives `scienceStarvationTechBonus`. Defaults to 0 (no bonus) for isolated
   * planning callers that don't supply it.
   */
  scienceDeficientCityCount?: number;
  techs?: readonly Tech[];
  /** Whose units count as buildable when looking for needs only research can answer; omitted for a generic civ. */
  civType?: string;
  /** Which victory the civ steers for (#2309); omitted for a generic civ. */
  victoryPath?: VictoryPath | null;
}

export interface AIResearchScoreComponents {
  modernizationFit: number;
  activePlanFit: number;
  economicSupport: number;
  /** #1316: bounded value of the tech's own bespoke-system effects (spy slots, crisis, roads, maturity, ...). */
  bespokeEffectValue: number;
  personalityTrackWeight: number;
  eraProgress: number;
  unlockBreadth: number;
  estimatedResearchTurns: number;
  resourceMismatchPenalty: number;
  situationalityPenalty: number;
  unrestReliefTechBonus: number;
  scienceStarvationTechBonus: number;
  blockedNeedTechBonus: number;
  /** #2309: a step on the way to the victory this civilization steers for. */
  victoryPathTechBonus: number;
}

// #919 MR2: pull toward a tech unlocking any UNREST_RELIEF_SOURCES building when the
// empire is actually pressured. Generic — keyed off the relief-source table, not a
// tech id. Scales with how many cities are pressured (a mildly-strained empire gets a
// nudge; a wide empire with every city near revolt genuinely beelines the counter),
// capped so it never wholly eclipses the rest of the research model. Applied to both
// the preliminary search cut (so the tech survives the top-24 slice) and the final
// score (so it then wins the ranking).
const UNREST_RELIEF_TECH_AI_BASE_BONUS = 6;
const UNREST_RELIEF_TECH_AI_PER_PRESSURED_CITY = 1.5;
const UNREST_RELIEF_TECH_AI_BONUS_CAP = 18;
const UNREST_RELIEF_PRESSURED_CITY_GATE = 2;
function unrestReliefTechBonus(
  tech: Tech,
  cityIdsByBuildingId: Readonly<Record<string, readonly string[]>>,
): number {
  const unlocked = new Set(tech.unlocksBuildings ?? []);
  const pressuredReliefCityCount = new Set(UNREST_RELIEF_SOURCES
    .filter(source => (source.buildingId !== undefined && unlocked.has(source.buildingId))
      || source.researchUnlockTechId === tech.id)
    .flatMap(source => cityIdsByBuildingId[source.id] ?? [])).size;
  if (pressuredReliefCityCount < UNREST_RELIEF_PRESSURED_CITY_GATE) return 0;
  return Math.min(
    UNREST_RELIEF_TECH_AI_BONUS_CAP,
    UNREST_RELIEF_TECH_AI_BASE_BONUS
      + UNREST_RELIEF_TECH_AI_PER_PRESSURED_CITY * pressuredReliefCityCount,
  );
}

// #1127: pull toward a tech that unlocks a science-yielding building when the empire
// is actually science-starved (zero science buildings in one or more cities). Root
// cause: `economicSupport`'s flat linear formula gives a science-only tech (e.g.
// `writing` -> `library`) a preliminary score far below unit-unlocking siblings, so it
// is pruned by the top-24 preliminary cut before final scoring ever runs -- a civ can
// go 130+ rounds never researching it. Mirrors `unrestReliefTechBonus`'s shape and
// magnitude exactly (same base/per-unit/cap): reuses `capabilities.buildingYieldValue`
// (already computed at both call sites) instead of re-deriving unlocked buildings, so
// it automatically covers any future science-building tech, not just `writing`.
// Gate is 1 city, not 2 like unrest -- a 1-city civ (common early game, and exactly
// the stuck case observed) can never reach a 2-city gate. Applied to both the
// preliminary search cut and the final score, same as unrest.
const SCIENCE_STARVATION_TECH_AI_BASE_BONUS = 6;
const SCIENCE_STARVATION_TECH_AI_PER_CITY = 1.5;
const SCIENCE_STARVATION_TECH_AI_BONUS_CAP = 18;
const SCIENCE_STARVATION_CITY_GATE = 1;
function scienceStarvationTechBonus(
  capabilities: AITechCapabilities,
  scienceDeficientCityCount: number,
): number {
  if ((capabilities.buildingYieldValue.science ?? 0) <= 0) return 0;
  if (scienceDeficientCityCount < SCIENCE_STARVATION_CITY_GATE) return 0;
  return Math.min(
    SCIENCE_STARVATION_TECH_AI_BONUS_CAP,
    SCIENCE_STARVATION_TECH_AI_BASE_BONUS
      + SCIENCE_STARVATION_TECH_AI_PER_CITY * scienceDeficientCityCount,
  );
}

/**
 * #1934: pull toward a technology that lets the civ fill a role some plan is short of and nothing it knows can fill
 * (`techBlockedRoles`). `activePlanFit` alone counts one more unit for the role, however many the civ could already
 * train, and was applied only after the shortlist cut: Foraging was cut from 309 of 309 choices made while a plan was
 * waiting for an expedition. The size is the ceiling the two bonuses above share, flat because a blocked role is
 * blocked however many units are missing; the path's research time still counts against it, so a long detour can lose.
 */
const BLOCKED_NEED_TECH_AI_BONUS = 18;

/** #2309: about one other need, so a civilization walks its path but still turns aside for what it lacks. */
const VICTORY_PATH_TECH_AI_BONUS = 6;

/** What the empire lacks that a technology can supply. */
interface ResearchNeeds {
  reliefCityIdsByBuildingId: Readonly<Record<string, readonly string[]>>;
  scienceDeficientCityCount: number;
  blockedRoles: ReadonlySet<AIStrategicRole>;
  victoryPath: VictoryPath | null;
}

type ResearchNeedBonuses = Pick<AIResearchScoreComponents,
  'unrestReliefTechBonus' | 'scienceStarvationTechBonus' | 'blockedNeedTechBonus' | 'victoryPathTechBonus'>;

function needBonuses(tech: Tech, capabilities: AITechCapabilities, needs: ResearchNeeds): ResearchNeedBonuses {
  return {
    unrestReliefTechBonus: unrestReliefTechBonus(tech, needs.reliefCityIdsByBuildingId),
    scienceStarvationTechBonus: scienceStarvationTechBonus(capabilities, needs.scienceDeficientCityCount),
    blockedNeedTechBonus: [...needs.blockedRoles].some(role => (capabilities.rolesUnlocked[role] ?? 0) > 0)
      ? BLOCKED_NEED_TECH_AI_BONUS
      : 0,
    victoryPathTechBonus: techServesVictoryPath(tech, needs.victoryPath) ? VICTORY_PATH_TECH_AI_BONUS : 0,
  };
}

/** The cheap value the shortlist is cut by. Every need counts here too, or a needed technology is never weighed. */
function preliminaryValue(tech: Tech, capabilities: AITechCapabilities, needs: ResearchNeeds): number {
  const bonuses = needBonuses(tech, capabilities, needs);
  return capabilities.militaryPowerSpike
    + capabilities.economicSupport
    + capabilities.bespokeEffectValue
    + capabilities.eraProgress
    + Object.values(capabilities.rolesUnlocked).reduce((sum, value) => sum + value, 0)
    + bonuses.unrestReliefTechBonus
    + bonuses.scienceStarvationTechBonus
    + bonuses.blockedNeedTechBonus
    + bonuses.victoryPathTechBonus;
}

export interface AIResearchDecision {
  frontierTechId: string;
  downstreamTargetTechId: string;
  score: number;
  scoreComponents: AIResearchScoreComponents;
  searchStats: {
    maxDepth: number;
    evaluatedTargets: number;
  };
  trace: {
    selectedId: string;
    candidates: Array<{
      id: string;
      targetId: string;
      score: number;
      reasonCodes: string[];
    }>;
  };
}

interface SearchTarget {
  frontier: Tech;
  target: Tech;
  depth: number;
  pathCost: number;
  preliminary: number;
  completedAfterPath: ReadonlySet<string>;
  pathTechIds: readonly string[];
}

function descendantsWithinLimit(
  frontier: Tech,
  techs: readonly Tech[],
  completed: ReadonlySet<string>,
  knownTechIds: ReadonlySet<string>,
  needs: ResearchNeeds,
  unlockIndex: TechUnlockIndex,
): SearchTarget[] {
  const byId = new Map(techs.map(tech => [tech.id, tech]));
  const targets: SearchTarget[] = [];
  const queue = [{
    tech: frontier,
    depth: 0,
    pathCost: frontier.cost,
    pathIds: new Set([frontier.id]),
    pathTechIds: [frontier.id],
  }];
  const bestDepth = new Map<string, number>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth > 4) continue;
    const previousDepth = bestDepth.get(current.tech.id);
    if (previousDepth !== undefined && previousDepth <= current.depth) continue;
    bestDepth.set(current.tech.id, current.depth);
    const completedAfterPath = new Set([...completed, ...current.pathIds]);
    const capabilities = evaluateAITechCapabilities(current.tech, completedAfterPath, knownTechIds, unlockIndex);
    const preliminary = preliminaryValue(current.tech, capabilities, needs);
    targets.push({
      frontier,
      target: current.tech,
      depth: current.depth,
      pathCost: current.pathCost,
      preliminary,
      completedAfterPath,
      pathTechIds: current.pathTechIds,
    });
    if (current.depth === 4) continue;
    for (const child of techs
      .filter(tech => tech.prerequisites.includes(current.tech.id))
      .sort((left, right) => left.id.localeCompare(right.id))) {
      if (!byId.has(child.id)) continue;
      if (!child.prerequisites.every(prerequisite =>
        completed.has(prerequisite) || current.pathIds.has(prerequisite))) {
        continue;
      }
      queue.push({
        tech: child,
        depth: current.depth + 1,
        pathCost: current.pathCost + child.cost,
        pathIds: new Set([...current.pathIds, child.id]),
        pathTechIds: [...current.pathTechIds, child.id],
      });
    }
  }
  return targets;
}

/**
 * #1108: `descendantsWithinLimit` walks a single linear path from ONE frontier
 * tech, so a tech whose prerequisites converge from two (or more) INDEPENDENT
 * branches -- neither on the other's path -- can never be discovered unless
 * one branch happens to already be `completed`. Real example: `galleys`
 * needs both `fishing` (via `rafts`) and `sailing` (via `pathfinding`), which
 * share no common ancestor. A civ with no independent reason to value either
 * branch on its own merits (e.g. a personality that never weights maritime
 * tech) can hold a persistent, high-priority `naval-combat` force demand
 * (from ambient pirate pressure) and never once see `galleys` as a research
 * candidate -- not "temporarily unresearched", structurally invisible to the
 * scorer, for the entire game.
 *
 * This adds exactly one bounded convergence pass: given every target already
 * discovered by the per-frontier search above, any tech whose prerequisites
 * are ALL satisfied by `completed` plus that already-discovered set becomes a
 * new target, attributed back to each contributing frontier separately (both
 * `rafts` and `pathfinding` are legitimate "first steps" toward `galleys`).
 * O(techs) over the already-computed target list -- no repeated tree walks,
 * no map/geography scan, and no per-candidate-per-turn cost (`planAIResearch`
 * runs once per civ only when a new research choice is actually needed).
 * Deliberately one pass, not recursive: this closes the exact two-branch
 * diamond the evidence shows (#1108), not an arbitrary N-way transitive
 * closure a real tech tree has never been observed to need.
 */
function convergentTargets(
  techs: readonly Tech[],
  completed: ReadonlySet<string>,
  knownTechIds: ReadonlySet<string>,
  needs: ResearchNeeds,
  discovered: readonly SearchTarget[],
  unlockIndex: TechUnlockIndex,
): SearchTarget[] {
  const bestById = new Map<string, SearchTarget>();
  for (const target of discovered) {
    const existing = bestById.get(target.target.id);
    if (!existing || target.pathCost < existing.pathCost) bestById.set(target.target.id, target);
  }
  const reachable = new Set<string>([...completed, ...bestById.keys()]);
  const converged: SearchTarget[] = [];
  for (const candidate of techs) {
    if (completed.has(candidate.id) || bestById.has(candidate.id)) continue;
    if (candidate.prerequisites.length < 2) continue; // a single-branch tech is already found above
    if (!candidate.prerequisites.every(prerequisite => reachable.has(prerequisite))) continue;
    const sourceEntries = candidate.prerequisites
      .map(prerequisite => bestById.get(prerequisite))
      .filter((entry): entry is SearchTarget => entry !== undefined);
    if (sourceEntries.length === 0) continue; // every prerequisite already completed -- not a real convergence
    const combinedPathIds = new Set(sourceEntries.flatMap(entry => entry.pathTechIds));
    combinedPathIds.add(candidate.id);
    const completedAfterPath = new Set([...completed, ...combinedPathIds]);
    const capabilities = evaluateAITechCapabilities(candidate, completedAfterPath, knownTechIds, unlockIndex);
    const preliminary = preliminaryValue(candidate, capabilities, needs);
    const pathCost = sourceEntries.reduce((sum, entry) => sum + entry.pathCost, 0) + candidate.cost;
    const uniqueSources = [...new Map(sourceEntries.map(entry => [entry.frontier.id, entry])).values()];
    for (const ownSource of uniqueSources) {
      // #1108: `pathTechIds[0]` must be THIS entry's own frontier -- callers
      // (`estimateResearchPathTurns`) fall back to `pathTechIds[0]` as the
      // tech actually being researched when nothing is in progress yet. Order
      // this frontier's own branch first, then every other contributing
      // branch, then the converging candidate itself -- total research work
      // is unchanged (all branches are still eventually required), but each
      // emitted entry's own path now starts with the frontier it's attributed
      // to, matching what every other (non-converged) SearchTarget guarantees.
      const orderedPathIds = [
        ...ownSource.pathTechIds,
        ...[...combinedPathIds].filter(id => !ownSource.pathTechIds.includes(id)),
      ];
      converged.push({
        frontier: ownSource.frontier,
        target: candidate,
        depth: Math.min(4, Math.max(...sourceEntries.map(entry => entry.depth)) + 1),
        pathCost,
        preliminary,
        completedAfterPath,
        pathTechIds: orderedPathIds,
      });
    }
  }
  return converged;
}

function estimateResearchPathTurns(
  context: AIResearchPlanningContext,
  target: SearchTarget,
  techs: readonly Tech[],
): number {
  const currentResearch = context.techState.currentResearch ?? target.pathTechIds[0] ?? null;
  const planned = new Set([
    ...(currentResearch ? [currentResearch] : []),
    ...context.techState.researchQueue,
  ]);
  const researchQueue = [
    ...context.techState.researchQueue,
    ...target.pathTechIds.filter(techId => !planned.has(techId)),
  ];
  const timing = simulateResearchQueueTiming({
    ...context.techState,
    currentResearch,
    researchQueue,
  }, context.sciencePerTurn, techs);
  return timing.get(target.target.id)?.finishTurns
    ?? Math.ceil(target.pathCost / Math.max(1, context.sciencePerTurn));
}

function resourceMismatch(
  tech: Tech,
  availableResources: ReadonlySet<ResourceType>,
): number {
  let penalty = 0;
  for (const type of tech.unlocksUnits ?? []) {
    const unit = getTrainableUnit(type);
    if (!unit?.resourceRequired?.length) continue;
    penalty += unit.resourceRequired
      .filter(resource => !availableResources.has(resource))
      .length * 4;
  }
  return penalty;
}

export function planAIResearch(
  context: AIResearchPlanningContext,
): AIResearchDecision | null {
  const techs = context.techs ?? TECH_TREE;
  const knownTechIds = new Set(techs.map(tech => tech.id));
  // #1479 follow-up: an explicitly assumed completion is ranked as if it were already in `completed`, which both
  // unlocks the technologies behind it and keeps it out of the candidate set itself. `techState` is never mutated.
  const assumedCompleted = context.assumeCompletedTechIds ?? [];
  const completed = new Set([...context.techState.completed, ...assumedCompleted]);
  const frontier = techs
    .filter(tech =>
      !completed.has(tech.id)
      && tech.id !== context.techState.currentResearch
      && !context.techState.researchQueue.includes(tech.id)
      && tech.prerequisites.every(prerequisite => completed.has(prerequisite)))
    .sort((left, right) => left.id.localeCompare(right.id));
  if (frontier.length === 0) return null;

  const reliefCityIdsByBuildingId = context.pressuredReliefCityIdsByBuildingId
    ?? Object.fromEntries(UNREST_RELIEF_SOURCES.map(source => [
      source.id,
      Array.from({ length: context.pressuredReliefCityCount ?? 0 }, (_, index) => `legacy-${index}`),
    ]));
  const needs: ResearchNeeds = {
    reliefCityIdsByBuildingId,
    scienceDeficientCityCount: context.scienceDeficientCityCount ?? 0,
    // Research already chosen will answer its need; asking again would pull in a second technology for the same role.
    blockedRoles: techBlockedRoles(context.forceDemands, [
      ...completed,
      ...(context.techState.currentResearch ? [context.techState.currentResearch] : []),
      ...context.techState.researchQueue,
    ], context.civType),
    victoryPath: context.victoryPath ?? null,
  };
  // #1604: one reverse-index build per plan, reused by every candidate evaluation below (and by the search helpers).
  const unlockIndex = buildTechUnlockIndex();

  const directTargets = frontier
    .flatMap(tech => descendantsWithinLimit(
      tech, techs, completed, knownTechIds, needs, unlockIndex,
    ));
  const searchTargets = [
    ...directTargets,
    ...convergentTargets(
      techs, completed, knownTechIds, needs, directTargets, unlockIndex,
    ),
  ]
    .sort((left, right) =>
      right.preliminary - left.preliminary
      || left.frontier.id.localeCompare(right.frontier.id)
      || left.target.id.localeCompare(right.target.id))
    .slice(0, 24);
  const evaluated = searchTargets.map(entry => {
    const capabilities = evaluateAITechCapabilities(
      entry.target, entry.completedAfterPath, knownTechIds, unlockIndex,
    );
    const roleCount = Object.values(capabilities.rolesUnlocked)
      .reduce((sum, value) => sum + (value), 0);
    const modernizationFit = context.modernizationDemand / 25
      * (capabilities.militaryPowerSpike + roleCount);
    const activePlanFit = context.forceDemands.reduce((sum, demand) =>
      sum + (capabilities.rolesUnlocked[demand.role] ?? 0)
        * Math.max(0, demand.missing)
        * Math.max(1, demand.priority / 100), 0)
      + (context.coastalEmpire
        && (
          (capabilities.rolesUnlocked['naval-combat'] ?? 0) > 0
          || (capabilities.rolesUnlocked.transport ?? 0) > 0
        )
        ? 4
        : 0);
    const personalityTrackWeight = weightTechChoice(
      context.personality,
      entry.target,
      context.posture,
    );
    const unlockBreadth = (entry.target.unlocksUnits?.length ?? 0)
      + (entry.target.unlocksBuildings?.length ?? 0)
      + capabilities.resourcesRevealed.length;
    const estimatedResearchTurns = estimateResearchPathTurns(context, entry, techs);
    const scoreComponents: AIResearchScoreComponents = {
      modernizationFit,
      activePlanFit,
      economicSupport: capabilities.economicSupport,
      bespokeEffectValue: capabilities.bespokeEffectValue,
      personalityTrackWeight,
      eraProgress: capabilities.eraProgress,
      unlockBreadth,
      estimatedResearchTurns,
      resourceMismatchPenalty: resourceMismatch(
        entry.target,
        context.availableResources,
      ),
      situationalityPenalty: capabilities.situationality,
      ...needBonuses(entry.target, capabilities, needs),
    };
    const score = modernizationFit * 4
      + activePlanFit * 3
      + capabilities.economicSupport * 2
      + capabilities.bespokeEffectValue
      + personalityTrackWeight
      + capabilities.eraProgress
      + unlockBreadth
      + scoreComponents.unrestReliefTechBonus
      + scoreComponents.scienceStarvationTechBonus
      + scoreComponents.blockedNeedTechBonus
      + scoreComponents.victoryPathTechBonus
      - estimatedResearchTurns * 0.75
      - scoreComponents.resourceMismatchPenalty
      - scoreComponents.situationalityPenalty;
    return {
      ...entry,
      score,
      scoreComponents,
      reasonCodes: [
        ...(modernizationFit > 0 ? ['modernization'] : []),
        ...(activePlanFit > 0 ? ['active-plan'] : []),
        ...(capabilities.economicSupport > 0 ? ['economic-support'] : []),
        ...(capabilities.bespokeEffectValue > 0 ? ['bespoke-effect'] : []),
        ...(scoreComponents.unrestReliefTechBonus > 0 ? ['unrest-relief'] : []),
        ...(scoreComponents.scienceStarvationTechBonus > 0 ? ['science-starvation'] : []),
        ...(scoreComponents.blockedNeedTechBonus > 0 ? ['blocked-need'] : []),
        ...(scoreComponents.victoryPathTechBonus > 0 ? ['victory-path'] : []),
      ],
    };
  }).sort((left, right) =>
    right.score - left.score
    || left.frontier.id.localeCompare(right.frontier.id)
    || left.target.id.localeCompare(right.target.id));
  const selected = evaluated[0];
  if (!selected) return null;
  return {
    frontierTechId: selected.frontier.id,
    downstreamTargetTechId: selected.target.id,
    score: selected.score,
    scoreComponents: selected.scoreComponents,
    searchStats: {
      maxDepth: Math.max(0, ...evaluated.map(entry => entry.depth)),
      evaluatedTargets: evaluated.length,
    },
    trace: {
      selectedId: selected.frontier.id,
      candidates: evaluated.slice(0, 12).map(entry => ({
        id: entry.frontier.id,
        targetId: entry.target.id,
        score: entry.score,
        reasonCodes: entry.reasonCodes,
      })),
    },
  };
}

export interface ApplyAIResearchResult {
  state: GameState;
  startedTechId: string | null;
}

/**
 * The research planner's inputs for one civ, derived from state only (no omniscience): shared by the pick that
 * starts research and by the queue top-up below so they cannot disagree about what the civ knows or values.
 */
function buildResearchPlanningContext(
  state: GameState,
  civId: string,
  techState: TechState,
  prepared: PreparedMajorCivPlan,
  personality: PersonalityTraits,
  sciencePerTurn: number,
): AIResearchPlanningContext {
  const civ = requireMajorCiv(state.civilizations, civId, 'buildResearchPlanningContext');
  const resources = getCivAvailableResources(state, civId);
  const coastalEmpire = civHasCoastalCity(state, civId);
  // City identities are scoped to the relief source whose rows they can cut. This
  // prevents war-only cities from pulling Courthouse research and vice versa.
  const reliefPressureGate = 0.6 * UNREST_TRIGGER_PRESSURE;
  const ownerHappiness = getCivHappinessFromResources(state, civId);
  const unrestContext = createUnrestEvaluationContext();
  const pressuredReliefCityIdsByBuildingId = Object.fromEntries(UNREST_RELIEF_SOURCES.map(source => [source.id, civ.cities.filter(cityId => {
    const city = state.cities[cityId];
    if (!city || (source.isPotentiallyUseful && !source.isPotentiallyUseful(city, state, unrestContext))) return false;
    const rows = getUnrestPressureBreakdown(cityId, state, ownerHappiness, unrestContext);
    const pressure = clamp(rows.reduce((total, row) => total + row.amount, 0), 0, 100);
    return pressure >= reliefPressureGate
      && rows.some(row => source.targetRowLabels.includes(row.label) && row.amount > 0);
  })]));
  // #1127: cities with zero science-yielding buildings -- drives scienceStarvationTechBonus.
  const scienceDeficientCityCount = civ.cities.filter(cityId => {
    const city = state.cities[cityId];
    return !!city && !city.buildings.some(buildingId => (BUILDINGS[buildingId]?.yields.science ?? 0) > 0);
  }).length;
  const posture = NATIONAL_INTENT_POSTURE[state.opponentAI?.nationalIntentByCiv[civId]?.current ?? 'develop'];
  return {
    techState,
    personality,
    posture,
    modernizationDemand: prepared.portfolio.modernizationDemand,
    forceDemands: prepared.forceDemands,
    coastalEmpire,
    availableResources: resources,
    sciencePerTurn,
    pressuredReliefCityIdsByBuildingId,
    scienceDeficientCityCount,
    civType: civ.civType,
    victoryPath: directTowardVictory(state, civId, personality).path,
  };
}

/**
 * #1413: keeps ONE technology queued behind the active one exactly when the active one would finish this round with
 * science to spare, so the overflow is carried (existing `processResearch` semantics) instead of discarded. The
 * choice is the planner's own next-best frontier — or, when the frontier is empty because the only selectable
 * technology is the one just started, the planner's best successor to it (#1479 follow-up) — enqueued through the
 * canonical `enqueueResearch`; nothing is granted, no cost or overflow rule changes, and a civ whose science cannot
 * finish its tech this round is untouched.
 */
function queueNextResearchIfScienceWouldBeDiscarded(
  result: ApplyAIResearchResult,
  civId: string,
  prepared: PreparedMajorCivPlan,
  personality: PersonalityTraits,
): ApplyAIResearchResult {
  const civ = result.state.civilizations[civId];
  if (!civ?.techState.currentResearch || civ.techState.researchQueue.length > 0) return result;
  const sciencePerTurn = Math.max(1, calculateCivResearchOutput(result.state, civId).finalScience);
  if (!wouldDiscardResearchOverflow(civ.techState, sciencePerTurn)) return result;
  const context = buildResearchPlanningContext(
    result.state, civId, civ.techState, prepared, personality, sciencePerTurn,
  );
  // #1479 follow-up: the frontier can be empty even though more technology remains, because the only selectable
  // one is the technology that was just started and will finish this round. Asking for "a successor to the
  // current technology" answers the question the guard actually has; without it the surplus science is discarded
  // (observed on `lh-veteran-large`: rounds 492/493/497 carried 0 progress into nothing while a replacement tech
  // existed one layer down). The canonical `enqueueResearch` still re-validates queueability against the real state.
  const decision = planAIResearch(context)
    ?? planAIResearch({ ...context, assumeCompletedTechIds: [civ.techState.currentResearch] });
  if (!decision) return result;
  const actor = civ.isHuman
    ? ({ kind: 'automation', civId } as const)
    : ({ kind: 'ai', civId } as const);
  const queued = dispatchEngineSelectTech(result.state, {
    actor,
    edit: { kind: 'enqueue', techId: decision.frontierTechId },
  });
  if (!queued.ok) return result;
  return {
    state: queued.state,
    startedTechId: result.startedTechId,
  };
}

export function applyAIResearch(
  state: GameState,
  civId: string,
  prepared: PreparedMajorCivPlan,
  personality: PersonalityTraits,
): ApplyAIResearchResult {
  return queueNextResearchIfScienceWouldBeDiscarded(
    selectAIResearch(state, civId, prepared, personality),
    civId,
    prepared,
    personality,
  );
}

function selectAIResearch(
  state: GameState,
  civId: string,
  prepared: PreparedMajorCivPlan,
  personality: PersonalityTraits,
): ApplyAIResearchResult {
  const civ = state.civilizations[civId];
  if (!civ || civ.techState.currentResearch) {
    return { state, startedTechId: null };
  }

  const actor = civ.isHuman
    ? ({ kind: 'automation', civId } as const)
    : ({ kind: 'ai', civId } as const);

  let workingState = state;
  const activated = dispatchEngineSelectTech(workingState, {
    actor,
    edit: { kind: 'activate-next' },
  });
  if (activated.ok) {
    workingState = activated.state;
    if (activated.currentResearch) {
      return {
        state: workingState,
        startedTechId: activated.currentResearch,
      };
    }
  }

  const activeTechState = workingState.civilizations[civId]?.techState ?? civ.techState;
  const sciencePerTurn = Math.max(1, calculateCivResearchOutput(workingState, civId).finalScience);
  const decision = planAIResearch(buildResearchPlanningContext(
    workingState, civId, activeTechState, prepared, personality, sciencePerTurn,
  ));
  if (!decision) {
    return { state: workingState, startedTechId: null };
  }
  const selected = dispatchEngineSelectTech(workingState, {
    actor,
    edit: { kind: 'enqueue', techId: decision.frontierTechId },
  });
  if (!selected.ok) {
    return { state: workingState, startedTechId: null };
  }
  const majorCivs = selected.state.opponentAI?.majorCivs;
  const portfolio = majorCivs?.[civId] ?? prepared.portfolio;
  return {
    state: {
      ...selected.state,
      opponentAI: selected.state.opponentAI && majorCivs
        ? {
            ...selected.state.opponentAI,
            majorCivs: {
              ...majorCivs,
              [civId]: {
                ...portfolio,
                researchTargetTechId: decision.downstreamTargetTechId,
              },
            },
          }
        : selected.state.opponentAI,
    },
    startedTechId: selected.currentResearch,
  };
}
