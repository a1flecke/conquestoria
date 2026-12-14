/**
 * The `journey` standing order's walk for one turn: the move-to command a player gives, the route a pathfinder scout or
 * a stationed guard is sent on. Run by the per-civ standing-orders step at the start of a turn, and by the AI turn for a
 * journey it has just ordered, so a unit sent on its way walks with the movement it has left instead of waiting a round
 * (#1934). Each step is an ordinary validated move (`executeUnitMove`).
 */
import type { GameState, HexCoord } from '@/core/types';
import type { EventBus } from '@/core/event-bus';
import { UNIT_DEFINITIONS } from './unit-definitions';
import { findPath } from './unit-pathfinding';
import { hexKey } from './hex-utils';
import { executeUnitMove } from './unit-movement-system';
import { getDeniedTerritoryOwners } from './territorial-access';
import { getBlockingMapEntityKeys } from './unit-movement-legality';
import { entryOf } from '@/systems/record-entry';

/** Refusals fresh movement next turn clears; anything else in the way of the first step ends a journey. */
const JOURNEY_WAITS_FOR_MOVEMENT: ReadonlySet<string> = new Set(['insufficient-movement', 'already-acted']);

/** A journey re-plans around this many tiles another unit turns out to hold before it gives up for the turn. */
const JOURNEY_REPLANS = 3;

/**
 * Walks a unit's journey for the turn, as a player moving it by hand would: one step a turn left a scout crossing the
 * map at a third of its speed and a settler at half (#1866). Each step is its own validated move, so a step the unit
 * cannot afford or a Zone of Control stop ends the turn's walk where it is.
 *
 * #1934: the path avoids the tiles the unit may never enter (a foreign city, a camp), and re-plans around a tile another
 * unit holds; a path through either was refused at that step every turn and never cleared. A journey whose first step
 * is refused for anything but this turn's movement or another unit in the way is ended and reported, not left to repeat
 * forever; a unit boxed in by other units keeps its order, since they move, including when a unit holds the only way
 * through (a one-tile land bridge).
 */
export function advanceJourney(
  state: GameState,
  unitId: string,
  destination: HexCoord,
  civId: string,
  completedTechs: string[],
  bus: EventBus,
): GameState {
  let newState = state;
  const start = newState.units[unitId]!;
  const domain = entryOf(UNIT_DEFINITIONS, start.type)?.domain ?? 'land';
  const blocked = getBlockingMapEntityKeys(newState, start);
  const deniedOwnerIds = getDeniedTerritoryOwners(newState, start);
  const block = () => {
    const blockedUnit = entryOf(newState.units, unitId);
    if (!blockedUnit) return newState;
    bus.emit('unit:journey-blocked', { unitId, position: { ...blockedUnit.position } });
    return { ...newState, units: { ...newState.units, [unitId]: { ...blockedUnit, automation: undefined } } };
  };
  for (let replans = 0; replans <= JOURNEY_REPLANS; replans += 1) {
    const walker = entryOf(newState.units, unitId);
    if (!walker) return newState;
    const path = findPath(walker.position, destination, newState.map, domain, {
      unit: walker,
      completedTechs,
      deniedOwnerIds,
      blockedHexKeys: blocked,
    });
    // Only the map and the tiles the unit may never enter can close the way for good. Once the re-plans have also
    // routed around tiles other units hold, a missing path means they block it, and they move (#1934).
    if (!path || path.length < 2) {
      return hexKey(walker.position) === hexKey(start.position) && replans === 0 ? block() : newState;
    }
    for (const step of path.slice(1)) {
      const mover = entryOf(newState.units, unitId);
      if (!mover || mover.movementPointsLeft <= 0) return newState;
      const movement = executeUnitMove(newState, unitId, step, { actor: 'automation', civId, bus });
      if (!movement.ok) {
        if (movement.reason === 'occupied' && hexKey(step) !== hexKey(destination)) {
          blocked.add(hexKey(step));
          break;
        }
        const stuckAtStart = hexKey(mover.position) === hexKey(start.position);
        return stuckAtStart && !JOURNEY_WAITS_FOR_MOVEMENT.has(movement.reason) ? block() : newState;
      }
      newState = movement.state;
      if (hexKey(step) === hexKey(destination)) {
        const arrived = entryOf(newState.units, unitId);
        return arrived ? { ...newState, units: { ...newState.units, [unitId]: { ...arrived, automation: undefined } } } : newState;
      }
    }
  }
  // Boxed in by other units on every side it tried: they move, so the order waits for next turn.
  return newState;
}
