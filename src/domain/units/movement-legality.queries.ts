import type { City } from '@/domain/cities';
import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { HexCoord } from '@/kernel/hex';
import { hasAllianceTreaty } from '@/domain/civs';
import { isSpyUnitType } from '@/domain/roster';
import { hexKey } from '@/kernel/hex-utils';
import { isPirateOwner } from '@/kernel/owner-kind';

/**
 * Movement legality (#1010) — the single source of truth for "does a map entity
 * block this mover from this tile?" (#843 / #845 / #965 / #970). A foreign
 * unallied city, a barbarian camp, an intact pirate coastal-enclave anchor.
 *
 * This module MUST NOT import pathfinding, the movement-queries module, or the
 * cost module. Territorial access (#871) is deliberately NOT a `BlockingMapEntity`
 * variant: a blocker is a physical occupant of one tile, sovereignty is a standing
 * permission over every tile a polity owns. It is a peer predicate in
 * `territorial-access.queries.ts` (its reason code, `'closed-border'`, lives in
 * `UnitMovementBlockerCode` above so the resolver's rejection channel stays one type).
 */
export type UnitMovementBlockerCode =
  | 'unknown-tile'
  | 'unexplored'
  | 'impassable-water'
  | 'impassable-terrain'
  | 'requires-ocean-hull'
  | 'occupied'
  | 'foreign-city'
  | 'barbarian-camp'
  | 'pirate-enclave'
  // #871: a peaceful sovereign's closed border (see `territorial-access.queries.ts`). Not a map entity.
  | 'closed-border'
  // A based aircraft changes position only by rebasing or flying a mission (air-operations-system), never by walking.
  | 'air-based'
  | 'unreachable'
  | 'insufficient-movement'
  // A unit that has spent its action this turn cannot also walk (see `getUnitMovementBudget`).
  | 'already-acted';

/**
 * The movement points a unit may spend walking right now. A unit that has acted this turn has none, whatever its
 * `movementPointsLeft` says: an executor that marks the action spent and forgets to zero the points (propagandist
 * Rally/Undermine, every heroic command: aadd00d61) cannot then leave live movement behind. Every movement range,
 * the resolver and the explainer start from this one number.
 *
 * Two named exceptions, both meaning "hasActed does not mean spent":
 * - a trader committed to a route: establishing the route marks it `hasActed` (the player has issued its command)
 *   and the route runner then walks it every round with fresh movement, so for it `hasActed` means "commissioned";
 * - a Seize the Moment grant (#1807): the marker's presence this turn is the granted walking budget
 *   (`issueSeizeTheMoment` wrote it), spent as movement however the map allows — one step, or two half-cost road
 *   steps — exactly like a fresh unit's points. `spent` does not end the walking (the points are movement money);
 *   it ends the *attack* permission, which is `canSpendUnitAction`'s to judge.
 */
export function getUnitMovementBudget(
  unit: Pick<Unit, 'hasActed' | 'movementPointsLeft' | 'committedToRouteId' | 'seizeGrantedBy'>,
  turn: number | undefined,
): number {
  if (!unit.hasActed) return unit.movementPointsLeft;
  if (unit.committedToRouteId) return unit.movementPointsLeft;
  // `turn === undefined` (the decomposed getMovementRange's fixture callers) is the
  // conservative read: an acted unit's grant never opens walking the caller cannot date.
  if (turn !== undefined && unit.seizeGrantedBy?.turn === turn) return unit.movementPointsLeft;
  return 0;
}

export interface BlockingMapEntity {
  reason: 'foreign-city' | 'barbarian-camp' | 'pirate-enclave';
  entityId: string;
}

// A pirate faction's coastal-enclave headquarters anchors on a land tile (#965;
// pirate-factions design). Like a barbarian camp, an intact enclave blocks
// ordinary movement onto that anchor for everyone except the pirate faction that
// owns it -- a land unit cannot walk in, stack, or "capture" it. The enclave is
// resolved only by a naval assault from an adjacent sea tile
// (see getEnclaveAssaultPreview); it never transfers ownership to a civ.
function isBlockingPirateEnclaveForOwner(ownerId: string): boolean {
  return !isPirateOwner(ownerId);
}

/** Land anchors of every intact pirate coastal-enclave headquarters. */
function pirateEnclaveAnchorEntries(state: GameState): Array<{ id: string; key: string }> {
  const factions = state.pirates?.factions;
  if (!factions) return [];
  const entries: Array<{ id: string; key: string }> = [];
  for (const faction of Object.values(factions)) {
    if (faction.headquarters.kind === 'coastal-enclave') {
      entries.push({ id: faction.id, key: hexKey(faction.headquarters.position) });
    }
  }
  return entries;
}

function isBlockingCityForOwner(state: GameState, ownerId: string, city: Pick<City, 'owner'>): boolean {
  return city.owner !== ownerId && !hasAllianceTreaty(state, ownerId, city.owner);
}

export function isBlockingCityFor(state: GameState, unit: Unit, city: Pick<City, 'owner'>): boolean {
  return isBlockingCityForOwner(state, unit.owner, city);
}

// Camps have no owner field -- they're always barbarian-hostile to every civ (#845), the same
// way `isAlwaysHostilePair` treats the 'barbarian' owner class elsewhere. The one exception is
// a barbarian-owned mover itself (e.g. a raider that spawned on/near its own camp), which must
// not be blocked from its own camp the same way a city never blocks its own owner.
function isBlockingCampForOwner(ownerId: string): boolean {
  return ownerId !== 'barbarian';
}

/**
 * Canonical owner-keyed blocker lookup — the actual single source of truth every predicate
 * above and `getBlockingMapEntitiesByHex` (its `Unit`-taking convenience wrapper, used by every
 * existing movement/transport/airborne caller) ultimately delegates to. Exists as its own
 * `ownerId`-keyed entry point for callers that have no live `Unit` instance to hand yet — e.g. a
 * world-actor system computing spawn/step legality for a fixed constant owner such as
 * `BEAST_OWNER` before any beast of that lair has been created (#994).
 */
function getBlockingMapEntitiesByOwner(
  state: GameState,
  ownerId: string,
): ReadonlyMap<string, BlockingMapEntity> {
  const blockers = new Map<string, BlockingMapEntity>();
  const seenCityKeys = new Set<string>();
  for (const city of Object.values(state.cities)) {
    const key = hexKey(city.position);
    if (seenCityKeys.has(key)) continue;
    seenCityKeys.add(key);
    if (isBlockingCityForOwner(state, ownerId, city)) {
      blockers.set(key, { reason: 'foreign-city', entityId: city.id });
    }
  }
  if (isBlockingCampForOwner(ownerId)) {
    for (const camp of Object.values(state.barbarianCamps)) {
      const key = hexKey(camp.position);
      if (!blockers.has(key)) {
        blockers.set(key, { reason: 'barbarian-camp', entityId: camp.id });
      }
    }
  }
  if (isBlockingPirateEnclaveForOwner(ownerId)) {
    for (const enclave of pirateEnclaveAnchorEntries(state)) {
      if (!blockers.has(enclave.key)) {
        blockers.set(enclave.key, { reason: 'pirate-enclave', entityId: enclave.id });
      }
    }
  }
  return blockers;
}

/**
 * Canonical per-unit blocker lookup. Preserves getBlockingMapEntityAt's source
 * priority (first city at a hex, then camp, then enclave) while allowing range
 * queries to perform constant-time lookups for each BFS neighbor.
 */
export function getBlockingMapEntitiesByHex(
  state: GameState,
  unit: Pick<Unit, 'owner' | 'type'>,
): ReadonlyMap<string, BlockingMapEntity> {
  const byOwner = getBlockingMapEntitiesByOwner(state, unit.owner);
  if (!isSpyUnitType(unit.type)) return byOwner;
  // A spy never stands on a city it does not own, allied cities included: it works on a city from
  // the tile next to it (infiltration is an adjacent action). Leaving a foreign spy on a city tile
  // locked the owner out of its own city and stacked it with whatever the city trained.
  const blockers = new Map(byOwner);
  for (const city of Object.values(state.cities)) {
    if (city.owner === unit.owner) continue;
    const key = hexKey(city.position);
    if (!blockers.has(key)) blockers.set(key, { reason: 'foreign-city', entityId: city.id });
  }
  return blockers;
}

/** Shown when a spy tries to enter a city it does not own. */
export const SPY_FOREIGN_CITY_MESSAGE = 'Spies cannot enter a foreign city. Move next to it, then use Infiltrate.';

/** The player-facing reason a blocker refuses `unit`, specialised for a spy at a foreign city. */
export function getBlockingMapEntityMessage(
  unit: Pick<Unit, 'type'>,
  entity: BlockingMapEntity,
): string {
  if (entity.reason === 'foreign-city' && isSpyUnitType(unit.type)) return SPY_FOREIGN_CITY_MESSAGE;
  return BLOCKING_MAP_ENTITY_MESSAGES[entity.reason];
}

/** `getBlockingMapEntityKeys`'s owner-keyed counterpart — see `getBlockingMapEntitiesByOwner`. */
export function getBlockingMapEntityKeysForOwner(state: GameState, ownerId: string): Set<string> {
  return new Set(getBlockingMapEntitiesByOwner(state, ownerId).keys());
}

/**
 * A foreign, unallied city -- or a barbarian camp -- blocks ordinary movement onto its tile
 * exactly like `validateUnitMove`'s rejection checks: this is the single source of truth both
 * that executor and the movement-range preview BFS (`getMovementRange`/
 * `getMovementRangeDetails`) consult, so the two layers can never drift out of sync the way
 * they did before this predicate existed (#843). Returns `null` when `coord` has no blocking
 * entity.
 */
export function getBlockingMapEntityAt(
  state: GameState,
  unit: Unit,
  coord: HexCoord,
): BlockingMapEntity | null {
  return getBlockingMapEntitiesByHex(state, unit).get(hexKey(coord)) ?? null;
}

export const BLOCKING_MAP_ENTITY_MESSAGES: Record<BlockingMapEntity['reason'], string> = {
  'foreign-city': 'Move adjacent, then use the city assault action.',
  'barbarian-camp': 'Move adjacent, then attack to destroy the camp.',
  'pirate-enclave': 'This pirate stronghold can only be destroyed by a warship attacking from an adjacent sea tile.',
};

/**
 * Every hex `unit` cannot enter via ordinary movement due to a blocking map entity
 * (see `getBlockingMapEntityAt`). Callers that only have decomposed occupancy data
 * (not a full `GameState`) -- `getMovementRange`'s two live callers -- compute this set
 * once up front and pass it in, rather than threading `GameState` through the BFS.
 */
export function getBlockingMapEntityKeys(state: GameState, unit: Unit): Set<string> {
  return new Set(getBlockingMapEntitiesByHex(state, unit).keys());
}
