import type { EventBus } from '@/core/event-bus';
import type { GameMap, GameState, PersonalityTraits, Unit, UnitType } from '@/core/types';
import { HOME_GUARD_ROAMERS } from '@/ai/ai-home-guard';
import { classifyOwner } from '@/core/owner-kind';
import type {
  AIStrategicPlan,
  AIStrategicRole,
  MajorCivPlanPortfolio,
  NationalIntentState,
} from '@/core/types/ai';
import { hexDistance, hexKey, mapDistance, wrappedHexDistance } from '@/systems/hex-utils';
import { EXPLORE_TARGET_SEARCH_RADIUS } from '@/systems/auto-explore-system';
import type { HexCoord } from '@/core/types/hex';
import {
  civHasCoastalCity,
  cityFollowsOwnFaith,
  getTrainableUnitsForCity,
  getTrainableUnitsForCiv,
  TRAINABLE_UNITS,
} from '@/systems/city-system';
import { isCityBombardmentCapable } from '@/systems/city-bombardment-system';
import { canUnitOccupyCity } from '@/systems/city-capture-system';
import { canFoundCityAt, getCityFoundingBlockers } from '@/systems/city-territory-system';
import { getQueueableProductionForCity } from '@/systems/city-production-eligibility';
import { getVisibility, isVisible } from '@/systems/fog-of-war';
import { isCityCoastal } from '@/systems/city-lifecycle';
import {
  getCityTerritoryKeys,
  getCivAvailableResources,
  getOutpostSiteDenial,
} from '@/systems/resource-acquisition-system';
import { buildKnownPathMap, findLandFrontier, findSeaFrontier } from './ai-path-knowledge';
export { buildKnownPathMap } from './ai-path-knowledge';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import { getTributeDemandStanding } from '@/systems/diplomacy-tribute';
import { chooseWarScoutTarget, WAR_SCOUT_SIGHT_RANGE } from './ai-tribute';
import { worldAgeFromNumber } from '@/systems/era-types';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { findPath } from '@/systems/unit-pathfinding';
import { findCityUnitSpawnTile } from '@/systems/unit-spawn-placement';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';
import { getAvailableActions } from '@/systems/diplomacy-system';
import { hasArmsControlTreaty } from '@/systems/diplomacy-treaties';
import { buildDominationKnowledge } from '@/systems/domination-knowledge';
import { estimatePerceivedCivStrength } from '@/systems/diplomatic-strength';
import {
  buildMajorCivPerception,
  type MajorCivPerception,
} from './ai-perception';
import { createAIDecisionTrace, type AIDecisionTrace } from './ai-decision-trace';
import {
  EXPANSION_SEARCH_RADIUS,
  EXPANSION_SITE_SHORTLIST,
  getExpansionCitySoftCap,
  getKnownExpansionSites,
} from './ai-expansion-sites';
import { findRegionCrossings, transportCrossingTurns, type RegionCrossing } from './ai-amphibious-routing';
import { getPersonalityWarTargets } from './ai-diplomacy';
import {
  assignUnitsToPortfolio,
  type AIForceDemand,
  type AIUnitAssignmentResult,
} from './ai-unit-assignment';
import {
  choosePrimaryObjective,
  resolveObjectiveTravelCandidates,
  scoreObjectiveCandidate,
  targetStableKey,
  type AIObjectiveCandidate,
  type AIObjectiveChoice,
  type AIObjectiveTravelCandidate,
} from './ai-objective-scoring';
import {
  createEmptyMajorCivPortfolio,
  refreshMajorCivPortfolio,
  type AICityThreat,
  type AIPlanCandidate,
} from './ai-plan-portfolio';
import {
  canUnitFulfillAIStrategicRole, countAIStrategicRoleCapabilities, getAIStrategicRoles, hasAICombatRole,
  isLandPathfinderHull, isNavalReconnaissanceHull, LAND_RECONNAISSANCE_SOURCE_ID, NAVAL_RECONNAISSANCE_SOURCE_ID,
} from './ai-unit-roles';
import { isAIHostileOwner } from './ai-hostility';
import {
  resolveOpponentChallenge,
} from '@/core/opponent-challenge';
import { getCrisisDispatchCandidates } from './ai-crisis-response';
import { canStartAiCityStateConquest } from './ai-diplomacy';
import { isCrisisPressureEligible, isPiratePressureEligible } from '@/systems/world-pressure-eligibility';
import {
  evaluateDominationDoctrine,
  getDominationCounterplay,
  isKnownIndependentDominationTarget,
  type DominationDoctrine,
} from './ai-domination';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { resolveNationalIntent, scoreIntents } from './ai-national-intent';
import { NATIONAL_INTENT_POSTURE, type NationalIntentPosture } from './ai-national-intent-posture';
import {
  BORDER_OBEDIENCE, classifyBorderMover, getDeniedTerritoryOwners, getTerritoryClosedToArmies,
} from '@/systems/territorial-access';
import { getNavalEnduranceStatus } from '@/systems/naval-endurance';

export interface PreparedMajorCivPlan {
  civId: string;
  perception: MajorCivPerception;
  portfolio: MajorCivPlanPortfolio;
  assignments: AIUnitAssignmentResult;
  forceDemands: AIForceDemand[];
  traces: AIDecisionTrace[];
  nationalIntent: NationalIntentState;
  primaryCrossing?: RegionCrossing;
  seekNavalReconnaissance?: boolean;
  /**
   * #1866: a land scout whose nearest unexplored land is beyond auto-explore's own search radius, and where to walk to
   * reach it. Auto-explore never gives up (it wanders by recency), so without this a scout on a mostly explored
   * continent never reached its far edges.
   */
  pathfinderJourneys?: ReadonlyArray<{ unitId: string; destination: HexCoord }>;
  /**
   * #1693: the best expansion site this civ knows of when the primary plan is something else. A settler is
   * no combat asset, so it must not wait for the single primary slot: an idle settler is sent here
   * (`basic-ai.ts`). Null when the primary plan is the expansion itself, or no site is known.
   */
  settlementSite?: { id: string; anchor: HexCoord } | null;
}

export interface ProcessMajorCivStrategicTurnResult {
  state: GameState;
}

export type PrepareMajorCivPlan = (
  planningSnapshot: Readonly<GameState>,
  civId: string,
) => PreparedMajorCivPlan;

export type ExecutePreparedMajorCivPlan = (
  latestState: GameState,
  prepared: PreparedMajorCivPlan,
  bus: EventBus,
) => ProcessMajorCivStrategicTurnResult;


import {
  DEFENSE_OVERFLOW_SOURCE_PREFIX,
  DOMINATION_THREAT_SOURCE_PREFIX,
  HOME_GUARD_PRIORITY,
  HOME_GUARD_SOFT_CAP,
  HOME_GUARD_SOURCE_ID,
  NAVAL_CRISIS_READINESS_SOURCE_ID,
  PLAN_AGNOSTIC_DEMAND_SOURCE_IDS,
  TRADE_ROUTES_PER_CITIES,
  WORKER_SOFT_CAP,
  type PreparedForceDemandSeed,
  blocksSpyProcurement,
  countHomeGuardUnits,
  defenseOverflowDemandSeeds,
  dominationCounterplayDemandSeeds,
  getPreparedAssignmentProfile,
  incrementalDemandSeed,
  mergePreparedForceDemands,
  observedAirDefenseDemand,
  observedArmorDemand,
  spyProcurementDemand,
  tradeProcurementDemand,
} from './ai-demand-seeds';

export {
  DEFENSE_OVERFLOW_SOURCE_PREFIX,
  DOMINATION_THREAT_SOURCE_PREFIX,
  HOME_GUARD_PRIORITY,
  HOME_GUARD_SOFT_CAP,
  HOME_GUARD_SOURCE_ID,
  NAVAL_CRISIS_READINESS_SOURCE_ID,
  PLAN_AGNOSTIC_DEMAND_SOURCE_IDS,
  TRADE_ROUTES_PER_CITIES,
  WORKER_SOFT_CAP,
  type PreparedForceDemandSeed,
  blocksSpyProcurement,
  countHomeGuardUnits,
  defenseOverflowDemandSeeds,
  dominationCounterplayDemandSeeds,
  getPreparedAssignmentProfile,
  incrementalDemandSeed,
  mergePreparedForceDemands,
};

function distance(
  state: Readonly<GameState>,
  left: { q: number; r: number },
  right: { q: number; r: number },
): number {
  return state.map.wrapsHorizontally
    ? wrappedHexDistance(left, right, state.map.width)
    : hexDistance(left, right);
}

/** Worth of clearing a camp beside the civ's own land, before distance and loss penalties. */
export const CAMP_CLEARING_STRATEGIC_VALUE = 50;

/**
 * #1693: a barbarian camp a few tiles from a city kept that city under threat for a whole campaign, because the only
 * camp objective an AI formed was a crisis hunt. This offers the nearest camp the civ has explored within
 * `EXPANSION_SEARCH_RADIUS` (the region it settles and works) of one of its own cities, as a `repel` plan with the same
 * camp target the hunt uses, so tactics and completion are shared. At most one per turn (`assertLegalChoices`).
 *
 * The camp must be one the civ has explored, and its garrison is judged only from units the civ perceives there. The
 * plan is offered only when the civ owns, or can train, a land combat unit (#1704 B7): with one to train but none
 * owned, the candidate is ineligible and its missing `frontline` becomes an objective-readiness demand.
 */
function campClearingCandidate(
  state: Readonly<GameState>,
  actor: Readonly<GameState['civilizations'][string]>,
  perception: MajorCivPerception,
  trainableTypes: readonly UnitType[],
): { candidate: AIObjectiveCandidate; anchor: HexCoord } | null {
  if (perception.ownCities.length === 0) return null;
  const canClear = (type: UnitType) => getAIStrategicRoles(type).includes('frontline')
    && (UNIT_DEFINITIONS[type].domain ?? 'land') === 'land';
  const ownedClearers = perception.ownUnits.filter(unit => !unit.transportId && canClear(unit.type));
  const trainableClearers = trainableTypes.filter(canClear);
  if (ownedClearers.length === 0 && trainableClearers.length === 0) return null;
  const nearest = Object.values(state.barbarianCamps)
    .filter(camp => getVisibility(actor.visibility, camp.position) !== 'unexplored')
    .map(camp => {
      const [anchor, campDistance] = perception.ownCities
        .map(city => [city.position, distance(state, city.position, camp.position)] as const)
        .sort((left, right) => left[1] - right[1] || hexKey(left[0]).localeCompare(hexKey(right[0])))[0]!;
      return { camp, anchor, campDistance };
    })
    .filter(entry => entry.campDistance <= EXPANSION_SEARCH_RADIUS)
    .sort((left, right) => left.campDistance - right.campDistance || left.camp.id.localeCompare(right.camp.id))[0];
  if (!nearest) return null;
  const { camp, anchor, campDistance } = nearest;
  const garrisonStrength = perception.units
    .filter(unit => unit.position && unit.type && unit.confidence !== 'rumored'
      && hexKey(unit.position) === hexKey(camp.position))
    .reduce((sum, unit) => sum + UNIT_DEFINITIONS[unit.type!].strength, 0);
  const bestStrength = Math.max(1, ...(ownedClearers.length > 0
    ? ownedClearers.map(unit => UNIT_DEFINITIONS[unit.type].strength)
    : trainableClearers.map(type => UNIT_DEFINITIONS[type].strength)));
  const travelTurns = Math.ceil(campDistance / 2);
  return {
    anchor,
    candidate: {
      objective: 'repel',
      target: { kind: 'camp', id: camp.id, lastKnownPosition: { ...camp.position } },
      theaterId: `local:${camp.position.q},${camp.position.r}`,
      travelTurns,
      strategicValue: CAMP_CLEARING_STRATEGIC_VALUE,
      expectedLossRatio: Math.min(2, garrisonStrength / bestStrength),
      supplyDistance: travelTurns,
      explicitDistantReasons: [],
      requiredRoles: { frontline: garrisonStrength > 0 ? 2 : 1 },
    },
  };
}

function objectiveCandidates(
  state: Readonly<GameState>,
  civId: string,
  perception: MajorCivPerception,
  knownMap: GameMap,
  doctrine: DominationDoctrine,
  knowledge: ReturnType<typeof buildDominationKnowledge>,
  personality: PersonalityTraits,
  trainableTypes: readonly (typeof TRAINABLE_UNITS)[number]['type'][],
  posture: NationalIntentPosture,
  personalityWarTargets: ReadonlySet<string>,
): AIObjectiveCandidate[] {
  const actor = state.civilizations[civId];
  const operationalAnchors = perception.ownCities.length > 0
    ? perception.ownCities.map(city => city.position)
    : perception.ownUnits
        .filter(unit => !unit.transportId)
        .map(unit => unit.position);
  if (!actor || operationalAnchors.length === 0) return [];
  // #1107 -- a settler committed to an in-progress expand site must not get
  // redirected to a different one just because fog revealed a few more terrain
  // tiles this round and shifted the raw score ordering. Computed once, reused
  // both to keep this target in getKnownExpansionSites' result (pinnedAnchor
  // below) and to prefer it when collapsing to a single bestExpand candidate.
  //
  // Belief can be wrong; canonical legality always wins over stickiness. The
  // belief layer's own "legal" check (isCityCenterTerrain + distance from
  // KNOWN cities) can disagree with canFoundCityAt's full, canonical check --
  // e.g. another civ founded a real city near the target in the meantime,
  // never observed due to fog. Once a target is PROVEN illegal, it must stop
  // being pinned/preferred: a settler that physically arrives at a
  // since-invalidated site has nothing else to do there, and stickiness would
  // otherwise keep re-proposing the same illegal anchor forever, trapping it.
  const currentPlan = state.opponentAI?.majorCivs[civId]?.primaryPlan;
  const currentExpandTargetRaw = currentPlan?.objective === 'expand' && currentPlan.target.kind === 'region'
    ? currentPlan.target
    : undefined;
  // A pin/preference must stay bounded by the same EXPANSION_SEARCH_RADIUS the
  // belief layer's own normal site search respects -- otherwise a target that
  // was reachable when it was first pinned can end up permanently favoured
  // even after the civ's own operational anchors move on (a new city founded
  // elsewhere, an old one lost), leaving it stuck "committed" to a target
  // far away while better, genuinely local candidates sit unused. This bound is
  // a structural guarantee rather than a fix for an observed stall: in the
  // lh-late-era-medium campaign the one suspicious-looking case turned out to
  // be within radius once horizontal map wrapping is accounted for.
  const currentExpandTargetInReach = currentExpandTargetRaw
    ? operationalAnchors.some(anchor =>
        distance(state, anchor, currentExpandTargetRaw.anchor) <= EXPANSION_SEARCH_RADIUS)
    : false;
  const currentExpandTarget = currentExpandTargetRaw
    && currentExpandTargetInReach
    && canFoundCityAt(state, currentExpandTargetRaw.anchor)
    ? currentExpandTargetRaw
    : undefined;
  const nearestAnchor = (target: { q: number; r: number }) =>
    [...operationalAnchors].sort((left, right) =>
      distance(state, left, target) - distance(state, right, target)
      || hexKey(left).localeCompare(hexKey(right)))[0];

  const candidates: AIObjectiveCandidate[] = [];
  const startByCandidate = new Map<AIObjectiveCandidate, { q: number; r: number }>();
  const actorEra = resolveCivilizationEra(actor.techState.completed);
  const ownStrength = estimatePerceivedCivStrength(perception, civId, actorEra).midpoint;
  const cityStateIntelligence = {
    ...perception,
    knownCities: perception.cityStateIntel.cities,
    units: perception.cityStateIntel.units,
  };
  const diplomacyEvents = actor.diplomacy.events ?? [];
  const latestPeaceByRival = new Map<string, number>();
  for (const event of diplomacyEvents) {
    if (event.type !== 'peace_made') continue;
    latestPeaceByRival.set(event.otherCiv, Math.max(event.turn, latestPeaceByRival.get(event.otherCiv) ?? -Infinity));
  }
  for (const city of [...perception.knownCities, ...perception.cityStateIntel.cities]) {
    if (!city.position || city.owner === civId) continue;
    const activeWar = actor.diplomacy.atWarWith.includes(city.owner);
    const minorTarget = classifyOwner(city.owner) === 'minor';
    if (minorTarget && !activeWar && !canStartAiCityStateConquest(state, civId, city.owner, personality, posture)) continue;
    const anchor = nearestAnchor(city.position);
    const travelTurns = Math.ceil(distance(state, anchor, city.position) / 2);
    // Attacks from the settled war are history, even during the retaliation window.
    const latestPeaceTurn = latestPeaceByRival.get(city.owner) ?? -Infinity;
    const recentAttack = diplomacyEvents.some(event =>
      event.type === 'military_attacked'
      && event.otherCiv === city.owner
      && event.turn > latestPeaceTurn
      && state.turn - event.turn <= 6);
    const intelligence = minorTarget ? cityStateIntelligence : perception;
    const rivalStrength = estimatePerceivedCivStrength(
      intelligence,
      city.owner,
      actorEra,
    ).midpoint;
    const peacefulDominationTarget = doctrine.pursuit
      && actor.knownCivilizations?.includes(city.owner) === true
      && isKnownIndependentDominationTarget(knowledge, city.owner)
      && getAvailableActions(actor.diplomacy, city.owner, {
        completedTechs: actor.techState.completed,
        civilizationEra: actorEra,
        hasArmsControlTreaty: hasArmsControlTreaty(state as GameState, civId),
      }).includes('declare_war');
    const expectedLossRatio = Math.min(2, rivalStrength / Math.max(1, ownStrength));
    // #1693: a rival this civ's personality would go to war with is a capture target too. Without this the
    // planner never consulted `shouldDeclareWar`, whose verdict diplomacy then discarded for want of a plan.
    const personalityWarTarget = !minorTarget && personalityWarTargets.has(city.owner);
    // #1934: the ladder. A rival that refused or ignored this civ's tribute demand has been warned, and may be fought
    // from much further away (`REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS`); an unwarned war keeps the ordinary reach.
    // The war a refusal led to keeps that reach until peace, or it is declared and then never fought.
    const warnedWarTarget = !minorTarget && (personalityWarTarget || activeWar)
      && getTributeDemandStanding(state, civId, city.owner) === 'spurned';
    if (!activeWar && (minorTarget
      ? expectedLossRatio > 1
      : !recentAttack && (!(peacefulDominationTarget || personalityWarTarget) || expectedLossRatio > 1))) continue;
    const observedGarrison = intelligence.units.some(unit => unit.owner === city.owner && unit.position
      && hexKey(unit.position) === hexKey(city.position!));
    const hardened = city.defense === 'fortified' && observedGarrison && city.hpBand === 'healthy';
    const supportRole = hardened
      ? trainableTypes.some(type => getAIStrategicRoles(type).includes('siege')) ? 'siege'
        : trainableTypes.some(type => getAIStrategicRoles(type).includes('ranged')) ? 'ranged'
          : undefined
      : undefined;
    const candidate: AIObjectiveCandidate = {
      objective: 'capture',
      target: {
        kind: 'city',
        id: city.id,
        lastKnownPosition: { ...city.position },
      },
      theaterId: `local:${city.position.q},${city.position.r}`,
      travelTurns,
      // #1086: posture.captureBias is intent's own, separately-reasoned contribution --
      // additive alongside doctrine.captureValueBonus, never replacing or duplicating it
      // (see design doc §6 -- doctrine decides pursuit eligibility, intent decides
      // this-turn priority).
      strategicValue: Math.max(0, Math.min(100, (activeWar
        ? 75
        : recentAttack
          ? 45
          : Math.min(100, 75 + (peacefulDominationTarget ? doctrine.captureValueBonus : 0))) + posture.captureBias)),
      expectedLossRatio,
      supplyDistance: travelTurns,
      explicitDistantReasons: recentAttack
        ? ['retaliate-recent-attack']
        : activeWar
          ? [warnedWarTarget ? 'refused-tribute' : 'continue-active-war']
          // #1866: a war this civ's personality wants is worth a trip too. Without a distant reason an overseas
          // capture scored below zero on distance alone and `startsWar` dropped it, so a warlike civ never planned one.
          : warnedWarTarget
            ? ['refused-tribute']
            : personalityWarTarget
              ? ['personality-war']
              : [],
      reasonCodes: peacefulDominationTarget ? doctrine.reasonCodes : [],
      requiredRoles: (
        city.defense !== 'open'
        || observedGarrison
      ) ? { frontline: 2, capture: 1 } : { capture: 1 },
      ...(supportRole ? { supportRoles: { [supportRole]: 1 } } : {}),
    };
    candidates.push(candidate);
    startByCandidate.set(candidate, anchor);
  }
  // #1866: a resource is a target only where an expedition could claim it, judged by the outpost rule itself on the
  // tile as this civilization remembers it. An expedition sent to unresearched Battery Minerals stood on them for 60+
  // rounds, holding the primary plan; one sent to an enemy-held resource could never claim it either.
  const outpostClaimant = {
    civId,
    completedTechs: actor.techState.completed,
    cityTerritoryKeys: getCityTerritoryKeys(state, actor.cities),
  };
  for (const resource of perception.knownResources.filter(entry => {
    const key = hexKey(entry.position);
    const known = knownMap.tiles[key];
    return known !== undefined && getOutpostSiteDenial(known, outpostClaimant, key) === null;
  })) {
    const anchor = nearestAnchor(resource.position);
    const travelTurns = Math.ceil(distance(state, anchor, resource.position) / 3);
    const candidate: AIObjectiveCandidate = {
      objective: 'secure-resource',
      target: {
        kind: 'resource',
        resource: resource.resource,
        position: { ...resource.position },
      },
      theaterId: `local:${resource.position.q},${resource.position.r}`,
      travelTurns,
      strategicValue: Math.max(0, Math.min(100, 55 + posture.resourceBias)),
      expectedLossRatio: 0,
      supplyDistance: travelTurns,
      explicitDistantReasons: [],
      requiredRoles: { 'resource-expedition': 1 },
    };
    candidates.push(candidate);
    startByCandidate.set(candidate, anchor);
  }
  const campCandidate = campClearingCandidate(state, actor, perception, trainableTypes);
  if (campCandidate) {
    candidates.push(campCandidate.candidate);
    startByCandidate.set(campCandidate.candidate, campCandidate.anchor);
  }
  // #1064: expansion is a real objective, not an administrative side-channel. With no
  // settler this candidate is ineligible (missingRoles) but still reports `settlement`,
  // which becomes an objective-readiness demand and makes the settler buildable. With a
  // settler it becomes a plan and the settler is assigned to it.
  if (perception.ownCities.length < getExpansionCitySoftCap(personality.expansionDrive)) {
    // BUG FOUND VIA INTEGRATION TESTING (not caught by unit tests): perception.knownCities
    // is built ONLY from OTHER civs' cities the actor has observed -- the actor's own live
    // separately in perception.ownCities. Omitting them here let a belief-layer site win
    // one tile from the civ's own capital (its highest-scoring neighbourhood, since nothing
    // else competed), which is always illegal under MIN_CITY_CENTER_DISTANCE -- and because
    // scoring never re-checks legality, the SAME illegal site was regenerated as "best"
    // every round, permanently freezing the assigned settler (found-city refused,
    // move-to-self is a zero-length path). A live 25-round determinism run caught this;
    // no isolated unit test exercised the real perception.knownCities/ownCities split.
    // #1107: visible city-states count toward the canonical founding distance.
    // The belief layer once re-proposed an illegal site two tiles from a city-state.
    const knownCityPositions = [
      ...perception.ownCities.map(city => city.position),
      ...perception.knownCities.flatMap(city => city.position ? [city.position] : []),
      ...Object.values(state.minorCivs).flatMap(minorCiv => {
        const city = state.cities[minorCiv.cityId];
        return city && isVisible(actor.visibility, city.position) ? [city.position] : [];
      }),
      // A settler standing on a tile learns why it cannot found there: the player's own
      // found-city refusal names the city that is too close. A city out of sight (3 tiles
      // away, in fog, beyond the settler's 2-tile vision) was otherwise unknown to belief,
      // so the refused site was re-chosen as best every round and the settler never moved.
      ...perception.ownUnits
        .filter(unit => unit.type === 'settler' && !unit.transportId)
        .flatMap(unit => getCityFoundingBlockers(state, unit.position))
        .flatMap(blocker => {
          const city = blocker.cityId ? state.cities[blocker.cityId] : undefined;
          return city ? [city.position] : [];
        }),
    ];
    for (const site of getKnownExpansionSites(
      knownMap,
      knownCityPositions,
      operationalAnchors,
      EXPANSION_SITE_SHORTLIST,
      !civHasCoastalCity(state, civId),
      currentExpandTarget?.anchor,
    )) {
      const anchor = nearestAnchor(site.anchor);
      const travelTurns = Math.ceil(distance(state, anchor, site.anchor) / 2);
      const candidate: AIObjectiveCandidate = {
        objective: 'expand',
        target: {
          kind: 'region',
          id: `settle:${hexKey(site.anchor)}`,
          anchor: { ...site.anchor },
        },
        theaterId: `local:${site.anchor.q},${site.anchor.r}`,
        travelTurns,
        // #1086: posture.expandBias is applied AFTER site selection (see bestExpand
        // below), not per-candidate here -- applying it per-candidate would shift the
        // #1107 anti-thrash switching-margin comparison between two already-viable
        // expand SITES (a site-selection concern), when intent is only meant to bias
        // expand's priority against OTHER objectives, never which specific site wins.
        strategicValue: Math.max(0, Math.min(100, site.score * (0.5 + personality.expansionDrive))),
        expectedLossRatio: 0,
        supplyDistance: travelTurns,
        // Expansion is LOCAL activity. It must never earn scoreObjectiveCandidate's
        // +35 distant-reason bonus.
        explicitDistantReasons: [],
        requiredRoles: { settlement: 1 },
      };
      candidates.push(candidate);
      startByCandidate.set(candidate, anchor);
    }
  }
  const knownUnitTypes = [...trainableTypes, ...perception.ownUnits.map(unit => unit.type)];
  const navalMovementPoints = Math.max(2, ...knownUnitTypes.map(type => UNIT_DEFINITIONS[type])
    .filter(definition => definition?.cargoCapacity)
    .map(definition => definition.movementPoints));
  // A trip only border-obeying units can make (an army) is costed through the borders closed to them, as
  // staffing costs each unit (`travelDeniedOwners`): otherwise an objective walled off by a third civ's closed
  // border is chosen, nothing can be assigned, and its demand trains units every round (lh-veteran-large ai-5,
  // 128 units at 4 cities). The target's own owner stays open: a capture of a peaceful civ's city is the plan
  // that starts that war. A role any exempt unit (settler, expedition, scout, ship) can fill is not walled.
  const closedToArmies = getTerritoryClosedToArmies(state, civId);
  const knownTypes = [...new Set(knownUnitTypes)];
  const borderBoundByRole = new Map<AIStrategicRole, boolean>();
  const roleIsBorderBound = (role: AIStrategicRole): boolean => {
    if (!borderBoundByRole.has(role)) {
      const fillers = knownTypes.filter(type => canUnitFulfillAIStrategicRole(type, role));
      borderBoundByRole.set(role, fillers.length > 0
        && fillers.every(type => BORDER_OBEDIENCE[classifyBorderMover({ type, owner: civId })]));
    }
    return borderBoundByRole.get(role)!;
  };
  const objectiveDeniedOwners = (candidate: AIObjectiveCandidate): ReadonlySet<string> | undefined => {
    if (closedToArmies.size === 0) return undefined;
    const bound = (Object.entries(candidate.requiredRoles) as Array<[AIStrategicRole, number]>)
      .some(([role, count]) => count > 0 && roleIsBorderBound(role));
    if (!bound) return undefined;
    const targetCityId = candidate.objective === 'capture' && candidate.target.kind === 'city'
      ? candidate.target.id
      : undefined;
    const targetOwner = targetCityId
      ? perception.knownCities.find(city => city.id === targetCityId)?.owner
      : undefined;
    if (!targetOwner || !closedToArmies.has(targetOwner)) return closedToArmies;
    return new Set([...closedToArmies].filter(owner => owner !== targetOwner));
  };
  const travelInputs: AIObjectiveTravelCandidate[] = candidates.map(candidate => {
    const { travelTurns: _travelTurns, ...withoutTravel } = candidate;
    return {
      ...withoutTravel,
      deniedOwnerIds: objectiveDeniedOwners(candidate),
      start: { ...startByCandidate.get(candidate)! },
      domain: 'land',
      movementPoints: 2,
      navalMovementPoints,
      completedMovementTechHash: [...actor.techState.completed].sort().join(','),
    };
  });
  // Candidates sharing an anchor reuse its charted departures. Only build the
  // route table when a land path fails and the target is on another landmass.
  // See docs/superpowers/specs/2026-09-13-issue-1066-amphibious-objective-routing-design.md.
  const originRegionKeys = new Set(
    operationalAnchors
      .map(anchor => knownMap.tiles[hexKey(anchor)]?.regionKey)
      .filter((key): key is string => key !== undefined),
  );
  const crossingsByAnchor = new Map<string, Map<string, RegionCrossing[]>>();
  const canStaffCrossing = crossingStaffing(state, perception, knownMap);
  // #1693: a capture that would START a war (a major civ this civ is at peace with and that has not just attacked it)
  // must be worth more than doing nothing. The locality rule measures every candidate against the nearest one, so a
  // lone 25-turn amphibious trip scoring -444 used to be eligible, was chosen, and its plan declared a war the civ then
  // never fought (170 rounds, no capture). A war already under way is unaffected.
  const startsWar = (candidate: AIObjectiveCandidate) => {
    if (candidate.objective !== 'capture' || candidate.target.kind !== 'city') return false;
    const targetId = candidate.target.id;
    // The owner as this civ knows it (the same perception the candidate was built from), never the live record.
    const owner = perception.knownCities.find(city => city.id === targetId)?.owner;
    return owner !== undefined && classifyOwner(owner) === 'major'
      && !actor.diplomacy.atWarWith.includes(owner)
      && !candidate.explicitDistantReasons.includes('retaliate-recent-attack');
  };
  const resolved = resolveObjectiveTravelCandidates(knownMap, travelInputs, (candidate, regionKey) => {
    if (originRegionKeys.has(regionKey)) return [];
    const anchor = hexKey(candidate.start);
    if (!crossingsByAnchor.has(anchor)) {
      crossingsByAnchor.set(anchor, findRegionCrossings(knownMap, originRegionKeys, {
        start: candidate.start,
        landMovementPoints: candidate.movementPoints,
        navalMovementPoints,
      }));
    }
    return crossingsByAnchor.get(anchor)?.get(regionKey) ?? [];
  }).filter(candidate => !startsWar(candidate) || scoreObjectiveCandidate(candidate) > 0)
    // #1866: a crossing is a plan only if a hull this civ owns, or one a city of its could build, can make it over
    // water the civ knows. Persia knew the shore near Persepolis but not the water linking it to its two ports, so a
    // resource plan held the primary slot for 100+ rounds with nothing that could ever carry it.
    .filter(candidate => !candidate.crossing || canStaffCrossing(candidate.crossing));
  // Exactly ONE expand candidate reaches the caller, so the decision trace grows by at
  // most 1 unconditionally -- assertLegalChoices hard-throws above 12 candidates. The
  // shortlist exists only so an unreachable best site falls back to a reachable one.
  // One is also the semantically correct number: a civ has one primaryPlan and, by the
  // incremental settlement demand, at most one settler.
  const rankedExpand = resolved
    .filter(candidate =>
      candidate.objective === 'expand' && Number.isFinite(candidate.travelTurns))
    .sort((left, right) =>
      scoreObjectiveCandidate(right) - scoreObjectiveCandidate(left)
      || targetStableKey(left.target).localeCompare(targetStableKey(right.target)));
  // A settler committed to an in-progress expand site must not get redirected to a
  // marginally-better-scoring one just because fog revealed a few more terrain tiles
  // this round -- site scores are recomputed fresh every round from whatever's
  // currently known, so two close-scoring sites can trade the #1 spot turn to turn
  // with no actual change in legality/reachability. Without this, the settler never
  // completes a single journey: found via #1107's coastal-recovery bias making
  // several previously-uncompetitive coastal sites suddenly compete against EACH
  // OTHER for the top slot, but the underlying "recompute best from scratch every
  // round" behavior predates #1107 and is not specific to coastal sites.
  // getKnownExpansionSites' pinnedAnchor (above) guarantees currentExpandTarget's
  // own site survives its shortlist truncation, so it's always findable here too.
  const stillCommitted = currentExpandTarget
    ? rankedExpand.find(candidate =>
        candidate.target.kind === 'region' && candidate.target.id === currentExpandTarget.id)
    : undefined;
  const bestRankedExpand = rankedExpand[0];
  // Sticky, but not absolutely -- mirrors selectPrimaryPlan's own switchingBonus
  // hysteresis (10 + 20*commitment): a small score gap (fog noise, minor terrain
  // reveals) must not evict a committed target; a LARGE one (a much better site
  // genuinely became known/reachable) must. Without this, once any target
  // qualifies as "still committed" (legal, in reach) it wins forever regardless
  // of how much better another option is. Found via a #1107 Task-7 follow-up:
  // ai-1 stayed on a target scoring 46.75 -- technically in reach via a real
  // wraparound route, not a stale/unreachable pin, so the radius check above
  // correctly kept it -- while three local candidates scoring 71-73 sat
  // completely untried, because "still findable" alone was the only criterion
  // for staying committed.
  const switchingMargin = 10 + 20 * (currentPlan?.commitment ?? 0);
  const bestExpand = stillCommitted
    && bestRankedExpand
    && scoreObjectiveCandidate(stillCommitted) + switchingMargin >= scoreObjectiveCandidate(bestRankedExpand)
    ? stillCommitted
    : bestRankedExpand;
  // #1086: posture.expandBias applies once, to whichever site the (unaffected) #1107
  // stickiness logic above already chose -- biasing expand's priority against sibling
  // capture/secure-resource candidates without ever influencing which expand SITE wins.
  const biasedExpand = bestExpand
    ? { ...bestExpand, strategicValue: Math.max(0, Math.min(100, bestExpand.strategicValue + posture.expandBias)) }
    : bestExpand;
  return [
    ...resolved.filter(candidate => candidate.objective !== 'expand'),
    ...(biasedExpand ? [biasedExpand] : []),
  ];
}

function planTargetPosition(plan: AIStrategicPlan): { q: number; r: number } {
  if ('lastKnownPosition' in plan.target) return plan.target.lastKnownPosition;
  return plan.target.kind === 'resource'
    ? plan.target.position
    : plan.target.anchor;
}

function availableRoleCounts(perception: MajorCivPerception) {
  const roles = [...new Set((Object.keys(UNIT_DEFINITIONS) as Array<keyof typeof UNIT_DEFINITIONS>)
    .flatMap(type => getAIStrategicRoles(type)))];
  return countAIStrategicRoleCapabilities(perception.ownUnits.filter(unit => !unit.transportId),
    Object.fromEntries(roles.map(role => [role, 1])));
}

function hasMissingCriticalRole(
  candidate: AIObjectiveCandidate,
  availableRoles: Partial<Record<AIStrategicRole, number>>,
): boolean {
  return Object.entries(candidate.requiredRoles).some(([role, desired]) =>
    Math.max(0, Math.floor(desired ?? 0)) > (availableRoles[role as AIStrategicRole] ?? 0));
}

function planCandidates(
  candidates: readonly AIObjectiveCandidate[],
  choice: AIObjectiveChoice,
  availableRoles: Partial<Record<AIStrategicRole, number>>,
  trainableInOwnedCities: readonly UnitType[],
): AIPlanCandidate[] {
  const eligibleIds = new Set(choice.eligibleCandidateIds);
  return candidates.flatMap(candidate => {
    const id = `${candidate.objective}:${targetStableKey(candidate.target)}`;
    // A capture operation may be strategically valid before all of its counted force
    // exists. Retaining it in mobilizing lets assignment/production replenish the
    // target-specific deficit instead of dropping the operation until it is too late.
    const incompleteCapture = candidate.objective === 'capture'
      && Number.isFinite(candidate.travelTurns)
      && candidate.travelTurns >= 0
      // A strategic catalog entry is not a production source. Keep a force-short
      // capture operation only when every missing critical role can actually be
      // replenished by one of this civ's current cities. Optional support remains
      // intentionally outside this guard.
      && !(hasMissingCriticalRole(candidate, availableRoles)
        && Object.entries(candidate.requiredRoles).some(([role, desired]) =>
          Math.max(0, Math.floor(desired ?? 0)) > (availableRoles[role as AIStrategicRole] ?? 0)
          && !trainableInOwnedCities.some(type =>
            getAIStrategicRoles(type).includes(role as AIStrategicRole))));
    if (!eligibleIds.has(id) && !incompleteCapture) return [];
    const selected = choice.plan
      && candidate.objective === choice.plan.objective
      && targetStableKey(candidate.target) === targetStableKey(choice.plan.target);
    return [{
      objective: candidate.objective,
      target: candidate.target,
      theaterId: candidate.theaterId,
      score: scoreObjectiveCandidate(candidate),
      reasonCodes: selected
        ? [...choice.plan!.reasonCodes]
        : candidate.explicitDistantReasons.length > 0
          ? [...candidate.explicitDistantReasons]
          : ['nearby-opportunity'],
      requiredRoles: { ...candidate.requiredRoles },
      ...(candidate.supportRoles ? { supportRoles: { ...candidate.supportRoles } } : {}),
      commitment: 0.25,
      targetValid: Number.isFinite(candidate.travelTurns),
      reasonValid: true,
      expectedLossRatio: candidate.expectedLossRatio,
      progress: false,
    }];
  });
}

// Converts CrisisDispatchCandidate (pirate fleets, later hunt foes) into the
// same AIPlanCandidate shape objectiveCandidates() produces, so they compete
// for primaryPlan through the existing selectPrimaryPlan scoring in
// ai-plan-portfolio.ts rather than a parallel decision path.
//
// #1704, #1866: a response that cannot be staffed must leave the primary slot open.
function crisisDispatchPlanCandidates(
  state: GameState,
  civId: string,
  availableRoles: Partial<Record<AIStrategicRole, number>>,
  assessNavalResponse: (target: HexCoord) => 'dispatch' | 'defer' | 'needs-hull',
): {
  candidates: AIPlanCandidate[];
  needsFrontline: boolean;
  navalTargets: Array<{ position: HexCoord; score: number }>;
} {
  let needsFrontline = false;
  const navalTargets: Array<{ position: HexCoord; score: number }> = [];
  const candidates = getCrisisDispatchCandidates(state, civId).flatMap((candidate): AIPlanCandidate[] => {
    const eligible = candidate.kind === 'pirate-fleet'
      ? isPiratePressureEligible(state, civId)
      : isCrisisPressureEligible(state, civId);
    if (!eligible) return [];
    const target: AIPlanCandidate['target'] | null = candidate.kind === 'hunt-camp'
      ? (() => {
        const camp = state.barbarianCamps[candidate.targetCampId];
        return camp ? { kind: 'camp', id: camp.id, lastKnownPosition: { ...camp.position } } : null;
      })()
      : (() => {
        const unit = state.units[candidate.targetUnitId];
        return unit ? { kind: 'unit', id: unit.id, lastKnownPosition: { ...unit.position } } : null;
      })();
    if (!target) return [];
    // A pirate ship, at sea, needs a warship; everything else is fought on land. A hunt's foe can be
    // either: a beast or a camp on land, a pirate hunt's ship at sea.
    const atSea = candidate.kind === 'pirate-fleet'
      || (candidate.kind === 'hunt-foe'
        && UNIT_DEFINITIONS[state.units[candidate.targetUnitId]!.type]?.domain === 'naval');
    const role: AIStrategicRole = atSea ? 'naval-combat' : 'frontline';
    if (atSea) {
      const response = assessNavalResponse(target.lastKnownPosition);
      if (response === 'needs-hull') {
        navalTargets.push({ position: target.lastKnownPosition, score: candidate.score });
      }
      if (response !== 'dispatch') return [];
    } else if ((availableRoles.frontline ?? 0) <= 0) {
      needsFrontline = true;
      return [];
    }
    return [{
      objective: 'repel',
      target,
      theaterId: `local:${target.lastKnownPosition.q},${target.lastKnownPosition.r}`,
      score: candidate.score,
      reasonCodes: [candidate.kind === 'stampede' ? 'visible-stampede' : 'urgent-defense'],
      requiredRoles: { [role]: 1 },
      commitment: 0.25,
      targetValid: true,
      reasonValid: true,
      expectedLossRatio: 0,
      progress: false,
    }];
  });
  return { candidates, needsFrontline, navalTargets };
}

/**
 * #1866: whether a hull this civ owns, or one a city of its could build (`crossingHullProduction`), can make the
 * crossing over water the civ knows. Memoised per crossing, and per hull position within one crossing.
 */
function crossingStaffing(
  state: Readonly<GameState>,
  perception: MajorCivPerception,
  knownMap: GameMap,
): (crossing: RegionCrossing) => boolean {
  const completedTechs = state.civilizations[perception.actorId]?.techState.completed ?? [];
  const hulls = perception.ownUnits.filter(unit => !unit.transportId
    && canUnitFulfillAIStrategicRole(unit.type, 'transport'));
  const byCrossing = new Map<string, boolean>();
  return crossing => {
    const key = `${hexKey(crossing.embarkTile)}>${hexKey(crossing.disembarkTile)}`;
    if (!byCrossing.has(key)) {
      const tried = new Set<string>();
      const owned = hulls.some(hull => {
        const at = `${hull.type}@${hexKey(hull.position)}`;
        if (tried.has(at)) return false;
        tried.add(at);
        return Number.isFinite(transportCrossingTurns(
          knownMap, hull, crossing, completedTechs, getDeniedTerritoryOwners(state, hull)));
      });
      byCrossing.set(key, owned
        || Object.keys(crossingHullProduction(state, perception, knownMap, crossing)).length > 0);
    }
    return byCrossing.get(key)!;
  };
}

/**
 * #1866: the cities whose new hull could make this crossing, by the same measure assignment uses for a hull it
 * already owns (`transportCrossingTurns`), for every transport type whether or not it is researched yet. Production
 * still builds only what is queueable; listing the rest keeps an unresearched hull's demand pulling research
 * (`ai-research.ts` values a missing transport). A port on water that does not reach the crossing over water the
 * civ knows is never listed: Persia (`lh-late-era-medium`) built 34 transports in two such ports while its plan
 * waited for one that could sail.
 */
function crossingHullProduction(
  state: Readonly<GameState>,
  perception: MajorCivPerception,
  knownMap: GameMap,
  crossing: RegionCrossing,
): Record<string, UnitType[]> {
  const owner = perception.actorId;
  const completedTechs = state.civilizations[owner]?.techState.completed ?? [];
  const hullTypes = TRAINABLE_UNITS.map(entry => entry.type)
    .filter(type => canUnitFulfillAIStrategicRole(type, 'transport'));
  const reachesByLaunch = new Map<string, boolean>();
  const eligible: Record<string, UnitType[]> = {};
  for (const city of perception.ownCities) {
    for (const type of hullTypes) {
      const position = findCityUnitSpawnTile(state, { ownerId: owner, unitType: type, stacking: 'same-owner' }, city.position);
      if (!position) continue;
      const launch = `${UNIT_DEFINITIONS[type].waterAccess ?? 'coastal'}@${hexKey(position)}`;
      if (!reachesByLaunch.has(launch)) {
        // A hull is exempt from border obedience (#871), so it has no denied owners to pass.
        reachesByLaunch.set(launch, Number.isFinite(transportCrossingTurns(
          knownMap, { type, owner, position }, crossing, completedTechs, new Set())));
      }
      if (reachesByLaunch.get(launch)) (eligible[city.id] ??= []).push(type);
    }
  }
  return eligible;
}

function reachableCrisisProduction(
  state: GameState,
  perception: MajorCivPerception,
  targets: readonly { position: HexCoord; score: number }[],
  navalTravelTurns: (unit: Pick<Unit, 'owner' | 'type' | 'position'>, to: HexCoord) => number,
): AIForceDemand['eligibleUnitTypesByCity'] {
  if (targets.length === 0) return undefined;
  const owner = perception.actorId;
  const launchOptions = perception.ownCities.flatMap(city =>
    (getQueueableProductionForCity(state, city.id)?.units ?? []).flatMap(({ type }) => {
      if (!getAIStrategicRoles(type).includes('naval-combat')) return [];
      const position = findCityUnitSpawnTile(
        state, { ownerId: owner, unitType: type, stacking: 'same-owner' }, city.position,
      );
      return position ? [{ cityId: city.id, owner, type, position }] : [];
    }));

  for (const { position } of [...targets].sort((left, right) => right.score - left.score)) {
    const eligible: Record<string, UnitType[]> = {};
    for (const launch of launchOptions) {
      if (!Number.isFinite(navalTravelTurns(launch, position))) continue;
      (eligible[launch.cityId] ??= []).push(launch.type);
    }
    if (Object.keys(eligible).length > 0) return eligible;
  }
  return undefined;
}

/**
 * #1693: whether a seen hostile unit can threaten a city at all. A camp's own guard standing on its camp is
 * a garrison, not a raid (raiders that leave it count again), and a ship cannot reach a city with no water
 * beside it. Before this, a camp guard and a sea serpent kept both cities of a civ under "urgent defense"
 * for 90 rounds without ever moving.
 *
 * #1876: and a unit threatens a city only if it can capture or bombard it, the consequences a land defense
 * exists to stop. A pirate ship targets units only and never attacks a city, yet it raised an emergency land
 * defense at an undefended port, where a warrior then outbid the galley that could answer it. A pirate fleet is
 * still answered at sea (the `repel` crisis dispatch); a land force that can take the city keeps its alarm.
 */
function canThreatenCity(
  owner: string,
  type: UnitType,
  position: HexCoord,
  cityIsCoastal: boolean,
  knownCampKeys: ReadonlySet<string>,
): boolean {
  if (!canUnitOccupyCity({ type }) && !isCityBombardmentCapable({ type, owner })) return false;
  if ((UNIT_DEFINITIONS[type]?.domain ?? 'land') === 'naval' && !cityIsCoastal) return false;
  if (owner === 'barbarian' && knownCampKeys.has(hexKey(position))) return false;
  return true;
}

function cityThreats(
  state: Readonly<GameState>,
  civId: string,
  perception: MajorCivPerception,
): AICityThreat[] {
  const actor = state.civilizations[civId];
  if (!actor) return [];
  // #1693: a camp the civ has explored is a structure it remembers, like a city.
  const knownCampKeys = new Set(Object.values(state.barbarianCamps ?? {})
    .filter(camp => getVisibility(actor.visibility, camp.position) !== 'unexplored')
    .map(camp => hexKey(camp.position)));
  return perception.ownCities.flatMap((city, index) => {
    const coastal = isCityCoastal(city, state.map);
    const hostile = perception.units
      .filter(unit =>
        unit.position
        && isAIHostileOwner(state, civId, unit.owner)
        && unit.type
        && hasAICombatRole(unit.type)
        && canThreatenCity(unit.owner, unit.type, unit.position, coastal, knownCampKeys))
      .map(unit => ({
        unit,
        turns: Math.ceil(distance(state, city.position, unit.position!) / 2),
      }))
      .sort((left, right) => left.turns - right.turns)[0];
    if (!hostile) return [];
    return [{
      cityId: city.id,
      position: { ...city.position },
      theaterId: `local:${city.position.q},${city.position.r}`,
      travelTurns: hostile.turns,
      alreadyAttackedTerritory: actor.diplomacy.events.some(event =>
        event.type === 'military_attacked'
        && event.otherCiv === hostile.unit.owner
        && state.turn - event.turn <= 1
        && hostile.turns <= 6),
      captureRisk: Math.max(0, 100 - hostile.turns * 20),
      hostileStrength: hostile.unit.type
        ? UNIT_DEFINITIONS[hostile.unit.type].strength
        : 0,
      isCapital: index === 0,
      isLastCity: perception.ownCities.length === 1,
      threatStillValid: hostile.unit.confidence !== 'rumored',
    }];
  });
}

export function prepareMajorCivStrategicPlan(
  planningSnapshot: Readonly<GameState>,
  civId: string,
): PreparedMajorCivPlan {
  const state = planningSnapshot as GameState;
  const civ = state.civilizations[civId];
  const actorEra = resolveCivilizationEra(civ.techState.completed);
  const perception = buildMajorCivPerception(state, civId);
  const knownMap = buildKnownPathMap(state, civId);
  const knowledge = buildDominationKnowledge(state, civId);
  const personality = resolveCivDefinition(state, civ.civType)?.personality ?? {
    traits: [], warLikelihood: 0.5, diplomacyFocus: 0.5, expansionDrive: 0.5,
  };
  const challenge = resolveOpponentChallenge(state);
  const doctrine = evaluateDominationDoctrine({
    knowledge,
    ownCityCount: perception.ownCities.length,
    personality,
    challenge,
  });
  // #1086: computed early (cityThreats depends only on state/civId/perception, not on
  // doctrine/candidates) so it can feed both the national-intent shock check and its
  // existing later use (unplanned-defense force demand) without a duplicate pass.
  const threats = cityThreats(state, civId, perception);
  const previousIntent = state.opponentAI?.nationalIntentByCiv[civId] ?? null;
  const nationalIntent = resolveNationalIntent({
    turn: state.turn,
    previous: previousIntent,
    perception,
    personality,
    doctrine,
    cityThreats: threats,
    atWarWith: civ.diplomacy.atWarWith,
    challenge,
  });
  const posture = NATIONAL_INTENT_POSTURE[nationalIntent.current];
  const availableResources = getCivAvailableResources(state, civId);
  const trainable = getTrainableUnitsForCiv(
    civ.techState.completed,
    civ.civType,
    availableResources,
  );
  const counterplay = getDominationCounterplay(knowledge);
  const personalityWarTargets = getPersonalityWarTargets(state, civId, perception, personality, posture);
  const candidates = objectiveCandidates(state, civId, perception, knownMap, doctrine, knowledge,
    personality, trainable.map(entry => entry.type), posture, personalityWarTargets);
  const availableRoles = availableRoleCounts(perception);
  // City-specific trainability is only relevant to an actual capture deficit. Most
  // peaceful/no-shortfall turns avoid this per-city production-legality pass entirely.
  const trainableInOwnedCities = candidates.some(candidate =>
    candidate.objective === 'capture' && hasMissingCriticalRole(candidate, availableRoles))
    ? civ.cities.flatMap(cityId => {
      const city = state.cities[cityId];
      if (!city || city.owner !== civId) return [];
      return getTrainableUnitsForCity(
        city,
        civ.techState.completed,
        state.map,
        civ.civType,
        availableResources,
        cityFollowsOwnFaith(state, city),
      ).map(unit => unit.type);
    })
    : [];
  const choice = choosePrimaryObjective({
    actorId: civId,
    turn: state.turn,
    candidates,
    availableRoles,
  });
  const previous = state.opponentAI?.majorCivs[civId] ?? createEmptyMajorCivPortfolio();
  const bestTrainableStrength = Math.max(
    0,
    ...trainable.map(entry => UNIT_DEFINITIONS[entry.type].strength),
  );
  const deployedCombat = perception.ownUnits.filter(unit => hasAICombatRole(unit.type));
  const obsoleteTypes = new Set(
    TRAINABLE_UNITS
      .filter(entry =>
        entry.obsoletedByTech
        && civ.techState.completed.includes(entry.obsoletedByTech))
      .map(entry => entry.type),
  );
  const assignmentProfile = getPreparedAssignmentProfile(state);
  const hasOtherDuty = (unit: Unit) => Boolean(
    unit.workerTask || unit.committedToRouteId || previous.upgradeRoutesByUnitId[unit.id],
  );
  const pathTurns = (
    unit: Pick<Unit, 'owner' | 'type' | 'position'>,
    to: HexCoord,
    deniedOwnerIds?: ReadonlySet<string>,
  ): number => {
    const definition = UNIT_DEFINITIONS[unit.type];
    const path = findPath(unit.position, to, knownMap, definition.domain ?? 'land', {
      unit,
      completedTechs: civ.techState.completed,
      deniedOwnerIds,
    });
    return path
      ? Math.ceil(Math.max(0, path.length - 1) / Math.max(1, definition.movementPoints))
      : Number.POSITIVE_INFINITY;
  };
  const crisisDispatch = crisisDispatchPlanCandidates(state, civId, availableRoles, target => {
    const reachable = perception.ownUnits.filter(unit =>
      !unit.transportId
      && UNIT_DEFINITIONS[unit.type].domain === 'naval'
      && canUnitFulfillAIStrategicRole(unit.type, 'naval-combat')
      && Number.isFinite(pathTurns(unit, target)));
    // #1866: a depleted ship must sail home first (`rankWithdrawals`), so it is as unready as a damaged one.
    if (reachable.some(unit => unit.health >= assignmentProfile.retreatHealthPercent
      && getNavalEnduranceStatus(unit) !== 'depleted' && !hasOtherDuty(unit))) {
      return 'dispatch';
    }
    return reachable.length > 0 ? 'defer' : 'needs-hull';
  });
  const refreshPortfolio = (portfolioCandidates: AIPlanCandidate[]) => refreshMajorCivPortfolio({
    actorId: civId,
    turn: state.turn,
    actorEliminated: !getCivilizationLiveness(state, civId).living,
    portfolio: previous,
    candidates: portfolioCandidates,
    cityThreats: threats,
    ownedCityIds: new Set(perception.ownCities.map(city => city.id)),
    modernization: {
      bestTrainableStrength,
      deployedStrength: Math.max(
        0,
        ...deployedCombat.map(unit => UNIT_DEFINITIONS[unit.type].strength),
      ),
      actorEra,
      globalEra: worldAgeFromNumber(state.era),
      knownRivalMaxStrength: Math.max(
        0,
        ...perception.units
          .filter(unit => unit.type)
          .map(unit => UNIT_DEFINITIONS[unit.type!].strength),
      ),
      obsoleteUnitShare: deployedCombat.length > 0
        ? deployedCombat.filter(unit => obsoleteTypes.has(unit.type)).length / deployedCombat.length
        : 0,
      treasuryCanAct: civ.gold > 0,
    },
  });
  const assignPortfolio = (portfolio: MajorCivPlanPortfolio) => {
    const plans = [
      ...Object.values(portfolio.defensePlansByCityId),
      ...(portfolio.primaryPlan ? [portfolio.primaryPlan] : []),
    ];
    // #1693: plans whose target the scorer reached only across water (it then required a transport). Recomputed from
    // this turn's crossings rather than stored on the plan, so a plan whose target became reachable by land, or whose
    // crossing closed, is costed by the direct route again.
    const amphibiousCrossingByPlanId = new Map<string, RegionCrossing>();
    for (const plan of plans) {
      if ((plan.requiredRoles.transport ?? 0) <= 0) continue;
      const crossing = candidates.find(candidate => candidate.objective === plan.objective
        && targetStableKey(candidate.target) === targetStableKey(plan.target))?.crossing;
      if (crossing) amphibiousCrossingByPlanId.set(plan.id, crossing);
    }
    // #1693: a capture plan against a major civ this civ is at peace with exists to START that war, and the war is
    // declared once the plan advances (`canDeclareWarForPreparedPlan`), which needs assigned units. Costing its units
    // through the target's still-closed border made every route infinite, so none was ever assigned, the plan never
    // advanced, and its unfilled demand trained soldiers without end (111 units at 4 cities). The target's own border
    // counts as open for this estimate only; movement still refuses the crossing until the war exists.
    const warStartingOwnerByPlanId = new Map<string, string>();
    for (const plan of plans) {
      if (plan.objective !== 'capture' || plan.target.kind !== 'city') continue;
      const targetId = plan.target.id;
      const owner = perception.knownCities.find(city => city.id === targetId)?.owner;
      if (owner && classifyOwner(owner) === 'major' && !civ.diplomacy.atWarWith.includes(owner)) {
        warStartingOwnerByPlanId.set(plan.id, owner);
      }
    }
    const travelDeniedOwners = (unit: Parameters<typeof getDeniedTerritoryOwners>[1], plan: AIStrategicPlan): ReadonlySet<string> => {
      const denied = getDeniedTerritoryOwners(state, unit);
      const warTarget = warStartingOwnerByPlanId.get(plan.id);
      if (!warTarget || !denied.has(warTarget)) return denied;
      return new Set([...denied].filter(owner => owner !== warTarget));
    };
    const assignments = assignUnitsToPortfolio({
      portfolio,
      units: perception.ownUnits.map(unit => ({
        id: unit.id,
        type: unit.type,
        health: unit.health,
        experience: unit.experience,
        embarked: Boolean(unit.transportId),
        activeOtherDuty: hasOtherDuty(unit),
        travelTurnsByPlanId: Object.fromEntries(plans.map(plan => {
          const domain = UNIT_DEFINITIONS[unit.type].domain ?? 'land';
          // #871: travel estimates apply the executor's denied set over the actor's known tiles.
          const denied = state.units[unit.id] ? travelDeniedOwners(state.units[unit.id]!, plan) : undefined;
          const direct = pathTurns(unit, plan.rallyPoint ?? planTargetPosition(plan), denied);
          const crossing = amphibiousCrossingByPlanId.get(plan.id);
          if (Number.isFinite(direct) || !crossing) return [plan.id, direct];
          // #1693: a plan the scorer routed across water is staffed along the same crossing: a land unit is costed
          // to the embark tile, a transport to the water beside it. Costing both straight to the target (unreachable
          // for either) meant no unit could ever be assigned, and the unfilled demand ordered more forever.
          if (domain === 'land') return [plan.id, pathTurns(unit, crossing.embarkTile, denied)];
          if (UNIT_DEFINITIONS[unit.type].cargoCapacity === undefined) return [plan.id, direct];
          return [plan.id, transportCrossingTurns(
            knownMap, unit, crossing, civ.techState.completed, travelDeniedOwners(unit, plan),
            perception.ownUnits.some(passenger => passenger.transportId === unit.id),
          )];
        })),
      })),
      profile: assignmentProfile,
      defenseThreatScoreByPlanId: Object.fromEntries(
        Object.values(portfolio.defensePlansByCityId)
          .map(plan => {
            const cityId = plan.target.kind === 'city' ? plan.target.id : '';
            return [
              plan.id,
              threats.find(threat => threat.cityId === cityId)?.captureRisk ?? 0,
            ];
          }),
      ),
      eliminationDefensePlanIds: perception.ownCities.length === 1
        ? Object.values(portfolio.defensePlansByCityId).map(plan => plan.id)
        : [],
      onlyImmediateDefenderUnitIds: perception.ownCities.length === 1
        && Object.keys(portfolio.defensePlansByCityId).length > 0
        && deployedCombat.length === 1
        ? [deployedCombat[0].id]
        : [],
      requiresEmbarkationByPlanId: Object.fromEntries([...amphibiousCrossingByPlanId.keys()].map(planId => [planId, true])),
    });
    return { assignments, amphibiousCrossingByPlanId };
  };
  // #1875: a `repel` is a plan only when the real assignment staffs it. `availableRoles` counts every unembarked unit
  // with the role, but assignment hands units to city defense first (and skips recovering, busy and unreachable ones),
  // so a crisis or camp `repel` could take the one primary slot with nobody assigned. It then displaced a staffed
  // capture whose transport was already at sea: the convoy stopped, and its cargo was put ashore as unplanned.
  // An empty `repel` is dropped and the slot re-chosen; its role asks production for one unit, unless a plan that
  // kept the units already asks for that role (one shortage never orders two units).
  let portfolioCandidates: AIPlanCandidate[] = [
    ...planCandidates(candidates, choice, availableRoles, trainableInOwnedCities),
    ...crisisDispatch.candidates,
  ];
  const crisisCandidates = new Set<AIPlanCandidate>(crisisDispatch.candidates);
  const droppedRepelRoles = new Map<AIStrategicRole, string>();
  let portfolioResult = refreshPortfolio(portfolioCandidates);
  let { assignments, amphibiousCrossingByPlanId } = assignPortfolio(portfolioResult.portfolio);
  for (;;) {
    const primary = portfolioResult.portfolio.primaryPlan;
    if (!primary || primary.objective !== 'repel' || (assignments.assignmentsByPlanId[primary.id]?.length ?? 0) > 0) break;
    const empty = portfolioCandidates.filter(candidate => candidate.objective === 'repel'
      && targetStableKey(candidate.target) === targetStableKey(primary.target));
    if (empty.length === 0) break;
    for (const candidate of empty) {
      const sourceId = crisisCandidates.has(candidate) ? 'crisis-response-readiness' : 'objective-readiness';
      for (const role of Object.keys(candidate.requiredRoles) as AIStrategicRole[]) {
        if (!droppedRepelRoles.has(role)) droppedRepelRoles.set(role, sourceId);
      }
    }
    portfolioCandidates = portfolioCandidates.filter(candidate => !empty.includes(candidate));
    portfolioResult = refreshPortfolio(portfolioCandidates);
    ({ assignments, amphibiousCrossingByPlanId } = assignPortfolio(portfolioResult.portfolio));
  }
  // #1866: a transport a plan asks for must come from a port that can make its crossing (`crossingHullProduction`).
  // With no such port the request stands unfilled instead of training hulls that can never be assigned.
  {
    const crossings = amphibiousCrossingByPlanId;
    assignments = {
      ...assignments,
      forceDemands: assignments.forceDemands.map(demand => {
        if (demand.role !== 'transport') return demand;
        const planCrossings = demand.sourcePlanIds.flatMap(planId => crossings.get(planId) ?? []);
        if (planCrossings.length !== demand.sourcePlanIds.length) return demand;
        const eligible: Record<string, UnitType[]> = {};
        for (const crossing of planCrossings) {
          for (const [cityId, types] of Object.entries(crossingHullProduction(state, perception, knownMap, crossing))) {
            eligible[cityId] = [...new Set([...(eligible[cityId] ?? []), ...types])];
          }
        }
        return { ...demand, eligibleUnitTypesByCity: eligible };
      }),
    };
  }
  const primaryCaptureRequiredRoles = portfolioResult.portfolio.primaryPlan?.objective === 'capture'
    ? portfolioResult.portfolio.primaryPlan.requiredRoles
    : undefined;
  const spyDemand = blocksSpyProcurement(
    civ.diplomacy.atWarWith,
    portfolioResult.portfolio.primaryPlan,
    nationalIntent.current,
  ) ? [] : spyProcurementDemand(state, perception);
  const locatedRivals = new Set(perception.knownCities.filter(city => city.position).map(city => city.owner));
  const knownRivals = perception.knownCivIds.filter(owner => classifyOwner(owner) === 'major');
  const seekNavalReconnaissance = state.turn > 5
    && civ.diplomacy.atWarWith.length === 0
    // A distant independent threat is commonly visible for dozens of rounds. Existing
    // defense assignments and production priority get first refusal on units and queues.
    && (personality.warLikelihood >= 0.55 || personality.expansionDrive >= 0.65)
    && (knownRivals.length === 0 || knownRivals.some(owner => !locatedRivals.has(owner)));
  const crisisProduction = reachableCrisisProduction(state, perception, crisisDispatch.navalTargets, pathTurns);
  const isUnexploredByCiv = (coord: HexCoord) => getVisibility(civ.visibility, coord) === 'unexplored';
  // #1934: a civ alone on its landmass meets no one on foot, so for every personality one ocean ship goes looking while
  // the sea it could sail from its ports is not all seen (lh-standard-medium: no AI met the island player in 300
  // rounds). The older reason, a rival known but not located, still asks too.
  const navalScoutHull = trainable.find(unit => isNavalReconnaissanceHull(unit.type))?.type;
  const navalReconnaissanceDemand = navalScoutHull
    && !crisisProduction
    && !assignments.forceDemands.some(demand => demand.role === 'naval-combat' && demand.missing > 0)
    && !perception.ownUnits.some(unit => isNavalReconnaissanceHull(unit.type))
    && civHasCoastalCity(state, civId)
    && !perception.ownCities.some(city => city.productionQueue.some(item => isNavalReconnaissanceHull(item as UnitType)))
    && (seekNavalReconnaissance || findSeaFrontier(
      knownMap,
      perception.ownCities.map(city => city.position),
      isUnexploredByCiv,
      navalScoutHull,
    ) !== null)
    ? incrementalDemandSeed('naval-combat', NAVAL_RECONNAISSANCE_SOURCE_ID, 45, 0, 1)
    : [];
  // #1866: one scout at a time, for every personality and difficulty, while the civ's own known map still shows land it
  // can walk to and has never seen. Without it, exploration was left to idle soldiers leashed to 8 tiles of home, so a
  // civ never met neighbours further away and never weighed a war against them. Like port scouting, it waits while a
  // reachable crisis needs this civ's production. The frontier search runs only when the civ has no scout owned or queued.
  // #1934: a rival this civ wants to fight but has never seen the army of cannot be warned (a tribute demand needs an
  // observed army), so a scout goes to look at its city first. That need asks for a scout too.
  const warScout = chooseWarScoutTarget(state, civId, perception, knownMap, personalityWarTargets,
    perception.ownUnits.filter(unit => isLandPathfinderHull(unit.type) && !unit.transportId).map(unit => unit.position));
  const landReconnaissanceDemand = !crisisProduction
    && trainable.some(unit => isLandPathfinderHull(unit.type))
    && !perception.ownUnits.some(unit => isLandPathfinderHull(unit.type))
    && !perception.ownCities.some(city => city.productionQueue.some(item => isLandPathfinderHull(item as UnitType)))
    && (warScout !== null || findLandFrontier(
      knownMap,
      perception.ownCities.map(city => city.position),
      isUnexploredByCiv,
    ) !== null)
    ? incrementalDemandSeed('recon', LAND_RECONNAISSANCE_SOURCE_ID, 45, 0, 1)
    : [];
  // #1693: a land combat unit no plan claims this round is a reserve the overflow demand can draw on.
  const assignedOrRecovering = new Set([
    ...Object.values(assignments.assignmentsByPlanId).flat(),
    ...assignments.recoveryUnitIds,
  ]);
  const freeScouts = perception.ownUnits
    .filter(unit => isLandPathfinderHull(unit.type) && !assignedOrRecovering.has(unit.id) && !unit.transportId);
  // The nearest free scout goes to look, even off a journey to the frontier; none goes while one already stands
  // within sight of the city or is on its way there.
  const warScoutJourneys = warScout && !freeScouts.some(unit =>
    mapDistance(state.map, unit.position, warScout.cityPosition) <= WAR_SCOUT_SIGHT_RANGE
    || (unit.automation?.mode === 'journey' && hexKey(unit.automation.destination) === hexKey(warScout.destination)))
    ? [...freeScouts]
      .sort((left, right) => mapDistance(state.map, left.position, warScout.destination)
        - mapDistance(state.map, right.position, warScout.destination) || left.id.localeCompare(right.id))
      .slice(0, 1)
      // A scout already standing there explores from it instead, revealing land nearer the city.
      .filter(unit => hexKey(unit.position) !== hexKey(warScout.destination))
      .map(unit => ({ unitId: unit.id, destination: { ...warScout.destination } }))
    : [];
  // #1934: a free ocean ship sails to the nearest unexplored edge of the sea, however far from home, and on arrival is
  // sent to the next. The older port scouting stepped it only within 24 tiles of home, so once that ring was seen it lay
  // in port for the rest of the game.
  const seaScoutJourneys = perception.ownUnits
    .filter(unit => isNavalReconnaissanceHull(unit.type) && !assignedOrRecovering.has(unit.id)
      && unit.automation?.mode !== 'journey' && !(unit.cargoUnitIds?.length))
    .flatMap(unit => {
      const frontier = findSeaFrontier(knownMap, [unit.position], isUnexploredByCiv, unit.type);
      return frontier && hexKey(frontier) !== hexKey(unit.position) ? [{ unitId: unit.id, destination: frontier }] : [];
    });
  const pathfinderJourneys = [...warScoutJourneys, ...seaScoutJourneys, ...freeScouts.flatMap(unit => {
    if (warScoutJourneys.some(journey => journey.unitId === unit.id)) return [];
    if (unit.automation?.mode === 'journey') return [];
    const frontier = findLandFrontier(knownMap, [unit.position], isUnexploredByCiv);
    return frontier && mapDistance(state.map, unit.position, frontier) > EXPLORE_TARGET_SEARCH_RADIUS
      ? [{ unitId: unit.id, destination: frontier }]
      : [];
  })];
  const freeFrontlineUnits = countHomeGuardUnits(perception.ownUnits.filter(unit =>
    !unit.transportId
    && !assignedOrRecovering.has(unit.id)
    && !unit.workerTask
    && !unit.committedToRouteId));
  const demandSeeds: PreparedForceDemandSeed[] = [
      ...navalReconnaissanceDemand,
      ...landReconnaissanceDemand,
      // #1064: a readiness demand means "I own ZERO units of role R, so I cannot even
      // consider this objective". Owning one satisfies it. Before this it re-seeded
      // desired:1/assigned:0 every turn, and residualDemands only discounts QUEUED
      // units -- so a persistent readiness role produced one unit per turn forever.
      ...Object.entries(choice.demands).flatMap(([role, desired]) => {
        // An incomplete capture candidate is retained as a real mobilizing plan.
        // Its assignment shortage already owns production for its critical roles;
        // adding the generic pre-plan readiness seed here would count the same
        // frontline/capture gap twice and queue an unnecessary second unit.
        if (
          primaryCaptureRequiredRoles
          && (primaryCaptureRequiredRoles[role as AIStrategicRole] ?? 0) > 0
        ) {
          return [];
        }
        return incrementalDemandSeed(
          role as AIForceDemand['role'],
          'objective-readiness',
          90,
          availableRoles[role as keyof typeof availableRoles] ?? 0,
          desired ?? 0,
        );
      }),
      // #1064: workers have the production gap but not the execution gap -- basic-ai's
      // idle-worker loop already tasks them. Bounded by city count so a wide empire
      // does not turn into a worker farm.
      ...incrementalDemandSeed(
        'worker',
        'worker-infrastructure',
        40,
        perception.ownUnits.filter(unit =>
          !unit.transportId && getAIStrategicRoles(unit.type).includes('worker')).length,
        Math.min(perception.ownCities.length, WORKER_SOFT_CAP),
      ),
      ...(crisisDispatch.needsFrontline
        ? incrementalDemandSeed('frontline', 'crisis-response-readiness', 90, 0, 1)
        : []),
      // #1875: a `repel` dropped because assignment staffed it with nobody asks for one unit, unless the request
      // above or a plan that kept the units already asks for that role. Never a hull: a pirate response orders a
      // ship only through `naval-crisis-readiness`, from a port that can reach the pirates (#1866).
      ...[...droppedRepelRoles]
        .filter(([role]) => role !== 'naval-combat'
          && !(role === 'frontline' && crisisDispatch.needsFrontline)
          && !assignments.forceDemands.some(demand => demand.role === role && demand.missing > 0))
        .sort(([left], [right]) => left.localeCompare(right))
        .flatMap(([role, sourceId]) => incrementalDemandSeed(role, sourceId, 90, 0, 1)),
      // #1480: the buyer half of the commerce pipeline needs a trader to exist before it can
      // spend anything, and nothing else ever asked production for one. Same incremental,
      // city-bounded shape as workers, and only while real work is material-blocked with at
      // least one legally permitted partner.
      ...tradeProcurementDemand(state, perception),
      ...spyDemand,
      ...dominationCounterplayDemandSeeds(counterplay?.forceDemand ?? null, freeFrontlineUnits),
      // Units the counterplay reserve already counts cannot also cover an overflow city.
      ...defenseOverflowDemandSeeds(
        portfolioResult.unplannedDefenseCityIds,
        Math.max(0, freeFrontlineUnits - (counterplay ? 1 : 0)),
      ),
      ...observedArmorDemand(state, perception, getPreparedAssignmentProfile(state)),
      ...observedAirDefenseDemand(state, perception),
  ];
  const plannedDemands = mergePreparedForceDemands(assignments.forceDemands, demandSeeds);
  // #1704: a standing home guard, one unit at a time, so a civ at peace is not undefended. It is a
  // floor, not an addition: while a plan or a threat is already short a frontline unit, that request
  // stands alone, so one shortage never orders two units.
  const demandsWithHomeGuard = plannedDemands.some(demand => demand.role === 'frontline' && demand.missing > 0)
    ? plannedDemands
    : mergePreparedForceDemands(assignments.forceDemands, [
      ...demandSeeds,
      ...incrementalDemandSeed(
        'frontline',
        HOME_GUARD_SOURCE_ID,
        HOME_GUARD_PRIORITY,
        countHomeGuardUnits(perception.ownUnits),
        // One per city plus the roamer that keeps exploring (`HOME_GUARD_ROAMERS`, ai-home-guard.ts).
        Math.min(perception.ownCities.length + HOME_GUARD_ROAMERS, HOME_GUARD_SOFT_CAP),
      ),
    ]);
  // A response requests one hull from a reachable port. An active naval shortage
  // already owns the production slot for this role.
  const forceDemands = crisisProduction
    && !demandsWithHomeGuard.some(demand => demand.role === 'naval-combat' && demand.missing > 0)
    ? mergePreparedForceDemands(demandsWithHomeGuard, [{
      role: 'naval-combat', sourceId: NAVAL_CRISIS_READINESS_SOURCE_ID, priority: 90,
    }]).map(demand => demand.role === 'naval-combat'
      ? { ...demand, eligibleUnitTypesByCity: crisisProduction }
      : demand)
    : demandsWithHomeGuard;
  const preparedAssignments = {
    ...assignments,
    forceDemands,
  };

  // #1086: one 'intent' trace per civ per round, alongside (not replacing) the existing
  // 'objective' trace -- see design doc §8. The shared assertLegalChoices contract
  // (tests/simulation/ai-playability-fixture.ts) requires selectedId to always resolve
  // to an eligible candidate entry, so `recover` -- shock-forced, with no comparative
  // score among the four ambition intents -- still gets its own entry (mandatory: no
  // numeric score is fabricated, mirroring how mandatory tactical actions in
  // ai-tactics.ts skip scoring entirely).
  const intentTrace: AIDecisionTrace = createAIDecisionTrace({
    actorId: civId,
    turn: state.turn,
    decision: 'intent',
    selectedId: nationalIntent.current,
    candidates: nationalIntent.current === 'recover'
      // A finite sentinel, not Infinity -- traces must stay plain JSON-serializable
      // data (JSON.stringify(Infinity) === 'null', which would corrupt any
      // JSON-round-trip comparison of this trace).
      ? [{ id: 'recover', score: Number.MAX_SAFE_INTEGER, eligible: true, reasonCodes: nationalIntent.reasonCodes }]
      : Object.entries(scoreIntents({ perception, personality, doctrine, cityThreats: threats, atWarWith: civ.diplomacy.atWarWith }))
        .map(([id, score]) => ({
          id,
          score,
          eligible: true,
          reasonCodes: nationalIntent.current === id ? nationalIntent.reasonCodes : [],
        })),
  });

  return {
    civId,
    perception,
    portfolio: preparedAssignments.portfolio,
    assignments: preparedAssignments,
    forceDemands,
    traces: [choice.trace, intentTrace],
    nationalIntent,
    seekNavalReconnaissance,
    pathfinderJourneys,
    primaryCrossing: preparedAssignments.portfolio.primaryPlan
      ? amphibiousCrossingByPlanId.get(preparedAssignments.portfolio.primaryPlan.id)
      : undefined,
    settlementSite: sideSettlementSite(candidates, preparedAssignments.portfolio.primaryPlan),
  };
}

/**
 * #1693: expansion needs only a settler, which no other plan uses, yet it competed for the one primary plan.
 * ai-3 in `lh-late-era-medium` kept a settler idle beside its one city for ~150 rounds while a resource plan and
 * then a 35-round `repel` held the slot, so the city never grew and research stalled. The site comes from the
 * same fog-bounded candidate list the primary choice reads; legality is still `canFoundCityAt` on arrival.
 */
export function sideSettlementSite(
  candidates: readonly AIObjectiveCandidate[],
  primaryPlan: AIStrategicPlan | null,
): { id: string; anchor: HexCoord } | null {
  if (primaryPlan?.objective === 'expand') return null;
  const expand = candidates.find(candidate =>
    candidate.objective === 'expand'
    && candidate.target.kind === 'region'
    && Number.isFinite(candidate.travelTurns));
  return expand && expand.target.kind === 'region'
    ? { id: expand.target.id, anchor: { ...expand.target.anchor } }
    : null;
}
