import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { HexCoord } from '@/kernel/hex';
import { getMajorCiv } from '@/domain/civs';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { hexKey } from '@/kernel/hex-utils';
import { entryOf } from '@/kernel/record-entry';
import { getBlockingMapEntityKeys } from './movement-legality.queries';
import { getSeenForeignOccupiedKeys } from './movement-validation.queries';
import { findPath } from './pathfinding.queries';
import { getDeniedTerritoryOwners } from './territorial-access.queries';

/**
 * The `journey` standing order's walk for one turn: the move-to command a player gives, the route a pathfinder scout or
 * a stationed guard is sent on. Run by the per-civ standing-orders step at the start of a turn, and by the AI turn for a
 * journey it has just ordered, so a unit sent on its way walks with the movement it has left instead of waiting a round
 * (#1934). Each step is an ordinary validated move: resolved first, and executed only once the resolver accepts it.
 */

/** Refusals fresh movement next turn clears; anything else in the way of the first step ends a journey. */
export const JOURNEY_WAITS_FOR_MOVEMENT: ReadonlySet<string> = new Set(['insufficient-movement', 'already-acted']);

/** A journey re-plans around this many tiles another unit turns out to hold before it gives up for the turn. */
export const JOURNEY_REPLANS = 3;

/** The unit standing on `coord`, other than `exceptId`. */
export function unitAt(state: GameState, coord: HexCoord, exceptId: string): Unit | undefined {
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
export function journeyRoute(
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
export function aroundSeenUnits(state: GameState, unit: Unit, destination: HexCoord, blocked: ReadonlySet<string>): Set<string> {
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
export function journeyNextStep(state: GameState, unit: Unit): HexCoord | null {
  if (unit.automation?.mode !== 'journey') return null;
  return journeyRoute(state, unit, unit.automation.destination, getBlockingMapEntityKeys(state, unit))?.[1] ?? null;
}
