import type { GameState, UnitType } from './ai-perception';
import type { AIStrategicPlan, AIStrategicRole, NationalIntentState } from '@/core/types/ai';
import { HOME_GUARD_ROAMERS } from './ai-home-guard';
import { hasAITradeProcurementNeed } from './ai-trade-strategy';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { UNIT_CLASS_BY_TYPE } from '@/systems/unit-modifier-definitions';
import type { MajorCivPerception } from './ai-perception';
import type { AIForceDemand } from './ai-unit-assignment';
import {
  canUnitFulfillAIStrategicRole,
  getAIStrategicRoles,
  LAND_RECONNAISSANCE_SOURCE_ID,
  NAVAL_RECONNAISSANCE_SOURCE_ID,
} from '@/systems/unit-strategic-roles';
import { ESPIONAGE_PROCUREMENT_SOURCE_ID, hasQueuedAISpy } from './ai-production';
import { isAIHostileOwner } from './ai-hostility';
import { OPPONENT_CHALLENGE_PROFILES, resolveOpponentChallenge } from '@/systems/opponent-challenge';

export interface PreparedForceDemandSeed {
  role: AIForceDemand['role'];
  sourceId: string;
  priority: number;
  desired?: number;
  assigned?: number;
}

export function getPreparedAssignmentProfile(
  state: Pick<GameState, 'opponentChallenge'>,
) {
  return OPPONENT_CHALLENGE_PROFILES[resolveOpponentChallenge(state)];
}

export function mergePreparedForceDemands(
  assignmentDemands: readonly AIForceDemand[],
  additionalDemands: readonly PreparedForceDemandSeed[],
): AIForceDemand[] {
  const byRole = new Map(assignmentDemands.map(demand => [
    demand.role,
    {
      ...demand,
      sourcePlanIds: [...demand.sourcePlanIds],
    },
  ]));
  for (const addition of additionalDemands) {
    const existing = byRole.get(addition.role) ?? {
      role: addition.role,
      desired: 0,
      assigned: 0,
      missing: 0,
      priority: 0,
      sourcePlanIds: [],
    };
    // #1934: a plan demand's city restriction covers only the plans' shortfall; any city may serve a seed.
    // A seed that asks for nothing lifts nothing, and one that does ask brings only its own shortage when no city can
    // serve the plans': a home guard joined to an unreachable capture reopened the capture's order to every city.
    const desired = Math.max(0, Math.floor(addition.desired ?? 1));
    const assigned = Math.max(0, Math.floor(addition.assigned ?? 0));
    if (desired > assigned) {
      if (existing.landUnreachable) existing.desired = existing.assigned;
      delete existing.landUnitExcludedCityIds;
      delete existing.landUnreachable;
    }
    existing.desired += desired;
    existing.assigned += assigned;
    existing.missing = Math.max(0, existing.desired - existing.assigned);
    existing.priority = Math.max(existing.priority, addition.priority);
    existing.sourcePlanIds = [...new Set([
      ...existing.sourcePlanIds,
      addition.sourceId,
    ])].sort();
    byRole.set(addition.role, existing);
  }
  return [...byRole.values()].sort((left, right) =>
    right.priority - left.priority || left.role.localeCompare(right.role));
}

/**
 * #1064 -- an INCREMENTAL demand: "one more R, up to `cap`".
 *
 * `desired = min(owned + 1, cap)` and `assigned = owned`, so the merged `missing` is
 * structurally 0 or 1. A standing force can never be requested in a single round, and
 * a demand can never outrun the units that satisfy it -- which is exactly the failure
 * that made a persistent readiness role produce one unit per turn forever.
 *
 * Returns [] once already OVER the cap (owned > cap) so callers stay declarative.
 * Exactly AT the cap still emits a satisfied entry (desired === assigned === cap,
 * so missing === 0) rather than [] -- an off-by-one here would make a demand
 * disappear right at the boundary instead of reading as satisfied.
 */
export function incrementalDemandSeed(
  role: AIForceDemand['role'],
  sourceId: string,
  priority: number,
  owned: number,
  cap: number,
): PreparedForceDemandSeed[] {
  const held = Math.max(0, Math.floor(owned));
  const ceiling = Math.max(0, Math.floor(cap));
  if (held > ceiling) return [];
  return [{ role, sourceId, priority, desired: Math.min(held + 1, ceiling), assigned: held }];
}

/**
 * #1875: a `repel` dropped because assignment staffed it with nobody asks for one unit of each of its roles, unless a
 * crisis readiness request or a plan that kept the units already asks for that role (one shortage never orders two
 * units). Never a hull: a pirate response orders a ship only through `naval-crisis-readiness`, from a port that can
 * reach the pirates (#1866).
 *
 * #1934: nor while a unit with the role is free. Assignment would have staffed the repel with it, so nothing can reach
 * the target, and a unit trained for it could not either. Counting none owned, an unreachable hunt camp ordered one
 * more frontline unit every round: lh-standard-medium's ai-2 fielded 179 units at five cities.
 */
export function droppedRepelDemandSeeds(
  droppedRepelRoles: ReadonlyMap<AIStrategicRole, string>,
  context: {
    crisisNeedsFrontline: boolean;
    forceDemands: readonly AIForceDemand[];
    freeUnits: readonly { type: UnitType }[];
  },
): PreparedForceDemandSeed[] {
  return [...droppedRepelRoles]
    .filter(([role]) => role !== 'naval-combat'
      && !(role === 'frontline' && context.crisisNeedsFrontline)
      && !context.forceDemands.some(demand => demand.role === role && demand.missing > 0))
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([role, sourceId]) => incrementalDemandSeed(role, sourceId, 90,
      context.freeUnits.filter(unit => canUnitFulfillAIStrategicRole(unit.type, role)).length, 1));
}

/**
 * #1693: a threatened city that got no defense plan (the portfolio holds at most four) asks for one
 * frontline unit, unless the civilization already holds a free one. Before this each overflow city asked
 * for a unit every round with nothing counted against it; the unit belonged to no plan, went exploring and
 * the city asked again: a five-city civ at war trained 200 pikemen. Free units are matched to cities in
 * the given order, one each.
 */
export function defenseOverflowDemandSeeds(
  cityIds: readonly string[],
  freeFrontlineUnits: number,
): PreparedForceDemandSeed[] {
  let free = Math.max(0, Math.floor(freeFrontlineUnits));
  return cityIds.map(cityId => {
    const covered = free > 0 ? 1 : 0;
    free -= covered;
    return {
      role: 'frontline' as const,
      sourceId: `${DEFENSE_OVERFLOW_SOURCE_PREFIX}${cityId}`,
      priority: 600,
      desired: 1,
      assigned: covered,
    };
  });
}

/**
 * #1693: a Domination counterplay reserve is one free frontline unit, not one more every round. It used to be
 * `desired: 1` with nothing counted against it, the same shape as the overflow demand.
 */
export function dominationCounterplayDemandSeeds(
  forceDemand: Omit<PreparedForceDemandSeed, 'desired' | 'assigned'> | null,
  freeFrontlineUnits: number,
): PreparedForceDemandSeed[] {
  if (!forceDemand) return [];
  return [{ ...forceDemand, desired: 1, assigned: Math.min(1, Math.max(0, Math.floor(freeFrontlineUnits))) }];
}

/** Most workers an empire will ever ask for, regardless of city count. */
export const WORKER_SOFT_CAP = 4;

/**
 * #1704: one land combat unit per city, up to this many, is asked for even at peace. Before it, a
 * combat unit was demanded only by a defense plan (a *visible* threat), an objective or an observed
 * enemy capability, so an unthreatened AI kept its starting warrior for the whole game: a measured
 * five-city empire fielded one warrior at turn 70 while its cities idled. Difficulty-invariant.
 */
export const HOME_GUARD_SOFT_CAP = 6;
/** Below settlement and objective readiness (90), above worker infrastructure (40). */
export const HOME_GUARD_PRIORITY = 60;
export const HOME_GUARD_SOURCE_ID = 'home-guard';
export const CONCURRENT_EXPANSION_SOURCE_ID = 'concurrent-expansion';
export const CONCURRENT_EXPANSION_MAX_TRAVEL_TURNS = 8;

/**
 * #1956: multi-slot strategic portfolio — on Standard and Veteran, expansion does not starve
 * behind a single primary slot when a civ is at peace with majors, still below its expansion
 * soft cap, has a nearby reachable land site, no active city-defense crisis, and is not in
 * recovery. Explorer stays gentle.
 */
type DemandChallenge = ReturnType<typeof resolveOpponentChallenge>;

export function concurrentExpansionDemandSeeds(params: {
  challenge: DemandChallenge;
  atMajorWar: boolean;
  settlementSite: { id: string } | null;
  candidates: readonly { objective: string; target: { kind: string; id?: string }; travelTurns: number }[];
  hasUrgentDefense: boolean;
  intent: NationalIntentState['current'];
  ownCityCount: number;
  expansionSoftCap: number;
  hasReadinessSettlementDemand: boolean;
  availableSettlers: number;
}): PreparedForceDemandSeed[] {
  if (params.challenge !== 'standard' && params.challenge !== 'veteran') return [];
  if (params.atMajorWar || !params.settlementSite || params.hasUrgentDefense) return [];
  if (params.intent === 'recover' || params.ownCityCount >= params.expansionSoftCap) return [];
  if (params.hasReadinessSettlementDemand) return [];
  const hasNearbySite = params.candidates.some(candidate =>
    candidate.objective === 'expand'
    && candidate.target.kind === 'region'
    && candidate.target.id === params.settlementSite!.id
    && candidate.travelTurns <= CONCURRENT_EXPANSION_MAX_TRAVEL_TURNS);
  if (!hasNearbySite) return [];
  return incrementalDemandSeed(
    'settlement',
    CONCURRENT_EXPANSION_SOURCE_ID,
    params.challenge === 'veteran' ? 68 : 65,
    params.availableSettlers,
    1,
  );
}

/**
 * #1704 / #1956: standing home-guard demand. At peace (and on Explorer), asks for one guard
 * per city plus the roamer up to `HOME_GUARD_SOFT_CAP`. On Standard and Veteran during a major
 * war, if any owned city lacks a land combat unit on its tile (and the civ is below the unit
 * excess cushion), raises priority to 85 and asks for one guard per ungarrisoned city.
 */
export function homeGuardDemandSeeds(params: {
  challenge: DemandChallenge;
  atMajorWar: boolean;
  perception: MajorCivPerception;
  /** #1934: the units that count as guarding (a soldier away on an attack does not). Defaults to every own unit. */
  guardUnits?: readonly { type: UnitType; transportId?: string }[];
}): PreparedForceDemandSeed[] {
  const { challenge, atMajorWar, perception } = params;
  const guardUnits = params.guardUnits ?? perception.ownUnits;
  const landCombatTileKeys = atMajorWar && (challenge === 'standard' || challenge === 'veteran')
    ? new Set(
        perception.ownUnits
          .filter(unit => !unit.transportId
            && UNIT_DEFINITIONS[unit.type].strength > 0
            && (UNIT_DEFINITIONS[unit.type].domain ?? 'land') === 'land')
          .map(unit => `${unit.position.q},${unit.position.r}`),
      )
    : null;
  const garrisonedAtWarCount = landCombatTileKeys
    ? perception.ownCities.filter(city => landCombatTileKeys.has(`${city.position.q},${city.position.r}`)).length
    : 0;
  const needsWarGarrison = landCombatTileKeys !== null
    && garrisonedAtWarCount < perception.ownCities.length
    && perception.ownUnits.length < perception.ownCities.length * 4 + 4;
  return incrementalDemandSeed(
    'frontline',
    HOME_GUARD_SOURCE_ID,
    needsWarGarrison ? 85 : HOME_GUARD_PRIORITY,
    needsWarGarrison ? garrisonedAtWarCount : countHomeGuardUnits(guardUnits),
    needsWarGarrison
      ? perception.ownCities.length
      : Math.min(perception.ownCities.length + HOME_GUARD_ROAMERS, HOME_GUARD_SOFT_CAP),
  );
}

/** Land units that can hold or take ground: what a home guard is counted in. */
export function countHomeGuardUnits(units: readonly { type: UnitType; transportId?: string }[]): number {
  return units.filter(unit => {
    const definition = UNIT_DEFINITIONS[unit.type];
    if (!definition || definition.strength <= 0 || (definition.domain ?? 'land') !== 'land') return false;
    const roles = getAIStrategicRoles(unit.type);
    return roles.includes('frontline') || roles.includes('capture');
  }).length;
}

/**
 * #1934: the units that count toward the home guard. At war with a major civ, a soldier a plan has sent anywhere but to
 * defend is not guarding: lh-veteran-small's player seat held 12 soldiers at 5 cities with 5 out on a capture, so the
 * guard looked complete and nobody was asked for while cities stood empty. At peace every soldier counts, as before.
 */
export function homeGuardUnits<T extends { id: string; type: UnitType; transportId?: string }>(
  units: readonly T[],
  plans: readonly (Pick<AIStrategicPlan, 'id' | 'objective'> | null)[],
  assignmentsByPlanId: Readonly<Record<string, readonly string[]>>,
  atWarWithMajor: boolean,
): T[] {
  if (!atWarWithMajor) return [...units];
  const away = new Set(plans.flatMap(plan => plan && plan.objective !== 'defend' ? assignmentsByPlanId[plan.id] ?? [] : []));
  return units.filter(unit => !away.has(unit.id));
}

/**
 * #1480: one trader per this many cities, matching `getAITradeRouteDemand`'s
 * `max(1, ceil(cities / 3))` procurement-route target.
 *
 * `src/ai/ai-trade-strategy.ts` could already rank known sellers, price a route and write standing
 * orders, and `basic-ai.ts` could establish a procurement route and attach those terms — but no AI
 * demand ever asked production for a trade unit, so `hasAITradeRole` never matched, `idleCaravans`
 * was always empty, and that entire buyer half of the #1514 commerce strategy was unreachable.
 * Measured on `lh-late-era-medium`: zero AI civs owned a trade unit in 750 civ-round samples.
 *
 * Deliberately incremental and capped, not a standing roster: `incrementalDemandSeed` keeps the
 * merged `missing` at 0 or 1, so this can never become a trader farm, and the demand disappears
 * once the cap is reached or the material need is resolved.
 */
export const TRADE_ROUTES_PER_CITIES = 3;
export const TRADE_PROCUREMENT_DEMAND_PRIORITY = 30;

export function blocksSpyProcurement(
  atWarWith: readonly string[],
  primaryPlan: AIStrategicPlan | null,
  intent: NationalIntentState['current'],
): boolean {
  return atWarWith.length > 0 || primaryPlan?.objective === 'capture' || intent === 'dominate';
}

/**
 * #1722: the AI's espionage roster ceiling. One operative can defend the capital while a
 * second operates, but the roster stays deliberately small: #1699 restored bounded peacetime
 * recruitment after an unbounded demand produced a spy farm, and `incrementalDemandSeed`
 * already asks for at most one unit per round. The tech-gated `maxSpies` still applies, so a
 * civ that has not researched a second slot never asks for one.
 */
export const AI_SPY_ROSTER_CAP = 2;

export function spyProcurementDemand(
  state: Readonly<GameState>,
  perception: MajorCivPerception,
): PreparedForceDemandSeed[] {
  const espionage = state.espionage?.[perception.actorId];
  if (!espionage?.maxSpies || perception.ownCities.length === 0) return [];
  if (hasQueuedAISpy(perception.ownCities)) return [];

  // One operative gives the AI access to its mission pipeline. Stationed spies still satisfy
  // demand after their units leave the map -- but a permanently embedded defender must never
  // be the only operative (#1722), so the roster target is two.
  const activeSpies = Object.values(espionage.spies).filter(spy => spy.status !== 'captured').length;
  return incrementalDemandSeed(
    'espionage',
    ESPIONAGE_PROCUREMENT_SOURCE_ID,
    35,
    activeSpies,
    Math.min(espionage.maxSpies, AI_SPY_ROSTER_CAP),
  );
}

export const NAVAL_CRISIS_READINESS_SOURCE_ID = 'naval-crisis-readiness';

/**
 * Force-demand `sourcePlanIds` entries that name a standing, observation-derived need
 * rather than a specific `AIStrategicPlan` -- these are recomputed fresh from world
 * state every round (never carried over from a prior round the way a plan is), so they
 * can never go "stale" the way a persisted plan can and must never be checked against
 * `validPlanIds`. `revalidatePreparedPlan` (`ai-round-scheduler.ts`) is the only other
 * consumer of this taxonomy -- it must treat every one of these, plus every
 * `DOMINATION_THREAT_SOURCE_PREFIX`-prefixed id, as always valid; anything absent from
 * both is assumed to be a real plan id and checked against `validPlanIds` instead.
 *
 * #1116: `worker-infrastructure` was missing from this set (which didn't exist as a
 * shared export yet -- `ai-round-scheduler.ts` hardcoded only `objective-readiness`),
 * so #1064's worker-production demand was silently dropped every single round since it
 * shipped -- no AI civ has ever trained a Worker as a result. `observed-armor` /
 * `remembered-armor` / `observed-air` / `remembered-air` had the identical defect.
 * Add a new entry here (or to `DOMINATION_THREAT_SOURCE_PREFIX`-style prefix handling
 * in `ai-round-scheduler.ts` for a per-target tag) whenever a new plan-agnostic demand
 * source is introduced -- never re-hardcode a string directly in the scheduler.
 */
export const PLAN_AGNOSTIC_DEMAND_SOURCE_IDS: ReadonlySet<string> = new Set([
  'objective-readiness',
  // #1874: the standing home guard (#1704 A1) and a crisis response nobody could carry out (#1704 B7) were
  // both missing, so the live scheduler dropped each whenever it was a demand's only source.
  HOME_GUARD_SOURCE_ID,
  CONCURRENT_EXPANSION_SOURCE_ID,
  'crisis-response-readiness',
  'worker-infrastructure',
  'trade-procurement',
  ESPIONAGE_PROCUREMENT_SOURCE_ID,
  NAVAL_RECONNAISSANCE_SOURCE_ID,
  LAND_RECONNAISSANCE_SOURCE_ID,
  NAVAL_CRISIS_READINESS_SOURCE_ID,
  'observed-armor',
  'remembered-armor',
  'observed-air',
  'remembered-air',
]);

/**
 * Per-target-city plan-agnostic prefix (`ai-round-scheduler.ts` still validates the
 * named city still exists and is still owned by the demanding civ -- unlike the exact
 * sources above, the overflow *target* itself can legitimately go stale).
 */
export const DEFENSE_OVERFLOW_SOURCE_PREFIX = 'defense-overflow:';

/**
 * Per-target-civ plan-agnostic prefix from `ai-domination.ts`'s counterplay demand --
 * recomputed fresh every round from current domination knowledge like the exact
 * sources above, so no further per-target revalidation is needed.
 */
export const DOMINATION_THREAT_SOURCE_PREFIX = 'domination-threat:';

export function observedArmorDemand(
  state: Readonly<GameState>,
  perception: MajorCivPerception,
  profile: ReturnType<typeof getPreparedAssignmentProfile>,
): PreparedForceDemandSeed[] {
  const armor = perception.units.filter(unit =>
    unit.type !== null
      && isAIHostileOwner(state, perception.actorId, unit.owner)
      && UNIT_CLASS_BY_TYPE[unit.type].includes('armor'));
  const visibleArmor = armor.filter(unit => unit.confidence === 'visible');
  const rememberedArmor = armor.filter(unit => unit.confidence === 'remembered');
  const counterCap = Math.max(1, Math.floor(profile.maxPrimaryForce / 3));
  const desired = visibleArmor.length > 0
    ? Math.min(visibleArmor.length, counterCap)
    : rememberedArmor.length > 0 ? 1 : 0;
  if (desired === 0) return [];
  const assigned = perception.ownUnits.filter(unit =>
    getAIStrategicRoles(unit.type).includes('anti-armor')).length;
  return [{
    role: 'anti-armor',
    sourceId: visibleArmor.length > 0 ? 'observed-armor' : 'remembered-armor',
    priority: visibleArmor.length > 0 ? 180 : 80,
    desired,
    assigned,
  }];
}

export function observedAirDefenseDemand(
  state: Readonly<GameState>,
  perception: MajorCivPerception,
): PreparedForceDemandSeed[] {
  const hostileAir = perception.units.filter(unit => unit.type !== null
    && isAIHostileOwner(state, perception.actorId, unit.owner)
    && UNIT_DEFINITIONS[unit.type].domain === 'air'
    && UNIT_DEFINITIONS[unit.type].airOperation?.missions.includes('strike'));
  const visible = hostileAir.filter(unit => unit.confidence === 'visible');
  const remembered = hostileAir.filter(unit => unit.confidence === 'remembered');
  if (visible.length === 0 && remembered.length === 0) return [];
  const assigned = perception.ownUnits.filter(unit =>
    getAIStrategicRoles(unit.type).includes('air-defense')).length;
  return [{ role: 'air-defense', sourceId: visible.length > 0 ? 'observed-air' : 'remembered-air', priority: visible.length > 0 ? 180 : 80, desired: 1, assigned }];
}

/**
 * #1480: request a trade unit while real work is material-blocked and a permitted partner exists.
 * Incremental and city-bounded (see `TRADE_ROUTES_PER_CITIES`), and `[]` once the cap is reached or
 * the need is gone, so an empire never accumulates traders.
 */
export function tradeProcurementDemand(
  state: Readonly<GameState>,
  perception: MajorCivPerception,
): PreparedForceDemandSeed[] {
  if (perception.ownCities.length === 0) return [];
  if (!hasAITradeProcurementNeed(state, perception.actorId)) return [];
  const ownedTraders = perception.ownUnits.filter(unit =>
    getAIStrategicRoles(unit.type).includes('trade')).length;
  return incrementalDemandSeed(
    'trade',
    'trade-procurement',
    TRADE_PROCUREMENT_DEMAND_PRIORITY,
    ownedTraders,
    Math.max(1, Math.ceil(perception.ownCities.length / TRADE_ROUTES_PER_CITIES)),
  );
}

