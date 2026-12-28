/**
 * #2311: what the computer's non-major actors share when they move and fight: one full-turn router and one
 * focus-fire chooser.
 *
 * A leaf: beast and pirate code import it, and combat and concealment sit above them, so what needs those is handed in
 * through `NpcWorldSenses` (built by `npc-world-senses.ts`).
 */
import type { CombatResult, GameMap, HexCoord, Unit } from '@/core/types';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { getMovementStepCost } from './unit-movement-cost';

/** What an actor learns from the world beyond its own view of who is where. */
export interface NpcWorldSenses {
  /** Whether the actor cannot see this unit: submerged, or hidden by the forest with nobody beside it. */
  isHidden(unit: Unit): boolean;
  /** Tiles where this mover's turn ends on entry: the zones of control of enemies it can see. */
  zoneOfControlKeys(mover: Unit): ReadonlySet<string>;
  /** The expected result of one attack, with no dice drawn. */
  forecast(attacker: Unit, defender: Unit): CombatResult;
}

export interface NpcRouteRules {
  /** May the mover stand here: terrain, blockers, other units and any leash. */
  canEnter(coord: HexCoord): boolean;
  stopsOn?: ReadonlySet<string>;
  /** Cost of one step, where it differs from the unit's ordinary cost (a flying beast). */
  stepCost?(from: HexCoord, to: HexCoord): number;
}

export interface NpcRoute {
  destination: HexCoord;
  /** The tiles walked, ending at `destination`. */
  path: HexCoord[];
  cost: number;
  stoppedByZoneOfControl: boolean;
}

/** Most tiles one search for the way to a goal may settle. A goal farther than this is walked to in a straight line. */
const ROUTE_MAX_SETTLED = 400;

interface Reached {
  coord: HexCoord;
  cost: number;
  previous: string | null;
  stopped: boolean;
}

/** The tiles the mover can reach this turn, under the movement rules a player's unit follows. */
function reachThisTurn(map: GameMap, unit: Unit, rules: Required<Pick<NpcRouteRules, 'canEnter' | 'stepCost'>> & NpcRouteRules): Map<string, Reached> {
  const budget = unit.movementPointsLeft;
  const startKey = hexKey(unit.position);
  const reached = new Map<string, Reached>([[startKey, { coord: unit.position, cost: 0, previous: null, stopped: false }]]);
  const queue: string[] = [startKey];
  for (let head = 0; head < queue.length; head++) {
    const key = queue[head] ?? startKey;
    const current = reached.get(key);
    if (!current || current.stopped || current.cost >= budget) continue;
    for (const next of mapNeighbors(map, current.coord)) {
      const nextKey = hexKey(next);
      if (nextKey === startKey || !rules.canEnter(next)) continue;
      let cost = current.cost + rules.stepCost(current.coord, next);
      if (!Number.isFinite(cost)) continue;
      if (cost > budget) {
        // A unit with at least one point may always take its first step (the forced march).
        if (key !== startKey || budget < 1) continue;
        cost = budget;
      }
      const known = reached.get(nextKey);
      if (known && known.cost <= cost) continue;
      reached.set(nextKey, { coord: next, cost, previous: key, stopped: rules.stopsOn?.has(nextKey) ?? false });
      queue.push(nextKey);
    }
  }
  return reached;
}

/**
 * The cost of walking from each tile to `goal`, searched outward from the goal until the mover's own tile is settled.
 * `undefined` when the mover's tile was not reached: no way, or too far to look.
 */
function costsToGoal(
  map: GameMap,
  start: HexCoord,
  goal: HexCoord,
  rules: Required<Pick<NpcRouteRules, 'canEnter' | 'stepCost'>>,
): ReadonlyMap<string, number> | undefined {
  const startKey = hexKey(start);
  const goalKey = hexKey(goal);
  const costs = new Map<string, number>([[goalKey, 0]]);
  const open = new Map<string, HexCoord>([[goalKey, goal]]);
  const settled = new Set<string>();
  while (open.size > 0 && settled.size < ROUTE_MAX_SETTLED) {
    let bestKey = '';
    let bestCost = Number.POSITIVE_INFINITY;
    for (const key of open.keys()) {
      const cost = costs.get(key) ?? Number.POSITIVE_INFINITY;
      if (cost < bestCost || (cost === bestCost && key < bestKey)) {
        bestKey = key;
        bestCost = cost;
      }
    }
    const current = open.get(bestKey);
    if (!current) break;
    open.delete(bestKey);
    settled.add(bestKey);
    if (bestKey === startKey) return costs;
    for (const previous of mapNeighbors(map, current)) {
      const key = hexKey(previous);
      if (settled.has(key) || (key !== startKey && !rules.canEnter(previous))) continue;
      let step = rules.stepCost(previous, current);
      // The goal may be a tile the mover cannot enter (a prize on land): it is walked towards, never onto.
      if (!Number.isFinite(step)) {
        if (bestKey !== goalKey) continue;
        step = 1;
      }
      const cost = bestCost + step;
      if (cost >= (costs.get(key) ?? Number.POSITIVE_INFINITY)) continue;
      costs.set(key, cost);
      open.set(key, previous);
    }
  }
  return undefined;
}

/**
 * One turn's walk towards `goal`: as far along the cheapest way there as the unit's movement allows, going round
 * obstacles and stopping in an enemy's zone of control. `null` when no tile in reach is nearer than the one it stands
 * on, so a unit never steps back and forth.
 */
export function routeNpcUnitFullTurn(map: GameMap, unit: Unit, goal: HexCoord, rules: NpcRouteRules): NpcRoute | null {
  if (!Number.isFinite(unit.movementPointsLeft) || unit.movementPointsLeft <= 0 || hexKey(unit.position) === hexKey(goal)) return null;
  const stepCost = rules.stepCost?.bind(rules)
    ?? ((from: HexCoord, to: HexCoord) => getMovementStepCost(unit, map, from, to));
  const full = { canEnter: rules.canEnter.bind(rules), stopsOn: rules.stopsOn, stepCost };
  const costs = costsToGoal(map, unit.position, goal, full);
  // straight-line: the measure only when no way to the goal is found within the search bound
  const remaining = (coord: HexCoord): number | undefined => costs ? costs.get(hexKey(coord)) : mapDistance(map, coord, goal);
  const startRemaining = remaining(unit.position) ?? Number.POSITIVE_INFINITY;
  const reached = reachThisTurn(map, unit, full);

  let best: { key: string; entry: Reached; left: number } | null = null;
  for (const [key, entry] of reached) {
    if (entry.previous === null) continue;
    const left = remaining(entry.coord);
    if (left === undefined || left >= startRemaining) continue;
    if (
      !best
      || left < best.left
      || (left === best.left && (entry.cost < best.entry.cost || (entry.cost === best.entry.cost && key < best.key)))
    ) {
      best = { key, entry, left };
    }
  }
  if (!best) return null;

  const path: HexCoord[] = [];
  for (let step: Reached | undefined = best.entry; step && step.previous !== null; step = reached.get(step.previous)) {
    path.unshift(step.coord);
  }
  return { destination: best.entry.coord, path, cost: best.entry.cost, stoppedByZoneOfControl: best.entry.stopped };
}

/**
 * The one target a group should strike together: one it can kill this turn first (the weakest such), else the one its
 * blows hurt most as a share of what it has left.
 */
export function chooseFocusTarget(
  attackers: readonly Unit[],
  targets: readonly Unit[],
  canStrike: (attacker: Unit, target: Unit) => boolean,
  forecast: NpcWorldSenses['forecast'],
): Unit | undefined {
  const scored = targets.flatMap(target => {
    const strikers = attackers.filter(attacker => canStrike(attacker, target));
    if (strikers.length === 0) return [];
    const damage = strikers.reduce((sum, attacker) => sum + forecast(attacker, target).defenderDamage, 0);
    return [{ target, kills: damage >= target.health, share: damage / Math.max(1, target.health) }];
  });
  scored.sort((a, b) =>
    Number(b.kills) - Number(a.kills)
    || (a.kills ? a.target.health - b.target.health : b.share - a.share)
    || a.target.health - b.target.health
    || a.target.id.localeCompare(b.target.id));
  return scored[0]?.target;
}

/**
 * #2312: whether a world actor takes this blow. It must live through it, and either kill or cost the defender at least
 * `minTrade` times the share of health it costs itself.
 */
export function isWorthStriking(
  attacker: Unit,
  target: Unit,
  forecast: NpcWorldSenses['forecast'],
  minTrade: number,
): boolean {
  const result = forecast(attacker, target);
  if (!result.attackerSurvived) return false;
  if (!result.defenderSurvived || result.defenderDamage >= target.health) return true;
  return result.defenderDamage / Math.max(1, target.health) >= minTrade * (result.attackerDamage / Math.max(1, attacker.health));
}

export interface NpcStrike {
  attackerUnitId: string;
  defenderUnitId: string;
}

/**
 * A group's blows for one turn, concentrated: the focus target gets as many attackers as it takes to fell it, then the
 * rest choose again.
 */
export function planFocusStrikes(
  attackers: readonly Unit[],
  targets: readonly Unit[],
  canStrike: (attacker: Unit, target: Unit) => boolean,
  forecast: NpcWorldSenses['forecast'],
): NpcStrike[] {
  const strikes: NpcStrike[] = [];
  let free = [...attackers];
  let open = [...targets];
  while (free.length > 0 && open.length > 0) {
    const target = chooseFocusTarget(free, open, canStrike, forecast);
    if (!target) break;
    let damage = 0;
    for (const attacker of free.filter(candidate => canStrike(candidate, target))) {
      strikes.push({ attackerUnitId: attacker.id, defenderUnitId: target.id });
      free = free.filter(candidate => candidate.id !== attacker.id);
      damage += forecast(attacker, target).defenderDamage;
      if (damage >= target.health) break;
    }
    open = open.filter(candidate => candidate.id !== target.id);
  }
  return strikes;
}

/**
 * #2312: how many steps each tile is from the nearest of `goals`, walking only where `canPass` allows. A mover that
 * always takes a step to a lower number gets round whatever stands in the way and never paces back and forth.
 */
export function walkingStepsTo(
  map: GameMap,
  goals: readonly HexCoord[],
  canPass: (coord: HexCoord) => boolean,
): ReadonlyMap<string, number> {
  const steps = new Map(goals.filter(canPass).map(coord => [hexKey(coord), 0]));
  const queue = goals.filter(canPass);
  for (let head = 0; head < queue.length && steps.size < ROUTE_MAX_SETTLED; head++) {
    const current = queue[head];
    if (!current) continue;
    const next = (steps.get(hexKey(current)) ?? 0) + 1;
    for (const coord of mapNeighbors(map, current)) {
      if (steps.has(hexKey(coord)) || !canPass(coord)) continue;
      steps.set(hexKey(coord), next);
      queue.push(coord);
    }
  }
  return steps;
}
