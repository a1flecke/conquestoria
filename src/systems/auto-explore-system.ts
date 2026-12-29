import type { Refused } from '@/kernel/result';
import type { EventBus } from '@/kernel/event-bus';
import type { GameState, HexCoord } from '@/core/types';
import { getObservedUnitForViewer, getVisibility } from '@/domain/visibility';
import { hexKey, mapDistance, mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import { isThreatenedByVisibleHostiles } from '@/systems/movement-safety';
import { buildUnitOccupancy, getStackRelationship, type UnitOccupancyIndex } from '@/systems/unit-occupancy';
import { getMovementCostForUnitInContext } from '@/systems/unit-movement-cost';
import { getBlockingMapEntityKeys } from '@/systems/unit-movement-legality';
import { getMovementRangeDetails } from '@/systems/unit-movement-queries';
import type { ExecuteUnitMoveResult } from '@/systems/unit-movement-system';
import { fallbackMovementCommandPort, type MovementCommandPort } from '@/systems/movement-command-port';
import { getDeniedTerritoryOwners, isTileDeniedBy } from '@/systems/territorial-access';
import { withUnit } from '@/domain/civs';

export interface AutoExploreOrder {
  unitId: string;
  to: HexCoord;
  reason: string;
}

/**
 * Bounds `findNearestUnexploredTile`'s search to within `maxDistance` of `anchor`.
 * Only ever supplied by the AI's administrative idle-explorer caller
 * (`ai-exploration.ts`'s `computeAdministrativeExploreLeash`) -- the player's own
 * auto-explore button always calls this module unleashed, exactly as before #1066.
 * See that module for why a leash exists at all.
 */
export interface AutoExploreLeash {
  anchor: HexCoord;
  maxDistance: number;
  /** A one-turn scouting order that needs a real frontier and bounds the destination too. */
  frontierOnly?: boolean;
}

function countUnexploredNeighbors(state: GameState, viewerId: string, coord: HexCoord): number {
  const viewer = state.civilizations[viewerId];
  if (!viewer) {
    return 0;
  }

  const neighbors = mapNeighbors(state.map, coord);

  return neighbors.reduce((count, neighbor) => {
    if (!state.map.tiles[hexKey(neighbor)]) {
      return count;
    }
    return count + (getVisibility(viewer.visibility, neighbor) === 'unexplored' ? 1 : 0);
  }, 0);
}

/**
 * #1066: a small local pocket of already-`fog`/`visible` tiles with no frontier signal
 * anywhere inside it (e.g. a city's own initial vision radius) can permanently trap a
 * unit in a position cycle -- `rankCandidate`'s only prior anti-cycling signal,
 * `recencyPenalty`, only remembers the last 4 destinations, so a cycle of period 5 or
 * more always looks "fresh" again by the time it recurs. Widening that memory does NOT
 * fix the underlying class of bug -- it only produces a proportionally larger cycle
 * (empirically confirmed against a reproducing fixture at window sizes 4, 8, and 12; see
 * `docs/superpowers/specs/2026-09-17-issue-1066-auto-explore-recency-trap-design.md`
 * Section 7.1), because a purely memory-based signal has no way to prefer a direction
 * that leads toward genuinely new territory over one that simply hasn't been visited
 * *recently*.
 *
 * `findNearestUnexploredTile` gives the chooser real multi-hop lookahead instead: a
 * bounded BFS, over already-known passable terrain only, for the nearest tile this civ
 * has never seen. `EXPLORE_TARGET_SEARCH_RADIUS` only needs to comfortably exceed any
 * locally-enclosed already-explored pocket a hex map can realistically produce (a
 * categorically easier property than "large enough to prevent any cycle", which no
 * finite recency window can guarantee) -- bounded, not a full-map scan.
 */
export const EXPLORE_TARGET_SEARCH_RADIUS = 16;

/** What closes explored ground to the scout: tiles it may never enter, and owners whose border is closed to it. */
interface ClosedGround {
  blockingKeys: ReadonlySet<string>;
  deniedOwners: ReadonlySet<string>;
}

interface ExploreTarget {
  coord: HexCoord;
  /** Steps on foot (or by sea) from a tile to `coord` over explored ground. A tile absent here is further than the search went. */
  stepsFrom: ReadonlyMap<string, number>;
  /** More steps than any tile in `stepsFrom`. */
  beyond: number;
}

function findNearestUnexploredTile(
  state: GameState,
  unitId: string,
  closed: ClosedGround,
  leash?: AutoExploreLeash,
): ExploreTarget | null {
  const unit = state.units[unitId];
  const viewer = state.civilizations[unit?.owner ?? ''];
  if (!unit || !viewer) return null;

  const completedTechs = state.civilizations[unit.owner]?.techState.completed ?? [];
  const hasPassableTerrain = (coord: HexCoord): boolean => {
    const tile = state.map.tiles[hexKey(coord)];
    return tile !== undefined
      && Number.isFinite(getMovementCostForUnitInContext(unit, tile.terrain, { completedTechs }));
  };
  // Asked of explored ground only: what closes an unexplored tile is not yet known to this civ.
  const isPassable = (coord: HexCoord): boolean => {
    const key = hexKey(coord);
    return hasPassableTerrain(coord) && !closed.blockingKeys.has(key) && !isTileDeniedBy(closed.deniedOwners, state.map.tiles[key]);
  };
  const targetAt = (coord: HexCoord, steps: number): ExploreTarget => {
    // Every tile the unit could reach this turn is at most its movement further away than the unit itself.
    const beyond = steps + Math.ceil(unit.movementPointsLeft) + 1;
    return { coord, stepsFrom: stepsOverExploredGround(state, viewer.visibility, coord, beyond, isPassable), beyond };
  };
  const neighborsOf = (coord: HexCoord): HexCoord[] => mapNeighbors(state.map, coord);

  // #2210: the nearest charted tile beside fog the unit could not enter (sea, for a walker). With no unexplored ground in
  // reach it is still somewhere to look from; with no target at all the unit drifted to the north edge and circled.
  let lookout: { coord: HexCoord; steps: number } | null = null;
  const visited = new Set([hexKey(unit.position)]);
  let frontier: HexCoord[] = [unit.position];
  for (let step = 0; step < EXPLORE_TARGET_SEARCH_RADIUS && frontier.length > 0; step++) {
    const next: HexCoord[] = [];
    for (const current of frontier) {
      for (const neighbor of neighborsOf(current)) {
        const key = hexKey(neighbor);
        if (visited.has(key) || !state.map.tiles[key]) continue;
        if (getVisibility(viewer.visibility, neighbor) === 'unexplored') {
          if (leash && mapDistance(state.map, neighbor, leash.anchor) > leash.maxDistance) continue;
          if (leash?.frontierOnly) {
            // A charted tile is a place the scout can move to and look past.
            // An unknown neighbor of the scout's current tile offers no move.
            if (step > 0 && mapDistance(state.map, current, leash.anchor) <= leash.maxDistance) return targetAt(current, step);
          } else {
            visited.add(key);
            if (hasPassableTerrain(neighbor)) return targetAt(neighbor, step + 1);
            if (step > 0) lookout ??= { coord: current, steps: step };
          }
          continue;
        }
        visited.add(key);
        if (isPassable(neighbor)) next.push(neighbor);
      }
    }
    frontier = next;
  }
  return lookout ? targetAt(lookout.coord, lookout.steps) : null;
}

/**
 * #2210: how far each explored tile lies from `target`, counted along ground the unit can cross. The chooser used to
 * step to whichever tile was nearest as the crow flies, so a scout on a cape with unexplored land across the bay paced
 * the shore for good: ai-3's in lh-standard-large did for 65 rounds, and its civ never met the human.
 */
function stepsOverExploredGround(
  state: GameState,
  visibility: Parameters<typeof getVisibility>[0],
  target: HexCoord,
  limit: number,
  isPassable: (coord: HexCoord) => boolean,
): Map<string, number> {
  const steps = new Map([[hexKey(target), 0]]);
  let frontier: HexCoord[] = [target];
  for (let step = 1; step < limit && frontier.length > 0; step++) {
    const next: HexCoord[] = [];
    for (const current of frontier) {
      for (const neighbor of mapNeighbors(state.map, current)) {
        const key = hexKey(neighbor);
        if (steps.has(key)) continue;
        // Unexplored ground is somewhere to go, never a way through.
        if (getVisibility(visibility, neighbor) === 'unexplored') {
          steps.set(key, step);
          continue;
        }
        if (!isPassable(neighbor)) continue;
        steps.set(key, step);
        next.push(neighbor);
      }
    }
    frontier = next;
  }
  return steps;
}

function rankCandidate(
  state: GameState,
  unitId: string,
  coord: HexCoord,
  exploreTarget: ExploreTarget | null,
  occupancy: UnitOccupancyIndex,
): { score: number; reason: string } | null {
  const unit = state.units[unitId];
  if (!unit) return null;
  const viewer = state.civilizations[unit.owner];
  if (!viewer) {
    return null;
  }

  const tile = state.map.tiles[hexKey(coord)];
  // #1693: the unit's own entry cost (as findNearestUnexploredTile uses), not the land table, where water costs
  // Infinity and no ship could ever be given a move.
  const completedTechs = viewer.techState.completed;
  if (!tile) return null;
  const stepCost = getMovementCostForUnitInContext(unit, tile.terrain, { completedTechs });
  // #2578: adjacent forced-march tiles (e.g. a mountain costing 4 MP for a 3-MP scout) are legal
  // moves returned by `getMovementRangeDetails` and traversed by `findNearestUnexploredTile`; rejecting
  // them here trapped scouts oscillating along mountain ridges for 80+ rounds.
  const canForcedMarch = mapDistance(state.map, unit.position, coord) === 1 && unit.movementPointsLeft >= 1;
  if (!Number.isFinite(stepCost)
    || (stepCost > unit.movementPointsLeft && !canForcedMarch)
    || getStackRelationship(occupancy, unit, coord).hasHostileBlocker) return null;

  if (isThreatenedByVisibleHostiles(state, unit.owner, coord)) {
    return null;
  }

  const visibility = getVisibility(viewer.visibility, coord);
  const visibilityScore = visibility === 'unexplored' ? 200 : visibility === 'fog' ? 100 : 0;
  const frontierScore = countUnexploredNeighbors(state, unit.owner, coord) * 10;
  const recencyPenalty = unit.automation?.mode === 'auto-explore' && unit.automation.lastTargets.includes(hexKey(coord)) ? 500 : 0;
  const tieBreaker = (coord.r * 100) + coord.q;
  // Dominates recencyPenalty/tieBreaker whenever a real target is known, so the chooser
  // commits toward it instead of oscillating among locally-tied, already-seen tiles;
  // contributes nothing when no target was found within the bounded search.
  const targetScore = exploreTarget ? -(exploreTarget.stepsFrom.get(hexKey(coord)) ?? exploreTarget.beyond) * 1000 : 0;

  return {
    score: visibilityScore + frontierScore + targetScore - recencyPenalty - tieBreaker,
    reason: visibility === 'unexplored' ? 'unexplored safe tile' : 'safe frontier tile',
  };
}

export function chooseAutoExploreMove(state: GameState, unitId: string, leash?: AutoExploreLeash): AutoExploreOrder | null {
  const unit = state.units[unitId];
  if (!unit || (unit.automation?.mode !== 'auto-explore' && !leash?.frontierOnly)) return null;

  const viewer = state.civilizations[unit.owner];
  if (!viewer) return null;
  const blockingKeys = getBlockingMapEntityKeys(state, unit);
  const deniedOwners = getDeniedTerritoryOwners(state, unit);
  const exploreTarget = findNearestUnexploredTile(state, unitId, { blockingKeys, deniedOwners }, leash);
  if (leash?.frontierOnly && !exploreTarget) return null;

  const scoutingState = leash?.frontierOnly ? {
    ...state,
    units: Object.fromEntries(Object.values(state.units).flatMap(candidate => {
      const observed = getObservedUnitForViewer(state, unit.owner, candidate);
      return observed ? [[observed.id, observed]] : [];
    })),
  } : state;
  const movementMap = leash?.frontierOnly ? {
    ...state.map,
    tiles: Object.fromEntries(mapHexesInRange(state.map, unit.position, unit.movementPointsLeft).flatMap(coord => {
      const key = hexKey(coord);
      const tile = state.map.tiles[key];
      return tile && getVisibility(viewer.visibility, coord) !== 'unexplored' ? [[key, tile]] : [];
    })),
  } : state.map;
  const occupancy = buildUnitOccupancy(scoutingState.units);
  // The range that knows zones of control: they stop the walk itself, so a tile beyond one was chosen and never reached.
  const best = getMovementRangeDetails({ ...scoutingState, map: movementMap }, unitId).reachable
    // A blocking entity's own tile (e.g. an undefended foreign city) stays in the reachable
    // set for consistency with the rest of the movement system (see getBlockingMapEntityAt),
    // but auto-explore must never nominate it as an ordinary move destination -- entering it
    // requires the explicit assault action, which auto-explore does not perform (#843).
    .filter(coord => !blockingKeys.has(hexKey(coord)))
    .filter(coord => !leash?.frontierOnly || (
      mapDistance(state.map, coord, leash.anchor) <= leash.maxDistance
      && (!exploreTarget || mapDistance(state.map, coord, exploreTarget.coord)
        < mapDistance(state.map, unit.position, exploreTarget.coord))
    ))
    .map(coord => ({ coord, rank: rankCandidate(scoutingState, unitId, coord, exploreTarget, occupancy) }))
    .filter((entry): entry is { coord: HexCoord; rank: { score: number; reason: string } } => entry.rank !== null)
    .sort((a, b) =>
      (Number.isFinite(b.rank.score) ? b.rank.score : -Infinity) - (Number.isFinite(a.rank.score) ? a.rank.score : -Infinity)
      || hexKey(a.coord).localeCompare(hexKey(b.coord)))[0];

  if (!best) {
    return null;
  }

  return {
    unitId,
    to: best.coord,
    reason: best.rank.reason,
  };
}

/** Every active order returns the state to adopt. A trapped unit stops without moving. */
export function applyAutoExploreOrder(
  state: GameState,
  unitId: string,
  options: { bus?: EventBus; leash?: AutoExploreLeash; movementPort?: MovementCommandPort } = {},
): (ExecuteUnitMoveResult & { state: GameState }) | (Refused<'no-target'> & { state: GameState }) | null {
  const unit = state.units[unitId];
  if (!unit?.automation || unit.automation.mode !== 'auto-explore') {
    return null;
  }

  const order = chooseAutoExploreMove(state, unitId, options.leash);
  if (!order) {
    const { automation: _automation, ...unitWithoutAutomation } = unit;
    return {
      ok: false,
      reason: 'no-target',
      state: withUnit(state, unitWithoutAutomation),
    };
  }

  const movementPort = options.movementPort ?? fallbackMovementCommandPort;
  const result = movementPort.dispatchMove(state, {
    actor: { kind: 'automation', civId: unit.owner },
    unitId,
    to: order.to,
    bus: options.bus,
  });
  if (!result.ok) {
    return { ...result, state };
  }
  // #1199: operate on the executor's returned state, not the input; callers
  // commit/thread `result.state`.
  const movedUnit = result.state.units[unitId];
  let nextState = result.state;
  if (movedUnit) {
    nextState = withUnit(result.state, {
          ...movedUnit,
          automation: {
            mode: 'auto-explore',
            startedTurn: unit.automation.startedTurn,
            lastTargets: [...unit.automation.lastTargets, hexKey(order.to)].slice(-4),
          },
        });
  }
  return { ...result, state: nextState };
}
