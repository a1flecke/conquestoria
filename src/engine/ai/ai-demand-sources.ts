import type { UnitType } from '@/core/types/unit-type';
import type { DemandShortfall, DemandSource, StandingDemandId } from '@/core/types/ai';
import { isSpyUnitType, UNIT_DEFINITIONS } from '@/domain/roster';
import { isLandPathfinderHull, isNavalReconnaissanceHull } from '@/systems/unit-strategic-roles';
import { HOME_GUARD_SOFT_CAP } from './ai-home-guard';

/** What a cap may depend on: the civ's cities, and how many units the situation itself calls for (one unless said). */
export interface StandingDemandLimits {
  readonly cityCount: number;
  readonly asked: number;
}

interface StandingDemandDefinition {
  /** The most units this need may ever ask the civ to hold. */
  cap(limits: StandingDemandLimits): number;
  /** The units that meet it, when the role alone would let in one that does not. */
  readonly accepts?: (type: UnitType) => boolean;
  /** Takes only a free city: it never joins a queue where work already waits. */
  readonly freeQueueOnly?: true;
}

/** Most workers an empire will ever ask for, regardless of city count. */
export const WORKER_SOFT_CAP = 4;

/**
 * #1480: one trader per this many cities, matching `getAITradeRouteDemand`'s
 * `max(1, ceil(cities / 3))` procurement-route target.
 */
export const TRADE_ROUTES_PER_CITIES = 3;

/**
 * #1722: the AI's espionage roster ceiling. One operative can defend the capital while a
 * second operates, but the roster stays deliberately small: #1699 restored bounded peacetime
 * recruitment after an unbounded demand produced a spy farm.
 */
const AI_SPY_ROSTER_CAP = 2;

const oneUnit = (): number => 1;

/** A bomber has the same `air-combat` role, but cannot keep another bomber off (#2596). */
export const canFlyIntercept = (type: UnitType): boolean =>
  UNIT_DEFINITIONS[type].airOperation?.missions.includes('intercept') === true;

/**
 * Every standing need, exactly once (#2299). It used to be three string conventions kept in step by hand: #1116 and
 * #1874 each shipped a need the scheduler did not know, so it dropped the order every round and no AI ever trained a
 * worker or a home guard for it.
 */
export const STANDING_DEMANDS: Readonly<Record<StandingDemandId, StandingDemandDefinition>> = {
  'objective-readiness': { cap: ({ asked }) => asked },
  // At war the floor is one guard per city; at peace the soft cap bounds it.
  'home-guard': { cap: ({ cityCount, asked }) => Math.min(asked, Math.max(cityCount, HOME_GUARD_SOFT_CAP)) },
  'concurrent-expansion': { cap: oneUnit },
  'crisis-response-readiness': { cap: oneUnit },
  'worker-infrastructure': { cap: ({ cityCount }) => Math.min(cityCount, WORKER_SOFT_CAP) },
  'trade-procurement': { cap: ({ cityCount }) => Math.max(1, Math.ceil(cityCount / TRADE_ROUTES_PER_CITIES)) },
  // `asked` is the tech-gated spy limit, so a civ that has not researched a second slot never asks for one.
  'espionage-procurement': {
    cap: ({ asked }) => Math.min(asked, AI_SPY_ROSTER_CAP), accepts: isSpyUnitType, freeQueueOnly: true,
  },
  'naval-reconnaissance': { cap: oneUnit, accepts: isNavalReconnaissanceHull, freeQueueOnly: true },
  // #1866: the one scout that keeps a civ exploring its own landmass until it has met who lives there.
  'land-reconnaissance': { cap: oneUnit, accepts: isLandPathfinderHull, freeQueueOnly: true },
  'naval-crisis-readiness': { cap: oneUnit },
  // `asked` is the enemies in sight, already bounded by the difficulty's primary force.
  'observed-armor': { cap: ({ asked }) => asked },
  'remembered-armor': { cap: oneUnit },
  'observed-air': { cap: oneUnit },
  'remembered-air': { cap: oneUnit },
  // `asked` is the enemy strike aircraft known, already bounded by the difficulty's primary force (#2596).
  'air-cover': { cap: ({ asked }) => asked, accepts: canFlyIntercept },
  // `asked` is the enemy warships known, already bounded by the difficulty's primary force.
  'observed-fleet': { cap: ({ asked }) => asked },
};

export const planSource = (planId: string): DemandSource => ({ kind: 'plan', planId });
export const standingSource = (id: StandingDemandId): DemandSource => ({ kind: 'standing', id });

/** The source as one string: what merged demands are sorted by and what traces show. */
function demandSourceKey(source: DemandSource): string {
  switch (source.kind) {
    case 'plan': return source.planId;
    case 'standing': return source.id;
    case 'defense-overflow': return `defense-overflow:${source.cityId}`;
    case 'domination-threat': return `domination-threat:${source.contenderId}`;
  }
}

type SourcedDemand = { readonly shortfallBySource: readonly DemandShortfall[] };

/** The shortfalls with each source and cause once, summed, in key order. */
export function mergeShortfalls(shortfalls: readonly DemandShortfall[]): DemandShortfall[] {
  const merged = new Map<string, DemandShortfall>();
  for (const shortfall of shortfalls) {
    const key = `${demandSourceKey(shortfall.source)}|${shortfall.cause}`;
    merged.set(key, { ...shortfall, missing: shortfall.missing + (merged.get(key)?.missing ?? 0) });
  }
  return [...merged].sort(([left], [right]) => left < right ? -1 : 1).map(([, shortfall]) => shortfall);
}

/** Every source of a demand by key, once each, sorted. */
export function demandSourceKeys(demand: SourcedDemand): string[] {
  return [...new Set(demand.shortfallBySource.map(({ source }) => demandSourceKey(source)))].sort();
}

export function hasStandingSource(demand: SourcedDemand, id: StandingDemandId): boolean {
  return demand.shortfallBySource.some(({ source }) => source.kind === 'standing' && source.id === id);
}

/** Whether a unit of this type meets every standing need this demand speaks for. */
export function standingSourcesAccept(demand: SourcedDemand, type: UnitType): boolean {
  return demand.shortfallBySource.every(({ source }) =>
    source.kind !== 'standing' || (STANDING_DEMANDS[source.id].accepts?.(type) ?? true));
}

/** Whether a standing need in this demand may only take a city with nothing queued. */
export function needsFreeQueue(demand: SourcedDemand): boolean {
  return demand.shortfallBySource.some(({ source }) =>
    source.kind === 'standing' && STANDING_DEMANDS[source.id].freeQueueOnly === true);
}
