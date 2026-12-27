/**
 * The `journey` standing order's walk for one turn: the move-to command a player gives, the route a pathfinder scout or
 * a stationed guard is sent on. Run by the per-civ standing-orders step at the start of a turn, and by the AI turn for a
 * journey it has just ordered, so a unit sent on its way walks with the movement it has left instead of waiting a round
 * (#1934). Each step is an ordinary validated move: resolved first, and executed only once the resolver accepts it.
 */
import type { GameState, HexCoord, Unit } from '@/core/types';
import type { EventBus } from '@/kernel/event-bus';
import { UNIT_DEFINITIONS } from './unit-definitions';
import { findPath } from './unit-pathfinding';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { executeValidatedUnitMove, resolveUnitMoveIntent } from './unit-movement-system';
import { getSeenForeignOccupiedKeys } from './unit-movement-validation';
import { getDeniedTerritoryOwners } from './territorial-access';
import { getBlockingMapEntityKeys } from './unit-movement-legality';
import { entryOf, requireIndex } from '@/systems/record-entry';
import { withUnit } from '@/systems/unit-record';
import { getMajorCiv } from '@/systems/civilization-liveness';

/** Refusals fresh movement next turn clears; anything else in the way of the first step ends a journey. */
const JOURNEY_WAITS_FOR_MOVEMENT: ReadonlySet<string> = new Set(['insufficient-movement', 'already-acted']);

/** A journey re-plans around this many tiles another unit turns out to hold before it gives up for the turn. */
const JOURNEY_REPLANS = 3;

/** The unit standing on `coord`, other than `exceptId`. */
function unitAt(state: GameState, coord: HexCoord, exceptId: string): Unit | undefined {
  const key = hexKey(coord);
  return Object.values(state.units).find(
    unit => unit.id !== exceptId
      && !unit.transportId
      && !unit.airBase
      && !(typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))
      && hexKey(unit.position) === key,
  );
}

/** A journey's route over the map, around the tiles it may never enter and the tiles in `blocked`. */
function journeyRoute(
  state: GameState,
  unit: Unit,
  destination: HexCoord,
  blocked: ReadonlySet<string>,
  completedTechs = getMajorCiv(state.civilizations, unit.owner)?.techState.completed ?? [],
): HexCoord[] | null {
  return findPath(unit.position, destination, state.map, entryOf(UNIT_DEFINITIONS, unit.type)?.domain ?? 'land', {
    unit,
    completedTechs,
    deniedOwnerIds: getDeniedTerritoryOwners(state, unit),
    blockedHexKeys: new Set(blocked),
  });
}

/** `blocked` and the tiles other owners' units hold that the walker's owner can see, but never the destination. */
function aroundSeenUnits(state: GameState, unit: Unit, destination: HexCoord, blocked: ReadonlySet<string>): Set<string> {
  const keys = new Set(blocked);
  for (const key of getSeenForeignOccupiedKeys(state, unit.owner, unit.owner)) keys.add(key);
  keys.delete(hexKey(destination));
  return keys;
}

/**
 * The route a journey walks this turn (#1934): around the tiles the unit may never enter (a foreign city, a camp), the
 * tiles in `avoid`, and the tiles its owner can see another owner's unit holding. It used to plan over the bare map
 * and learn of a unit in the way only when the step into it was refused. A unit the owner cannot see is planned
 * through, as the resolver does, so the path gives nothing away; the step into it is refused and the walk re-plans.
 * The destination is never planned around: a unit standing on it is the step's to refuse.
 */
export function planJourneyPath(state: GameState, unit: Unit, destination: HexCoord, avoid: ReadonlySet<string>): HexCoord[] | null {
  const blocked = new Set([...getBlockingMapEntityKeys(state, unit), ...avoid]);
  return journeyRoute(state, unit, destination, aroundSeenUnits(state, unit, destination, blocked));
}

/** The next step of `unit`'s own journey, over the map and the tiles it may never enter, ignoring other units. */
function journeyNextStep(state: GameState, unit: Unit): HexCoord | null {
  if (unit.automation?.mode !== 'journey') return null;
  return journeyRoute(state, unit, unit.automation.destination, getBlockingMapEntityKeys(state, unit))?.[1] ?? null;
}

/**
 * #1934: two journeys that meet head-on, each next step held by the other, would each wait for the other to move
 * forever (lh-veteran-medium: a scout and a settler on a one-tile land bridge, from round 44 until a war at round 68).
 * The unit with the lower id gives way: it steps to a free tile, farthest from the other first, and keeps its order. Both
 * units reach the same answer from the same state, so exactly one of them yields, whichever civ moves first.
 */
function giveWayHeadOn(state: GameState, unitId: string, heldStep: HexCoord, civId: string, bus: EventBus): GameState {
  const walker = entryOf(state.units, unitId);
  const holder = walker && unitAt(state, heldStep, unitId);
  if (!walker || !holder || walker.id.localeCompare(holder.id) >= 0) return state;
  const holderNext = journeyNextStep(state, holder);
  if (!holderNext || hexKey(holderNext) !== hexKey(walker.position)) return state;
  const asides = mapNeighbors(state.map, walker.position)
    .filter(coord => hexKey(coord) !== hexKey(holder.position))
    .sort((a, b) => mapDistance(state.map, b, holder.position) - mapDistance(state.map, a, holder.position)
      || hexKey(a).localeCompare(hexKey(b)));
  for (const aside of asides) {
    const resolution = resolveUnitMoveIntent(state, unitId, aside, { actor: 'automation', civId, bus });
    if (!resolution.ok) continue;
    const movement = executeValidatedUnitMove(state, resolution.command);
    if (movement.ok) return movement.state;
  }
  return state;
}

/**
 * Walks a unit's journey for the turn, as a player moving it by hand would: one step a turn left a scout crossing the
 * map at a third of its speed and a settler at half (#1866). Each step is its own validated move, so a step the unit
 * cannot afford or a Zone of Control stop ends the turn's walk where it is.
 *
 * #1934: the path avoids the tiles the unit may never enter (a foreign city, a camp), and re-plans around a tile another
 * unit holds; a path through either was refused at that step every turn and never cleared. A journey whose first step
 * is refused for anything but this turn's movement or another unit in the way is ended and reported, not left to repeat
 * forever; a unit boxed in by other units keeps its order, since they move, including when a unit holds the only way
 * through (a one-tile land bridge). Two journeys holding each other's way do not move on their own: one gives way.
 */
export function advanceJourney(
  state: GameState,
  unitId: string,
  destination: HexCoord,
  civId: string,
  completedTechs: readonly string[],
  bus: EventBus,
): GameState {
  let newState = state;
  const start = requireIndex(newState.units, unitId);
  const blocked = getBlockingMapEntityKeys(newState, start);
  const block = () => {
    const blockedUnit = entryOf(newState.units, unitId);
    if (!blockedUnit) return newState;
    bus.emit('unit:journey-blocked', { unitId, position: { ...blockedUnit.position } });
    return withUnit(newState, { ...blockedUnit, automation: undefined });
  };
  // The first tile another unit held on the unit's way, while it had not moved: the head-on case gives way there.
  let heldAtStart: HexCoord | null = null;
  const waitAt = (): GameState => {
    const waiting = entryOf(newState.units, unitId);
    return heldAtStart && waiting && hexKey(waiting.position) === hexKey(start.position)
      ? giveWayHeadOn(newState, unitId, heldAtStart, civId, bus)
      : newState;
  };
  for (let replans = 0; replans <= JOURNEY_REPLANS; replans += 1) {
    const walker = entryOf(newState.units, unitId);
    if (!walker) return newState;
    const atStart = hexKey(walker.position) === hexKey(start.position);
    let path = journeyRoute(newState, walker, destination, aroundSeenUnits(newState, walker, destination, blocked), completedTechs);
    // Whether the walk this turn stops short of a unit holding the only way: it waits there, ready to cross.
    let shortOfHolder = false;
    if (!path || path.length < 2) {
      // Only the map and the tiles the unit may never enter can close the way for good. Once other units' tiles are
      // left out, a missing path means they block it, and they move (#1934).
      const open = journeyRoute(newState, walker, destination, blocked, completedTechs);
      if (!open || open.length < 2) return atStart && replans === 0 ? block() : waitAt();
      // Walk the open way up to the first tile the walker's owner sees held, however far off it lies.
      const held = aroundSeenUnits(newState, walker, destination, new Set());
      const firstHeld = open.findIndex((tile, index) => index > 0 && held.has(hexKey(tile)));
      const holderAt = firstHeld < 0 ? 1 : firstHeld;
      if (atStart && !heldAtStart && holderAt === 1) heldAtStart = requireIndex(open, 1);
      if (holderAt === 1) return waitAt();
      path = open.slice(0, holderAt);
      shortOfHolder = true;
    }
    for (const step of path.slice(1)) {
      const mover = entryOf(newState.units, unitId);
      if (
        !mover
        || (typeof mover.health === 'number' && (!Number.isFinite(mover.health) || mover.health <= 0))
        || !Number.isFinite(mover.movementPointsLeft)
        || mover.movementPointsLeft <= 0
      ) return newState;
      // Ask before stepping (#1934): a step the unit cannot afford this turn ends the walk without an attempt.
      const resolution = resolveUnitMoveIntent(newState, unitId, step, { actor: 'automation', civId, bus });
      const movement = resolution.ok ? executeValidatedUnitMove(newState, resolution.command) : resolution;
      if (!movement.ok) {
        if (movement.reason === 'occupied' && hexKey(step) !== hexKey(destination)) {
          if (!heldAtStart && hexKey(mover.position) === hexKey(start.position)) heldAtStart = step;
          blocked.add(hexKey(step));
          break;
        }
        const stuckAtStart = hexKey(mover.position) === hexKey(start.position);
        return stuckAtStart && !JOURNEY_WAITS_FOR_MOVEMENT.has(movement.reason) ? block() : newState;
      }
      newState = movement.state;
      if (hexKey(step) === hexKey(destination)) {
        const arrived = entryOf(newState.units, unitId);
        return arrived ? withUnit(newState, { ...arrived, automation: undefined }) : newState;
      }
    }
    if (shortOfHolder) return newState;
  }
  // Boxed in by other units on every side it tried: they move, so the order waits for next turn.
  return waitAt();
}
