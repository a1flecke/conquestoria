import { fallbackMovementCommandPort, type MovementCommandPort } from './movement-command-port.commands';
import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { withUnit } from '@/domain/civs';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { entryOf, requireIndex } from '@/kernel/record-entry';
import {
  aroundSeenUnits,
  JOURNEY_REPLANS,
  JOURNEY_WAITS_FOR_MOVEMENT,
  journeyNextStep,
  journeyRoute,
  unitAt,
} from './journey.queries';
import { getBlockingMapEntityKeys } from './movement-legality.queries';

/**
 * #1934: two journeys that meet head-on, each next step held by the other, would each wait for the other to move
 * forever (lh-veteran-medium: a scout and a settler on a one-tile land bridge, from round 44 until a war at round 68).
 * The unit with the lower id gives way: it steps to a free tile, farthest from the other first, and keeps its order. Both
 * units reach the same answer from the same state, so exactly one of them yields, whichever civ moves first.
 */
function giveWayHeadOn(
  state: GameState,
  unitId: string,
  heldStep: HexCoord,
  civId: string,
  movementPort: MovementCommandPort,
): CommandOutcome<GameState> {
  const walker = entryOf(state.units, unitId);
  const holder = walker && unitAt(state, heldStep, unitId);
  if (!walker || !holder || walker.id.localeCompare(holder.id) >= 0) return { state, events: [] };
  const holderNext = journeyNextStep(state, holder);
  if (!holderNext || hexKey(holderNext) !== hexKey(walker.position)) return { state, events: [] };
  const asides = mapNeighbors(state.map, walker.position)
    .filter(coord => hexKey(coord) !== hexKey(holder.position))
    .sort((a, b) => mapDistance(state.map, b, holder.position) - mapDistance(state.map, a, holder.position)
      || hexKey(a).localeCompare(hexKey(b)));
  for (const aside of asides) {
    const movement = movementPort.dispatchMove(state, {
      actor: { kind: 'automation', civId },
      unitId,
      to: aside,
    });
    if (movement.ok) return { state: movement.state, events: movement.events };
  }
  return { state, events: [] };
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
  movementPort: MovementCommandPort = fallbackMovementCommandPort,
): CommandOutcome<GameState> {
  let newState = state;
  const events: PendingEvent[] = [];
  const start = requireIndex(newState.units, unitId);
  const blocked = getBlockingMapEntityKeys(newState, start);
  const block = (): CommandOutcome<GameState> => {
    const blockedUnit = entryOf(newState.units, unitId);
    if (!blockedUnit) return { state: newState, events };
    events.push({ type: 'unit:journey-blocked', data: { unitId, position: { ...blockedUnit.position } } });
    return { state: withUnit(newState, { ...blockedUnit, automation: undefined }), events };
  };
  // The first tile another unit held on the unit's way, while it had not moved: the head-on case gives way there.
  let heldAtStart: HexCoord | null = null;
  const waitAt = (): CommandOutcome<GameState> => {
    const waiting = entryOf(newState.units, unitId);
    if (heldAtStart && waiting && hexKey(waiting.position) === hexKey(start.position)) {
      const gaveWay = giveWayHeadOn(newState, unitId, heldAtStart, civId, movementPort);
      events.push(...gaveWay.events);
      return { state: gaveWay.state, events };
    }
    return { state: newState, events };
  };
  for (let replans = 0; replans <= JOURNEY_REPLANS; replans += 1) {
    const walker = entryOf(newState.units, unitId);
    if (!walker) return { state: newState, events };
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
      ) return { state: newState, events };
      // Revalidate each queued step against the previous step's resulting state (#1934, #2461).
      const movement = movementPort.dispatchMove(newState, {
        actor: { kind: 'automation', civId },
        unitId,
        to: step,
      });
      if (!movement.ok) {
        if (movement.reason === 'occupied' && hexKey(step) !== hexKey(destination)) {
          if (!heldAtStart && hexKey(mover.position) === hexKey(start.position)) heldAtStart = step;
          blocked.add(hexKey(step));
          break;
        }
        const stuckAtStart = hexKey(mover.position) === hexKey(start.position);
        return stuckAtStart && !JOURNEY_WAITS_FOR_MOVEMENT.has(movement.reason) ? block() : { state: newState, events };
      }
      events.push(...movement.events);
      newState = movement.state;
      if (hexKey(step) === hexKey(destination)) {
        const arrived = entryOf(newState.units, unitId);
        return { state: arrived ? withUnit(newState, { ...arrived, automation: undefined }) : newState, events };
      }
    }
    if (shortOfHolder) return { state: newState, events };
  }
  // Boxed in by other units on every side it tried: they move, so the order waits for next turn.
  return waitAt();
}
