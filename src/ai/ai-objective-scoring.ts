import type { GameMap, HexCoord } from '@/core/types';
import type { AIPlanReason, AIStrategicObjective, AIStrategicRole, AITarget } from '@/core/types/ai';
import { hexDistance, hexKey, wrappedHexDistance } from '@/systems/hex-utils';
import { findPath } from '@/systems/unit-pathfinding';
import { createAIDecisionTrace, type AIDecisionTrace } from './ai-decision-trace';
import {
  PERSONALITY_WAR_MAX_TRAVEL_TURNS,
  REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS,
  tilesReachingByLand,
  type RegionCrossing,
} from './ai-amphibious-routing';
import { entryOf } from '@/systems/record-entry';

export interface AIObjectiveCandidate {
  objective: AIStrategicObjective;
  target: AITarget;
  theaterId: string;
  travelTurns: number;
  strategicValue: number;
  expectedLossRatio: number;
  supplyDistance: number;
  explicitDistantReasons: AIPlanReason[];
  /** Informational reasons that never change locality eligibility or score. */
  reasonCodes?: AIPlanReason[];
  requiredRoles: Partial<Record<AIStrategicRole, number>>;
  supportRoles?: Partial<Record<AIStrategicRole, number>>;
  crossing?: RegionCrossing;
}

export interface AIObjectiveTravelCandidate extends Omit<AIObjectiveCandidate, 'travelTurns'> {
  start: { q: number; r: number };
  domain: 'land' | 'naval' | 'air';
  movementPoints: number;
  navalMovementPoints?: number;
  completedMovementTechHash: string;
  /**
   * Owners whose land the units that would make this trip may not cross (closed borders, #871). Staffing
   * costs each unit's route through the same denial, so an objective reachable only through a closed
   * border must not be scored as reachable: nothing could be assigned to it and its demand never fills.
   */
  deniedOwnerIds?: ReadonlySet<string>;
}

export interface AIObjectiveChoiceContext {
  actorId: string;
  turn: number;
  candidates: readonly AIObjectiveCandidate[];
  availableRoles: Partial<Record<AIStrategicRole, number>>;
}

export interface AIObjectiveChoice {
  plan: {
    objective: AIStrategicObjective;
    target: AITarget;
    theaterId: string;
    reasonCodes: AIPlanReason[];
    requiredRoles: Partial<Record<AIStrategicRole, number>>;
    supportRoles?: Partial<Record<AIStrategicRole, number>>;
    score: number;
  } | null;
  /** Desired capability cardinality for readiness production. */
  demands: Partial<Record<AIStrategicRole, number>>;
  eligibleCandidateIds: string[];
  trace: AIDecisionTrace;
}

const DISTANT_ELIGIBILITY_REASONS = new Set<AIPlanReason>([
  'retaliate-recent-attack',
  'continue-active-war',
  'personality-war',
  'refused-tribute',
  'alliance-obligation',
  'critical-resource',
  'no-local-alternative',
]);

const OFFENSIVE_OBJECTIVES = new Set<AIStrategicObjective>([
  'raid',
  'blockade',
  'repel',
  'capture',
  'support-ally',
]);

function finiteClamped(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.max(minimum, Math.min(maximum, value));
}

export function targetStableKey(target: AITarget): string {
  switch (target.kind) {
    case 'city':
    case 'unit':
    case 'camp':
      return `${target.kind}:${target.id}`;
    case 'resource':
      return `resource:${target.resource}:${hexKey(target.position)}`;
    case 'region':
      return `region:${target.id}`;
  }
}

function candidateId(candidate: AIObjectiveCandidate): string {
  return `${candidate.objective}:${targetStableKey(candidate.target)}`;
}

export function scoreObjectiveCandidate(candidate: AIObjectiveCandidate): number {
  if (!Number.isFinite(candidate.travelTurns) || candidate.travelTurns < 0) {
    return -Number.MAX_VALUE;
  }
  const travelTurns = finiteClamped(candidate.travelTurns, 0, Number.MAX_SAFE_INTEGER);
  const strategicValue = finiteClamped(candidate.strategicValue, 0, 100);
  const expectedLossRatio = finiteClamped(candidate.expectedLossRatio, 0, 2);
  const supplyDistance = finiteClamped(candidate.supplyDistance, 0, Number.MAX_SAFE_INTEGER);
  // #1866: a war the personality wants pays for the trip linearly, up to its reach; beyond it the ordinary quadratic
  // penalty applies again. #1934: a war over a refused tribute demand reaches further, and so that every trip within
  // its reach scores above zero for a cheap target, it pays half the rate and its supply line is the trip itself, not
  // a second charge (at 4 a turn plus supply, value ran out at about 18 turns of a promised 24).
  const warnedWar = candidate.explicitDistantReasons.includes('refused-tribute')
    && travelTurns <= REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS;
  const longWar = !warnedWar && candidate.explicitDistantReasons.includes('personality-war')
    && travelTurns <= PERSONALITY_WAR_MAX_TRAVEL_TURNS;
  const distancePenalty = warnedWar
    ? 2 * travelTurns
    : longWar
      ? 4 * travelTurns
      : 4 * travelTurns + 0.75 * travelTurns * travelTurns;
  const lossPenalty = 35 * expectedLossRatio;
  const supplyPenalty = warnedWar ? 0 : 2 * supplyDistance;
  const distantReasonBonus = candidate.explicitDistantReasons.length > 0 ? 35 : 0;
  return strategicValue
    + distantReasonBonus
    - distancePenalty
    - lossPenalty
    - supplyPenalty;
}

export function getObjectiveApproximateDistance(
  map: Pick<GameMap, 'width' | 'wrapsHorizontally'>,
  start: { q: number; r: number },
  target: { q: number; r: number },
): number {
  return map.wrapsHorizontally
    ? wrappedHexDistance(start, target, map.width)
    : hexDistance(start, target);
}

function targetPosition(target: AITarget): { q: number; r: number } {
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

/** #1066: a land-domain candidate embarks for one whole turn regardless of
 * remaining movement points -- verified against `loadUnitOntoTransport`
 * (`transport-system.ts`), which unconditionally sets `movementPointsLeft: 0,
 * hasMoved: true, hasActed: true` on the loading unit. Disembarking needs no
 * matching overhead: `canUnloadUnitFromTransport` only requires ordinary
 * unused movement, and the unit's step onto the destination land tile is
 * already counted by the final land leg's own pathfind. */
const AMPHIBIOUS_EMBARK_OVERHEAD_TURNS = 1;

export function resolveObjectiveTravelCandidates(
  map: GameMap,
  candidates: readonly AIObjectiveTravelCandidate[],
  getLandfalls?: (candidate: AIObjectiveTravelCandidate, regionKey: string) => readonly RegionCrossing[],
  pathfinder: typeof findPath = findPath,
): AIObjectiveCandidate[] {
  // #1922: the cuts below bound the path searches, so they rank first what a route can reach: a target on the start's
  // own landmass, then one across water with a known landing, then one no known route reaches; distance orders each
  // tier. Ordered by distance alone, eight nearer targets on land no route reaches filled an objective's cut and hid
  // every reachable target behind them. Keys are computed once per candidate.
  const keys = new Map(candidates.map(candidate => {
    const destination = targetPosition(candidate.target);
    const startRegion = entryOf(map.tiles, hexKey(candidate.start))?.regionKey;
    const targetRegion = entryOf(map.tiles, hexKey(destination))?.regionKey;
    const tier = candidate.domain !== 'land' || startRegion === undefined || targetRegion === undefined
      || startRegion === targetRegion ? 0
      : (getLandfalls?.(candidate, targetRegion) ?? []).length > 0 ? 1 : 2;
    return [candidate, { tier, distance: getObjectiveApproximateDistance(map, candidate.start, destination) }] as const;
  }));
  const byReachThenDistance = (left: AIObjectiveTravelCandidate, right: AIObjectiveTravelCandidate) =>
    keys.get(left)!.tier - keys.get(right)!.tier || keys.get(left)!.distance - keys.get(right)!.distance;
  const perObjective = new Map<AIStrategicObjective, AIObjectiveTravelCandidate[]>();
  for (const candidate of candidates) {
    const group = perObjective.get(candidate.objective) ?? [];
    group.push(candidate);
    perObjective.set(candidate.objective, group);
  }

  const approximate = [...perObjective.values()]
    .flatMap(group => group
      .sort((left, right) => byReachThenDistance(left, right)
        || targetStableKey(left.target).localeCompare(targetStableKey(right.target)))
      .slice(0, 8))
    .sort((left, right) => byReachThenDistance(left, right)
      || candidateId({ ...left, travelTurns: 0 }).localeCompare(candidateId({ ...right, travelTurns: 0 })))
    .slice(0, 24);

  const pathLengthByKey = new Map<string, number | null>();
  const pathLength = (
    from: HexCoord,
    to: HexCoord,
    domain: 'land' | 'naval' | 'air',
    techHash: string,
    deniedOwnerIds: ReadonlySet<string> | undefined,
  ): number | null => {
    const deniedKey = deniedOwnerIds && deniedOwnerIds.size > 0 ? [...deniedOwnerIds].sort().join('|') : '';
    const cacheKey = [domain, hexKey(from), hexKey(to), techHash, deniedKey].join(':');
    if (!pathLengthByKey.has(cacheKey)) {
      const path = deniedKey ? pathfinder(from, to, map, domain, { deniedOwnerIds }) : pathfinder(from, to, map, domain);
      pathLengthByKey.set(cacheKey, path ? Math.max(0, path.length - 1) : null);
    }
    return pathLengthByKey.get(cacheKey)!;
  };
  const reachingByKey = new Map<string, ReadonlySet<string>>();
  const reachingByDestination = (destination: HexCoord): ReadonlySet<string> => {
    const key = hexKey(destination);
    if (!reachingByKey.has(key)) reachingByKey.set(key, tilesReachingByLand(map, destination));
    return reachingByKey.get(key)!;
  };

  return approximate.map(candidate => {
    const destination = targetPosition(candidate.target);
    const movementPoints = Math.max(1, Math.floor(candidate.movementPoints));
    const directLength = pathLength(
      candidate.start,
      destination,
      candidate.domain,
      candidate.completedMovementTechHash,
      candidate.deniedOwnerIds,
    );

    const {
      start: _start,
      domain: _domain,
      movementPoints: _movementPoints,
      navalMovementPoints = movementPoints,
      completedMovementTechHash: _completedMovementTechHash,
      deniedOwnerIds: _deniedOwnerIds,
      ...objective
    } = candidate;

    if (directLength !== null) {
      return {
        ...objective,
        travelTurns: Math.ceil(directLength / movementPoints),
      };
    }

    // #1066: a land-domain candidate with no direct path may still be
    // reachable by sea. `crossings` is empty for a same-region failure
    // (findRegionCrossings never records a crossing back into an origin
    // region), so this only ever fires for a genuine water gap.
    if (candidate.domain === 'land') {
      const targetRegionKey = map.tiles[hexKey(destination)]?.regionKey;
      const landfalls = targetRegionKey ? getLandfalls?.(candidate, targetRegionKey) ?? [] : [];
      // Prefer a short complete trip and bound exact pathfinding per shortlisted objective.
      const approximateLength = (crossing: RegionCrossing) => crossing.navalDistance / navalMovementPoints
        + (getObjectiveApproximateDistance(map, candidate.start, crossing.embarkTile)
          + getObjectiveApproximateDistance(map, crossing.disembarkTile, destination)) / movementPoints;
      // #1866: rank landings joined to the target over known land first. A nearer-looking landing on
      // land the civ has not charted through to the target can never complete the trip, and enough of
      // them used to fill the shortlist and hide every landing that could.
      const reaching = landfalls.length > 0 ? reachingByDestination(destination) : new Set<string>();
      const shortlist = landfalls
        .map(crossing => ({
          crossing,
          blocked: reaching.has(hexKey(crossing.disembarkTile)) ? 0 : 1,
          approximate: approximateLength(crossing),
        }))
        .sort((a, b) => a.blocked - b.blocked || a.approximate - b.approximate)
        // shortlist-cut: landings joined to the target over known land rank first (#1866); the cut bounds path searches
        .slice(0, 8)
        .map(entry => entry.crossing);
      let chosen: RegionCrossing | undefined;
      let travelTurns = Number.POSITIVE_INFINITY;
      for (const crossing of shortlist) {
        const toEmbark = pathLength(
          candidate.start, crossing.embarkTile, 'land', candidate.completedMovementTechHash, candidate.deniedOwnerIds);
        const fromDisembark = pathLength(
          crossing.disembarkTile, destination, 'land', candidate.completedMovementTechHash, candidate.deniedOwnerIds);
        if (toEmbark === null || fromDisembark === null) continue;
        const turns = Math.ceil(toEmbark / movementPoints) + Math.ceil(fromDisembark / movementPoints)
          + AMPHIBIOUS_EMBARK_OVERHEAD_TURNS + Math.ceil(crossing.navalDistance / navalMovementPoints);
        if (turns >= travelTurns) continue;
        travelTurns = turns;
        chosen = crossing;
      }
      if (chosen) {
        return {
          ...objective,
          travelTurns,
          crossing: chosen,
          requiredRoles: { ...objective.requiredRoles, transport: 1 },
          supportRoles: objective.supportRoles ? { ...objective.supportRoles } : undefined,
        };
      }
    }

    return {
      ...objective,
      travelTurns: Number.POSITIVE_INFINITY,
    };
  });
}

function missingRoles(
  candidate: AIObjectiveCandidate,
  availableRoles: AIObjectiveChoiceContext['availableRoles'],
): AIStrategicRole[] {
  return (Object.entries(candidate.requiredRoles) as Array<[AIStrategicRole, number]>)
    .filter(([role, count]) => (availableRoles[role] ?? 0) < count)
    .map(([role]) => role);
}

export function choosePrimaryObjective(
  context: AIObjectiveChoiceContext,
): AIObjectiveChoice {
  const demands: Partial<Record<AIStrategicRole, number>> = {};
  const analyzed = context.candidates.map(candidate => {
    const reasons = candidate.explicitDistantReasons
      .filter(reason => DISTANT_ELIGIBILITY_REASONS.has(reason));
    const missing = missingRoles(candidate, context.availableRoles);
    for (const role of missing) {
      demands[role] = Math.max(demands[role] ?? 0, candidate.requiredRoles[role] ?? 0);
    }
    const exactTargetKnown = !(
      candidate.target.kind === 'region'
      && OFFENSIVE_OBJECTIVES.has(candidate.objective)
    );
    if (!exactTargetKnown) demands.recon = Math.max(demands.recon ?? 0, 1);
    const pathReachable = Number.isFinite(candidate.travelTurns) && candidate.travelTurns >= 0;
    const informationalReasons = candidate.reasonCodes ?? [];
    return {
      candidate: { ...candidate, explicitDistantReasons: reasons },
      id: candidateId(candidate),
      reasons: [...informationalReasons, ...reasons],
      distantReasons: reasons,
      baseEligible: missing.length === 0 && exactTargetKnown && pathReachable,
    };
  });

  const pathCandidates = analyzed.filter(entry => entry.baseEligible);
  const nearestTurns = pathCandidates.length > 0
    ? Math.min(...pathCandidates.map(entry => entry.candidate.travelTurns))
    : Number.POSITIVE_INFINITY;
  const localityLimit = Number.isFinite(nearestTurns)
    ? Math.max(nearestTurns + 3, Math.ceil(nearestTurns * 1.5))
    : Number.NEGATIVE_INFINITY;

  const ranked = analyzed.map(entry => {
    const local = entry.candidate.travelTurns <= localityLimit;
    const eligible = entry.baseEligible && (local || entry.distantReasons.length > 0);
    return {
      ...entry,
      eligible,
      score: scoreObjectiveCandidate(entry.candidate),
    };
  });

  const selected = ranked
    .filter(entry => entry.eligible)
    .sort((left, right) =>
      right.score - left.score || left.id.localeCompare(right.id))[0];

  const selectedReasons = selected ? [...selected.reasons] : [];
  if (
    selected
    && selectedReasons.length === 0
    && selected.candidate.travelTurns > 6
    && selected.candidate.travelTurns === nearestTurns
  ) {
    selectedReasons.push('no-local-alternative');
  }

  const trace = createAIDecisionTrace({
    actorId: context.actorId,
    turn: context.turn,
    decision: 'objective',
    selectedId: selected?.id ?? null,
    candidates: ranked.map(entry => ({
      id: entry.id,
      score: entry.score,
      eligible: entry.eligible,
      reasonCodes: entry.reasons,
    })),
  });

  return {
    plan: selected
      ? {
          objective: selected.candidate.objective,
          target: selected.candidate.target,
          theaterId: selected.candidate.theaterId,
          reasonCodes: selectedReasons,
          requiredRoles: { ...selected.candidate.requiredRoles },
          supportRoles: selected.candidate.supportRoles ? { ...selected.candidate.supportRoles } : undefined,
          score: selected.score,
        }
      : null,
    demands,
    eligibleCandidateIds: ranked
      .filter(entry => entry.eligible)
      .map(entry => entry.id),
    trace,
  };
}
