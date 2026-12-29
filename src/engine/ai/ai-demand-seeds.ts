import type { GameState, UnitType } from './ai-perception';
import type { AIStrategicPlan, AIStrategicRole, DemandSource, NationalIntentState, StandingDemandId } from '@/core/types/ai';
import { canFlyIntercept, mergeShortfalls, STANDING_DEMANDS, standingSource } from './ai-demand-sources';
import { HOME_GUARD_ROAMERS, HOME_GUARD_SOFT_CAP } from './ai-home-guard';
import { hasAITradeProcurementNeed } from './ai-trade-strategy';
import { UNIT_CLASS_BY_TYPE, UNIT_DEFINITIONS } from '@/domain/roster';
import type { HexCoord } from '@/kernel/hex';
import { mapDistance } from '@/kernel/hex-utils';
import { getMajorCiv, OPPONENT_CHALLENGE_PROFILES, resolveOpponentChallenge } from '@/domain/civs';
import type { MajorCivView } from '@/domain/visibility';
import type { AIForceDemand } from './ai-unit-assignment';
import {
  canUnitFulfillAIStrategicRole,
  getAIStrategicRoles,
} from '@/systems/unit-strategic-roles';
import { canCompleteAirUnitProduction } from '@/systems/air-operations-system';
import { getQueueableProductionForCity } from '@/systems/city-production-eligibility';
import { hasQueuedAISpy } from './ai-production';
import { isAIHostileOwner } from './ai-hostility';
import { clamp } from '@/kernel/compare';
import { classifyOwner } from '@/kernel/owner-kind';

export interface PreparedForceDemandSeed {
  role: AIForceDemand['role'];
  source: DemandSource;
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
    { ...demand },
  ]));
  for (const addition of additionalDemands) {
    const existing = byRole.get(addition.role) ?? {
      role: addition.role,
      desired: 0,
      assigned: 0,
      missing: 0,
      priority: 0,
      shortfallBySource: [],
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
    // #2308: urgency comes with a shortage. A seed that has what it asks for lends none to somebody else's.
    if (desired > assigned) existing.priority = Math.max(existing.priority, addition.priority);
    existing.shortfallBySource = mergeShortfalls([
      ...existing.shortfallBySource,
      { source: addition.source, cause: 'role', missing: Math.max(0, desired - assigned) },
    ]);
    byRole.set(addition.role, existing);
  }
  return [...byRole.values()].sort((left, right) =>
    right.priority - left.priority || left.role.localeCompare(right.role));
}

/**
 * #1064 -- an INCREMENTAL demand: "one more R, up to the cap `id` is registered with".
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
  id: StandingDemandId,
  priority: number,
  owned: number,
  { cityCount, asked = 1 }: { cityCount: number; asked?: number },
): PreparedForceDemandSeed[] {
  const held = Math.max(0, Math.floor(owned));
  const ceiling = Math.max(0, Math.floor(STANDING_DEMANDS[id].cap({ cityCount, asked })));
  if (held > ceiling) return [];
  return [{ role, source: standingSource(id), priority, desired: Math.min(held + 1, ceiling), assigned: held }];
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
  droppedRepelRoles: ReadonlyMap<AIStrategicRole, StandingDemandId>,
  context: {
    crisisNeedsFrontline: boolean;
    forceDemands: readonly AIForceDemand[];
    freeUnits: readonly { type: UnitType }[];
    cityCount: number;
  },
): PreparedForceDemandSeed[] {
  return [...droppedRepelRoles]
    .filter(([role]) => role !== 'naval-combat'
      && !(role === 'frontline' && context.crisisNeedsFrontline)
      && !context.forceDemands.some(demand => demand.role === role && demand.missing > 0))
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([role, id]) => incrementalDemandSeed(role, id, 90,
      context.freeUnits.filter(unit => canUnitFulfillAIStrategicRole(unit.type, role)).length, { cityCount: context.cityCount }));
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
      source: { kind: 'defense-overflow' as const, cityId },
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
  return [{ ...forceDemand, desired: 1, assigned: clamp(Math.floor(freeFrontlineUnits), 0, 1) }];
}

/** Below settlement and objective readiness (90), above worker infrastructure (40). */
export const HOME_GUARD_PRIORITY = 60;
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
    && candidate.target.id === params.settlementSite!.id
    && candidate.travelTurns <= CONCURRENT_EXPANSION_MAX_TRAVEL_TURNS);
  if (!hasNearbySite) return [];
  return incrementalDemandSeed(
    'settlement',
    'concurrent-expansion',
    params.challenge === 'veteran' ? 68 : 65,
    params.availableSettlers,
    { cityCount: params.ownCityCount },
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
  perception: MajorCivView;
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
    'home-guard',
    needsWarGarrison ? 85 : HOME_GUARD_PRIORITY,
    needsWarGarrison ? garrisonedAtWarCount : countHomeGuardUnits(guardUnits),
    {
      cityCount: perception.ownCities.length,
      asked: needsWarGarrison
        ? perception.ownCities.length
        : Math.min(perception.ownCities.length + HOME_GUARD_ROAMERS, HOME_GUARD_SOFT_CAP),
    },
  );
}

/** Land units that can hold or take ground: what a home guard is counted in. */
export function countHomeGuardUnits(units: readonly { type: UnitType; transportId?: string }[]): number {
  return units.filter(unit => {
    const definition = UNIT_DEFINITIONS[unit.type];
    if (definition.strength <= 0 || (definition.domain ?? 'land') !== 'land') return false;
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
 * #1480: `src/engine/ai/ai-trade-strategy.ts` could already rank known sellers, price a route and write standing orders, and
 * `ai-trade-turn.ts` could establish a procurement route and attach those terms, but no AI demand ever asked production for
 * a trade unit, so that entire buyer half of the #1514 commerce strategy was unreachable. Measured on
 * `lh-late-era-medium`: zero AI civs owned a trade unit in 750 civ-round samples.
 */
const TRADE_PROCUREMENT_DEMAND_PRIORITY = 30;

export function blocksSpyProcurement(
  atWarWith: readonly string[],
  primaryPlan: AIStrategicPlan | null,
  intent: NationalIntentState['current'],
): boolean {
  return atWarWith.length > 0 || primaryPlan?.objective === 'capture' || intent === 'dominate';
}

export function spyProcurementDemand(
  state: Readonly<GameState>,
  perception: MajorCivView,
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
    'espionage-procurement',
    35,
    activeSpies,
    { cityCount: perception.ownCities.length, asked: espionage.maxSpies },
  );
}

export function observedArmorDemand(
  state: Readonly<GameState>,
  perception: MajorCivView,
  profile: ReturnType<typeof getPreparedAssignmentProfile>,
): PreparedForceDemandSeed[] {
  const armor = perception.units.filter(unit =>
    unit.type !== null
      && isAIHostileOwner(state, perception.actorId, unit.owner)
      && UNIT_CLASS_BY_TYPE[unit.type].includes('armor'));
  const visibleArmor = armor.filter(unit => unit.confidence === 'visible');
  const rememberedArmor = armor.filter(unit => unit.confidence === 'remembered');
  const counterCap = Math.max(1, Math.floor(profile.maxPrimaryForce / 3));
  if (visibleArmor.length === 0 && rememberedArmor.length === 0) return [];
  const id = visibleArmor.length > 0 ? 'observed-armor' : 'remembered-armor';
  const desired = STANDING_DEMANDS[id].cap({
    cityCount: perception.ownCities.length, asked: Math.min(visibleArmor.length, counterCap),
  });
  const assigned = perception.ownUnits.filter(unit =>
    getAIStrategicRoles(unit.type).includes('anti-armor')).length;
  return [{
    role: 'anti-armor',
    source: standingSource(id),
    priority: visibleArmor.length > 0 ? 180 : 80,
    desired,
    assigned,
  }];
}

/** The hostile aircraft that can strike, among the units `perception` holds: in sight, or remembered. */
function knownStrikeAircraft(state: Readonly<GameState>, perception: MajorCivView) {
  const known = perception.units.filter(unit => unit.type !== null
    && isAIHostileOwner(state, perception.actorId, unit.owner)
    && UNIT_DEFINITIONS[unit.type].domain === 'air'
    && UNIT_DEFINITIONS[unit.type].airOperation?.missions.includes('strike'));
  return {
    visible: known.filter(unit => unit.confidence === 'visible'),
    remembered: known.filter(unit => unit.confidence === 'remembered'),
  };
}

export function observedAirDefenseDemand(
  state: Readonly<GameState>,
  perception: MajorCivView,
): PreparedForceDemandSeed[] {
  const { visible, remembered } = knownStrikeAircraft(state, perception);
  if (visible.length === 0 && remembered.length === 0) return [];
  const assigned = perception.ownUnits.filter(unit =>
    getAIStrategicRoles(unit.type).includes('air-defense')).length;
  const id = visible.length > 0 ? 'observed-air' : 'remembered-air';
  const desired = STANDING_DEMANDS[id].cap({ cityCount: perception.ownCities.length, asked: 1 });
  return [{ role: 'air-defense', source: standingSource(id), priority: visible.length > 0 ? 180 : 80, desired, assigned }];
}

/** Whether one of the civ's cities can train an interceptor now and has a free place to base it. */
function canBaseAnotherInterceptor(state: GameState, perception: MajorCivView): boolean {
  return perception.ownCities.some(({ id }) => (getQueueableProductionForCity(state, id)?.units ?? [])
    .some(({ type }) => canFlyIntercept(type) && canCompleteAirUnitProduction(state, id, type).ok));
}

/**
 * #2596: one interceptor for each known enemy strike aircraft, up to a third of the difficulty's primary force. Guns
 * cover only the tiles beside them, and nothing ever asked for a fighter: civilizations bombed for a hundred rounds had
 * an airfield with room and built none.
 */
export function airCoverDemand(
  state: GameState,
  perception: MajorCivView,
  profile: ReturnType<typeof getPreparedAssignmentProfile>,
): PreparedForceDemandSeed[] {
  const { visible, remembered } = knownStrikeAircraft(state, perception);
  const known = visible.length + remembered.length;
  if (known === 0 || !canBaseAnotherInterceptor(state, perception)) return [];
  return incrementalDemandSeed(
    'air-combat', 'air-cover', visible.length > 0 ? 180 : 80,
    perception.ownUnits.filter(unit => canFlyIntercept(unit.type)).length,
    { cityCount: perception.ownCities.length, asked: Math.min(known, Math.max(1, Math.floor(profile.maxPrimaryForce / 3))) },
  );
}

/** An enemy warship this near a city comes before the transports that would sail past it. */
const FLEET_AT_THE_DOOR = 4;

/**
 * #2309: the warships of the civs `perception` is at war with that it sees or remembers. Its army cannot answer them:
 * they shell its ports and sink its convoys, and before this nothing but pirates ever made it build a warship.
 */
export function knownEnemyWarships(state: Readonly<GameState>, perception: MajorCivView): Array<{ position: HexCoord; urgency: number }> {
  const atWarWith = getMajorCiv(state.civilizations, perception.actorId)?.diplomacy.atWarWith ?? [];
  return perception.units.flatMap(({ owner, type, position, confidence }) => {
    const atWar = atWarWith.includes(owner)
      || state.civilizations[owner]?.diplomacy.atWarWith.includes(perception.actorId) === true;
    return position && type && atWar && classifyOwner(owner) === 'major'
      && UNIT_DEFINITIONS[type].domain === 'naval' && UNIT_DEFINITIONS[type].strength > 0 ? [{ position, urgency: perception.ownCities.some(city => mapDistance(state.map, city.position, position) <= FLEET_AT_THE_DOOR)
        ? 400 : confidence === 'visible' ? 180 : 80 }] : [];
  });
}

/** One warship for each known enemy one, up to a third of the difficulty's primary force. */
export function observedFleetDemand(
  perception: MajorCivView,
  fleet: readonly { urgency: number }[],
  profile: ReturnType<typeof getPreparedAssignmentProfile>,
): PreparedForceDemandSeed[] {
  if (fleet.length === 0) return [];
  const desired = STANDING_DEMANDS['observed-fleet'].cap({
    cityCount: perception.ownCities.length, asked: Math.min(fleet.length, Math.max(1, Math.floor(profile.maxPrimaryForce / 3))),
  });
  const assigned = perception.ownUnits.filter(unit => Number.isFinite(unit.health) && unit.health > 0
    && !unit.transportId
    && canUnitFulfillAIStrategicRole(unit.type, 'naval-combat')).length;
  return [{ role: 'naval-combat', source: standingSource('observed-fleet'), priority: Math.max(...fleet.map(ship => ship.urgency)), desired, assigned }];
}

/**
 * #1480: request a trade unit while real work is material-blocked and a permitted partner exists.
 * Incremental and city-bounded (its registered cap), and `[]` once the cap is reached or
 * the need is gone, so an empire never accumulates traders.
 */
export function tradeProcurementDemand(
  state: Readonly<GameState>,
  perception: MajorCivView,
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
    { cityCount: perception.ownCities.length },
  );
}

