import type { GameState, Unit } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import {
  getVisibility,
  hasPotentiallyConcealableForeignUnit,
  isTrustedObservedLastSeenTile,
  isUnitConcealedFrom,
  type KnownMap,
  type PerceivedUnit,
} from '@/domain/visibility';
import { hexKey } from '@/kernel/hex-utils';
import {
  buildUnitOccupancy,
  findPath,
  findPathToCity,
  getBlockingMapEntitiesByHex,
  getDeniedTerritoryOwners,
  getMovementRangeDetails,
  getTransportCapacity,
  isBlockingCityFor,
  removeUnits,
} from '@/domain/units';
import { isSpyUnitType, UNIT_DEFINITIONS } from '@/domain/roster';
import { buildKnownPathMap } from './ai-path-knowledge';
import { getMajorCiv } from '@/domain/civs';
import { findNearestDockingShore, waterNavigableBy, waterReachingLandmass } from './ai-amphibious-routing';
import { entryOf } from '@/kernel/record-entry';

/** Added operational searches, shared across every plan and lookahead in one civ turn. */
export const MAX_OPERATIONAL_ROUTE_QUERIES = 32;

export interface UnitRecordLookaheadStep {
  readonly kind: 'move' | 'withdraw' | 'rest' | 'hold';
  readonly unitId: string;
}

export interface AIOperationalRouting {
  remainingQueries: number;
  maps: WeakMap<GameState, Map<string, { map: KnownMap; id: number }>>;
  mapIds: Map<string, number>;
  routes: Map<string, HexCoord[] | null>;
  pickupShores: Map<string, HexCoord | null>;
  /** #1934: per known map, the water a pickup shore must face: the plan's ships' (`waterNavigableBy`) or the target's. */
  reachingWater: Map<string, ReadonlySet<string> | null>;
  /** #1934: per state, what each owner can see blocking its way (`knownBlockedHexKeys`), keyed by `blockerKey`. */
  blocked: WeakMap<GameState, Map<string, KnownBlockers>>;
  /** #2252: per state, known structure-only blockers (`knownStructureBlockedHexKeys`), keyed by `blockerKey`. */
  structureBlocked: WeakMap<GameState, Map<string, ReadonlySet<string>>>;
  /** #2252: per state, authoritative structure blockers (`getBlockingMapEntitiesByHex`), keyed by `blockerKey`. */
  liveBlockers: WeakMap<GameState, Map<string, ReadonlySet<string>>>;
  /** #1934: per state and owner, the state as that owner perceives it (`knownPerception`). */
  perception: WeakMap<GameState, Map<string, KnownPerception>>;
  /** #2252: per state and owner, perceived foreign/hostile units (`buildMajorCivPerceivedUnits`). */
  perceivedUnits: WeakMap<GameState, Map<string, readonly PerceivedUnit[]>>;
  /** #2252: per state and owner, whether any foreign unit could change concealment when friendly units move. */
  concealableForeign: WeakMap<GameState, Map<string, boolean>>;
  /** #2252: per `state.units` record, spatial occupancy built once across tactical queries on that record. */
  unitOccupancy: WeakMap<GameState['units'], ReturnType<typeof buildUnitOccupancy>>;
  /** #2308: tiles that refused a move this turn. Somebody out of sight stands there, and nobody is sent there again. */
  shut: Set<string>;
  /** The known-map session open on this routing, if any (`withKnownMapSession`). */
  session?: KnownMapSession;
}

interface KnownBlockers {
  keys: ReadonlySet<string>;
  /** `keys` sorted, as the route cache key spells them. */
  sorted: readonly string[];
}

interface KnownPerception {
  /** The state with this owner's known map, without the units it cannot see and the sites it has not seen. */
  known: GameState;
  /** How many units of `known` stand on each tile, counting only units on the map (not aboard, not based). */
  occupancy: ReadonlyMap<string, number>;
  /** The tiles among those where a unit of another owner stands. */
  foreign: ReadonlySet<string>;
}

interface KnownMapSession {
  owner: string;
  maps: WeakMap<GameState, KnownMap>;
}

function blockerCacheKey(owner: string, isSpy: boolean): string {
  return `${owner}\u0000${isSpy ? 'spy' : 'unit'}`;
}

/**
 * #1934: runs `read` with one known map per state for `owner`, shared by every lookup made while it runs: the
 * routing cache's misses and `read`'s own `source`. Every map in it was built during the call, so it is valid only
 * while no state it holds is written, which is why it closes when `read` returns. A map the routing cache already
 * held before the call is not handed to `source`: the caller's state may have been written since it was built.
 */
export function withKnownMapSession<T>(
  routing: AIOperationalRouting,
  owner: string,
  read: (source: (state: GameState) => KnownMap) => T,
): T {
  const outer = routing.session;
  const session: KnownMapSession = { owner, maps: new WeakMap() };
  routing.session = session;
  try {
    return read(state => sessionKnownMap(session, state, owner));
  } finally {
    routing.session = outer;
  }
}

function sessionKnownMap(session: KnownMapSession, state: GameState, owner: string): KnownMap {
  let map = session.maps.get(state);
  if (!map) {
    map = buildKnownPathMap(state, owner);
    session.maps.set(state, map);
  }
  return map;
}

/** A fresh known map, taken from the open session when it is for this owner. */
function freshKnownMap(routing: AIOperationalRouting, state: GameState, owner: string): KnownMap {
  const session = routing.session;
  return session && session.owner === owner ? sessionKnownMap(session, state, owner) : buildKnownPathMap(state, owner);
}

export function createOperationalRouting(): AIOperationalRouting {
  return {
    remainingQueries: MAX_OPERATIONAL_ROUTE_QUERIES,
    maps: new WeakMap(),
    mapIds: new Map(),
    routes: new Map(),
    pickupShores: new Map(),
    reachingWater: new Map(),
    blocked: new WeakMap(),
    structureBlocked: new WeakMap(),
    liveBlockers: new WeakMap(),
    perception: new WeakMap(),
    perceivedUnits: new WeakMap(),
    concealableForeign: new WeakMap(),
    unitOccupancy: new WeakMap(),
    shut: new Set(),
  };
}

/** #2252: memoized `buildUnitOccupancy(state.units)` per `units` record reference. */
export function getCachedUnitOccupancy(
  state: GameState,
  routing?: AIOperationalRouting,
): ReturnType<typeof buildUnitOccupancy> {
  if (!routing) return buildUnitOccupancy(state.units);
  let occupancy = routing.unitOccupancy.get(state.units);
  if (!occupancy) {
    occupancy = buildUnitOccupancy(state.units);
    routing.unitOccupancy.set(state.units, occupancy);
  }
  return occupancy;
}

/** #2252: memoized perceived-units slice per `(state, owner)`. */
export function getKnownPerceivedUnits(
  state: GameState,
  owner: string,
  compute: (state: GameState, owner: string) => readonly PerceivedUnit[],
  routing?: AIOperationalRouting,
): readonly PerceivedUnit[] {
  if (!routing) return compute(state, owner);
  let byOwner = routing.perceivedUnits.get(state);
  if (!byOwner) {
    byOwner = new Map();
    routing.perceivedUnits.set(state, byOwner);
  }
  let units = byOwner.get(owner);
  if (!units) {
    units = compute(state, owner);
    byOwner.set(owner, units);
  }
  return units;
}

/** #2252: memoized authoritative structure blockers (`getBlockingMapEntitiesByHex`) per `(state, owner, isSpy)`. */
export function liveBlockingEntityHexKeys(
  state: GameState,
  unit: Pick<Unit, 'owner' | 'type'>,
  routing?: AIOperationalRouting,
): ReadonlySet<string> {
  if (!routing) return new Set(getBlockingMapEntitiesByHex(state, unit).keys());
  const key = blockerCacheKey(unit.owner, isSpyUnitType(unit.type));
  let byKey = routing.liveBlockers.get(state);
  if (!byKey) {
    byKey = new Map();
    routing.liveBlockers.set(state, byKey);
  }
  let blockers = byKey.get(key);
  if (!blockers) {
    blockers = new Set(getBlockingMapEntitiesByHex(state, unit).keys());
    byKey.set(key, blockers);
  }
  return blockers;
}

function hasConcealableForeignForOwner(
  routing: AIOperationalRouting,
  state: GameState,
  owner: string,
): boolean {
  let byOwner = routing.concealableForeign.get(state);
  if (!byOwner) {
    byOwner = new Map();
    routing.concealableForeign.set(state, byOwner);
  }
  let value = byOwner.get(owner);
  if (value === undefined) {
    value = hasPotentiallyConcealableForeignUnit(state, owner);
    byOwner.set(owner, value);
  }
  return value;
}

/** Canonical range on this actor's facts; the executor retains the authoritative state. */
export function getKnownOperationalRange(state: GameState, unit: Unit, routing: AIOperationalRouting): HexCoord[] {
  const { known, occupancy } = knownPerception(state, unit.owner, routing);
  // Every other unit on the map is in the way; the unit itself is not.
  const self = known.units[unit.id];
  const selfKey = self && !self.transportId && !self.airBase ? hexKey(self.position) : undefined;
  return getMovementRangeDetails(known, unit.id).reachable.filter(coord => {
    const key = hexKey(coord);
    return (occupancy.get(key) ?? 0) - (key === selfKey ? 1 : 0) <= 0;
  });
}

/** Where a unit can go this turn, as its owner knows the ground. */
export interface KnownMoves {
  /** Tiles it can end its move on. Another unit of its owner may stand there: a tile holds a whole force. */
  readonly reachable: readonly HexCoord[];
  /** Those it gets to with movement left, so it can still act there this turn. */
  readonly actable: readonly HexCoord[];
  /** The movement it has left on each tile, its own included, by hex key. */
  readonly movementLeft: ReadonlyMap<string, number>;
}

/** #2308: `getKnownOperationalRange` for a force that moves as one, with what each unit can still do on arrival. */
export function getKnownMoves(state: GameState, unit: Unit, routing: AIOperationalRouting): KnownMoves {
  const { known, foreign } = knownPerception(state, unit.owner, routing);
  const structures = cachedStructureBlockedHexKeys(state, unit, routing);
  const open = (coord: HexCoord): boolean => {
    const key = hexKey(coord);
    return !foreign.has(key) && !structures.has(key) && !routing.shut.has(key);
  };
  const { reachable, actable, movementLeft } = getMovementRangeDetails(known, unit.id);
  return { reachable: reachable.filter(open), actable: actable.filter(open), movementLeft };
}

/**
 * #1934: the state as `owner` perceives it, which reads nothing of the unit asking: built once per state and owner
 * and shared by every unit's range question about that state, like the known map it holds. Valid while no state it is
 * kept for is written in place, the same condition as the routing cache's known maps.
 */
function knownPerception(state: GameState, owner: string, routing: AIOperationalRouting): KnownPerception {
  let byOwner = routing.perception.get(state);
  if (!byOwner) {
    byOwner = new Map();
    routing.perception.set(state, byOwner);
  }
  let perception = byOwner.get(owner);
  if (!perception) {
    perception = buildKnownPerception(state, owner, routing);
    byOwner.set(owner, perception);
  }
  return perception;
}

function buildKnownPerception(state: GameState, owner: string, routing: AIOperationalRouting): KnownPerception {
  const visibility = state.civilizations[owner]?.visibility;
  const visible = (position: HexCoord) => getVisibility(visibility, position) === 'visible';
  const hiddenUnitIds = Object.values(state.units).filter(other =>
    other.owner !== owner && (!visible(other.position) || isUnitConcealedFrom(state, other, owner)))
    .map(other => other.id);
  // A scratch knowledge slice still uses canonical removal so cargo, wings and
  // rosters cannot leave ghost occupancy behind. No events or authoritative writes.
  const perceived = removeUnits(state, hiddenUnitIds, { reason: 'eliminated' }).state;
  const units = perceived.units;
  const known: GameState = {
    ...perceived,
    map: routing.maps.get(state)?.get(owner)?.map ?? freshKnownMap(routing, state, owner),
    units,
    cities: Object.fromEntries(Object.entries(state.cities).filter(([, city]) => city.owner === owner || visible(city.position))),
    barbarianCamps: Object.fromEntries(Object.entries(state.barbarianCamps).filter(([, camp]) => visible(camp.position))),
    pirates: state.pirates ? {
      ...state.pirates,
      factions: Object.fromEntries(Object.entries(state.pirates.factions).filter(([, faction]) =>
        faction.headquarters.kind !== 'coastal-enclave' || visible(faction.headquarters.position))),
    } : state.pirates,
    ...(state.patrolReveals ? {
      patrolReveals: state.patrolReveals.filter(reveal =>
        reveal.ownerCivId === owner || visible(reveal.center)),
    } : {}),
  };
  const occupancy = new Map<string, number>();
  const foreign = new Set<string>();
  for (const other of Object.values(units)) {
    if (other.transportId || other.airBase) continue;
    const key = hexKey(other.position);
    occupancy.set(key, (occupancy.get(key) ?? 0) + 1);
    if (other.owner !== owner) foreign.add(key);
  }
  return { known, occupancy, foreign };
}

/** #2469 (M3.2): perceived `GameState` for `owner` (known map + visible, non-concealed foreign entities). */
export function getKnownPerceivedState(
  state: GameState,
  owner: string,
  routing: AIOperationalRouting,
): GameState {
  return knownPerception(state, owner, routing).known;
}

export function getKnownPathMap(state: GameState, owner: string, routing: AIOperationalRouting): KnownMap {
  return knownMapFor(state, owner, routing).map;
}

/**
 * #1934 / #2252: a lookahead step that left `map` and `civilizations` as the very same objects (an action that only
 * replaced unit records) has the exact known maps of the step before it, because `buildKnownPathMap` reads nothing
 * else. When `cities`, `barbarianCamps`, and `pirates` are also untouched and `step` names a single friendly
 * unit-record transition (`move`, `withdraw`, `rest`, `hold`) that cannot change foreign concealment, `blocked` and
 * `perception` are carried in O(1) instead of scanning or running `removeUnits` again.
 */
export function carryKnownPathMaps(
  routing: AIOperationalRouting,
  from: GameState,
  to: GameState,
  step?: UnitRecordLookaheadStep,
): void {
  if (to === from || to.map !== from.map || to.civilizations !== from.civilizations) return;
  if (!routing.maps.has(to)) {
    const known = routing.maps.get(from);
    if (known) routing.maps.set(to, new Map(known));
  }
  if (
    to.cities !== from.cities
    || to.barbarianCamps !== from.barbarianCamps
    || to.pirates !== from.pirates
  ) {
    return;
  }
  if (!routing.liveBlockers.has(to)) {
    const live = routing.liveBlockers.get(from);
    if (live) routing.liveBlockers.set(to, new Map(live));
  }
  if (!routing.structureBlocked.has(to)) {
    const structures = routing.structureBlocked.get(from);
    if (structures) routing.structureBlocked.set(to, new Map(structures));
  }
  if (!step) return;
  const prevUnit = entryOf(from.units, step.unitId);
  const nextUnit = entryOf(to.units, step.unitId);
  if (!prevUnit || !nextUnit || prevUnit.owner !== nextUnit.owner) return;
  const owner = prevUnit.owner;
  const oldKey = hexKey(prevUnit.position);
  const newKey = hexKey(nextUnit.position);
  const moved = oldKey !== newKey;
  if (moved && hasConcealableForeignForOwner(routing, from, owner)) return;

  const prevConcealable = routing.concealableForeign.get(from)?.get(owner);
  if (prevConcealable !== undefined && !routing.concealableForeign.has(to)) {
    routing.concealableForeign.set(to, new Map([[owner, prevConcealable]]));
  }

  const prevBlocked = routing.blocked.get(from);
  if (prevBlocked) {
    let toBlocked = routing.blocked.get(to);
    for (const isSpy of [false, true]) {
      const bKey = blockerCacheKey(owner, isSpy);
      const entry = prevBlocked.get(bKey);
      if (entry && !toBlocked?.has(bKey)) {
        if (!toBlocked) {
          toBlocked = new Map();
          routing.blocked.set(to, toBlocked);
        }
        toBlocked.set(bKey, entry);
      }
    }
  }

  const prevPerceivedUnits = routing.perceivedUnits.get(from)?.get(owner);
  if (prevPerceivedUnits && !routing.perceivedUnits.get(to)?.has(owner)) {
    let toPerceived = routing.perceivedUnits.get(to);
    if (!toPerceived) {
      toPerceived = new Map();
      routing.perceivedUnits.set(to, toPerceived);
    }
    toPerceived.set(owner, prevPerceivedUnits);
  }

  const prevPerception = routing.perception.get(from)?.get(owner);
  if (prevPerception && !routing.perception.get(to)?.has(owner)) {
    const nextUnits: Record<string, Unit> = { ...prevPerception.known.units };
    if (nextUnit.id in nextUnits) nextUnits[nextUnit.id] = nextUnit;
    if (moved && nextUnit.cargoUnitIds?.length) {
      for (const cargoId of nextUnit.cargoUnitIds) {
        const cargo = entryOf(to.units, cargoId);
        if (cargo && cargoId in nextUnits) nextUnits[cargoId] = cargo;
      }
    }
    let nextOccupancy = prevPerception.occupancy;
    if (moved && !prevUnit.transportId && !prevUnit.airBase) {
      const updated = new Map(prevPerception.occupancy);
      const oldCount = (updated.get(oldKey) ?? 0) - 1;
      if (oldCount <= 0) updated.delete(oldKey);
      else updated.set(oldKey, oldCount);
      updated.set(newKey, (updated.get(newKey) ?? 0) + 1);
      nextOccupancy = updated;
    }
    let toPerception = routing.perception.get(to);
    if (!toPerception) {
      toPerception = new Map();
      routing.perception.set(to, toPerception);
    }
    toPerception.set(owner, {
      known: { ...prevPerception.known, units: nextUnits },
      occupancy: nextOccupancy,
      foreign: prevPerception.foreign,
    });
  }
}

function knownMapSignature(owner: string, map: KnownMap): string {
  let sig = owner;
  for (const key in map.tiles) {
    const tile = map.tiles[key];
    if (!tile) continue;
    sig += `\u0001${key}\u0002${tile.terrain}\u0002${tile.owner ?? ''}\u0002${tile.hasRoad ? '1' : '0'}\u0002${tile.hasRiver ? '1' : '0'}`;
  }
  for (const edge of map.rivers) {
    sig += `\u0003${edge.from.q},${edge.from.r}>${edge.to.q},${edge.to.r}`;
  }
  return sig;
}

function knownMapFor(state: GameState, owner: string, routing: AIOperationalRouting): { map: KnownMap; id: number } {
  let actorMaps = routing.maps.get(state);
  if (!actorMaps) {
    actorMaps = new Map();
    routing.maps.set(state, actorMaps);
  }
  let knowledge = actorMaps.get(owner);
  if (!knowledge) {
    const map = freshKnownMap(routing, state, owner);
    const signature = knownMapSignature(owner, map);
    let id = routing.mapIds.get(signature);
    if (id === undefined) {
      id = routing.mapIds.size;
      routing.mapIds.set(signature, id);
    }
    knowledge = { map, id };
    actorMaps.set(owner, knowledge);
  }
  return knowledge;
}

/**
 * Tiles this unit's owner can see (or remembers, for a city) are closed to it. Unseen troops never count. #1934: the
 * answer reads only the unit's owner and whether it is a spy (a unit never blocks itself because it never blocks its
 * own side), so it is kept per state for every unit sharing both, like the known map.
 */
export function knownBlockedHexKeys(state: GameState, unit: Unit, routing: AIOperationalRouting): KnownBlockers {
  const key = blockerCacheKey(unit.owner, isSpyUnitType(unit.type));
  let byKey = routing.blocked.get(state);
  if (!byKey) {
    byKey = new Map();
    routing.blocked.set(state, byKey);
  }
  let blockers = byKey.get(key);
  if (!blockers) {
    const keys = buildKnownBlockedHexKeys(state, unit, routing);
    blockers = { keys, sorted: [...keys].sort() };
    byKey.set(key, blockers);
  }
  return blockers;
}

function computeStructureBlockedHexKeys(
  state: GameState,
  unit: Unit,
  routing?: AIOperationalRouting,
): Set<string> {
  const visibility = state.civilizations[unit.owner]?.visibility;
  const blocked = new Set<string>();
  for (const key of liveBlockingEntityHexKeys(state, unit, routing)) {
    const tile = state.map.tiles[key];
    if (tile && getVisibility(visibility, tile.coord) === 'visible') blocked.add(key);
  }
  // Every tile the civ has ever seen is asked, once per state. Few hold a city, so that comes first.
  // A city it remembers as its own but no longer holds has been taken, whoever holds it now.
  const held = new Set(state.civilizations[unit.owner]?.cities);
  const lastSeen = visibility?.lastSeen ?? {};
  for (const key in lastSeen) {
    const snapshot = lastSeen[key];
    if (snapshot?.city && getVisibility(visibility, snapshot.coord) === 'fog'
      && isTrustedObservedLastSeenTile(snapshot)
      && (snapshot.city.owner === unit.owner ? !held.has(snapshot.city.id) : isBlockingCityFor(state, unit, snapshot.city))) blocked.add(key);
  }
  // A pirate stronghold is remembered by the civ's pirate intel, the marker a player sees on the map.
  for (const { lastKnownHeadquarters: base } of Object.values(state.pirates?.intelByCiv[unit.owner] ?? {})) {
    if (base?.kind === 'coastal-enclave' && getVisibility(visibility, base.position) === 'fog') blocked.add(hexKey(base.position));
  }
  return blocked;
}

function cachedStructureBlockedHexKeys(
  state: GameState,
  unit: Unit,
  routing?: AIOperationalRouting,
): ReadonlySet<string> {
  if (!routing) return computeStructureBlockedHexKeys(state, unit);
  const key = blockerCacheKey(unit.owner, isSpyUnitType(unit.type));
  let byKey = routing.structureBlocked.get(state);
  if (!byKey) {
    byKey = new Map();
    routing.structureBlocked.set(state, byKey);
  }
  let blocked = byKey.get(key);
  if (!blocked) {
    blocked = computeStructureBlockedHexKeys(state, unit, routing);
    byKey.set(key, blocked);
  }
  return blocked;
}

/** Whether `key` is in `knownStructureBlockedHexKeys`, read from the cached set without copying it. */
export function isKnownStructureBlocked(
  state: GameState,
  unit: Unit,
  key: string,
  routing?: AIOperationalRouting,
): boolean {
  return cachedStructureBlockedHexKeys(state, unit, routing).has(key);
}

/**
 * The tiles `unit` may never enter that its civ knows of: a blocking city, camp or enclave it sees, and a blocking city
 * or enclave it last saw in fog. Unlike `knownBlockedHexKeys` it leaves out units, which move.
 */
export function knownStructureBlockedHexKeys(
  state: GameState,
  unit: Unit,
  routing?: AIOperationalRouting,
): Set<string> {
  return routing
    ? new Set(cachedStructureBlockedHexKeys(state, unit, routing))
    : computeStructureBlockedHexKeys(state, unit);
}

function buildKnownBlockedHexKeys(state: GameState, unit: Unit, routing?: AIOperationalRouting): Set<string> {
  const blocked = new Set(cachedStructureBlockedHexKeys(state, unit, routing));
  const visibility = getMajorCiv(state.civilizations, unit.owner)?.visibility;
  if (!visibility) return blocked;
  for (const other of Object.values(state.units)) {
    // Friendly troops may be passed through by the canonical executor, even though
    // tactics never selects an occupied final destination.
    if (
      other.owner === unit.owner
      || other.transportId
      || other.airBase
      || !Number.isFinite(other.health)
      || other.health <= 0
    ) continue;
    if (getVisibility(visibility, other.position) === 'visible'
      && !isUnitConcealedFrom(state, other, unit.owner)) blocked.add(hexKey(other.position));
  }
  return blocked;
}

/** #1934: a plan's own transports on the map, sorted by id: the ships its passengers wait for (`getPickupShore`). */
export function planTransportShips(state: GameState, actorId: string, unitIds: Iterable<string>): Unit[] {
  return [...new Set(unitIds)]
    .map(id => entryOf(state.units, id))
    .filter((ship): ship is Unit => ship !== undefined && ship.owner === actorId && !ship.transportId
      && Number.isFinite(ship.health) && ship.health > 0
      && (UNIT_DEFINITIONS[ship.type].domain ?? 'land') === 'naval' && getTransportCapacity(ship) > 0)
    .sort((left, right) => left.id.localeCompare(right.id));
}

/** How far a passenger looks for a shore to be collected from. */
const MAX_PICKUP_SHORE_STEPS = 20;

/**
 * #1866: the shore where a land unit that needs a ship should wait for one. The nearest tile (in land steps, over
 * this civilization's known map, through territory it may enter and around what it can see blocking the way) that
 * touches open water a ship can dock on (`coast` or `ocean`, the water `findPathToCity` docks on). Ties go to the
 * tile nearer the plan target, then to the hex key. The passenger walks here and its ship sails beside it, so both
 * ask this one function, with the same `ships`. `null` when no shore is in reach.
 *
 * #1934: the shore's water must be water one of the plan's `ships` can sail to (`waterNavigableBy`), or, with none
 * assigned yet, water that reaches the target's landmass (`waterReachingLandmass`).
 */
export function getPickupShore(
  state: GameState,
  unit: Unit,
  target: HexCoord,
  routing: AIOperationalRouting,
  ships: readonly Unit[] = [],
): HexCoord | null {
  const { map, id } = knownMapFor(state, unit.owner, routing);
  // A unit may walk through its own side's troops but never stops on one, so a shore one of them holds is no place
  // to wait: the passenger would stand a step away from it for good.
  const occupied = new Set(Object.values(state.units)
    .filter(other => other.id !== unit.id && other.owner === unit.owner && !other.transportId && !other.airBase
      && Number.isFinite(other.health) && other.health > 0)
    .map(other => hexKey(other.position)));
  const canWaitOn = (coord: HexCoord) => hexKey(coord) === hexKey(unit.position) || !occupied.has(hexKey(coord));
  const shipKeys = ships.map(ship => `${ship.type}@${hexKey(ship.position)}`).sort();
  const cacheKey = JSON.stringify([unit.owner, unit.id, unit.type, hexKey(unit.position), hexKey(target), id,
    [...occupied].sort(), shipKeys]);
  if (routing.pickupShores.has(cacheKey)) return routing.pickupShores.get(cacheKey)!;
  const denied = getDeniedTerritoryOwners({ ...state, map }, unit);
  const blocked = knownBlockedHexKeys(state, unit, routing).keys;
  const completedTechs = state.civilizations[unit.owner]?.techState.completed ?? [];
  const waterKey = JSON.stringify([id, shipKeys.length > 0 ? shipKeys : hexKey(target)]);
  let reachingWater = routing.reachingWater.get(waterKey);
  if (reachingWater === undefined) {
    reachingWater = ships.length > 0
      ? waterNavigableBy(map, ships, completedTechs, ship => getDeniedTerritoryOwners({ ...state, map }, ship))
      : waterReachingLandmass(map, target);
    routing.reachingWater.set(waterKey, reachingWater);
  }
  const shore = findNearestDockingShore(map, unit, target, {
    reachingWater,
    completedTechs,
    maxSteps: MAX_PICKUP_SHORE_STEPS,
    canEnter: (key, tile) => !blocked.has(key) && !(tile.owner && denied.has(tile.owner)),
    canWaitOn,
  });
  routing.pickupShores.set(cacheKey, shore);
  return shore;
}

/**
 * A belief route, never an executable command. Visible blockers and remembered cities
 * constrain the canonical pathfinder; unseen troops never do. The current-turn range
 * and real executor still decide how much of the route can actually be traversed.
 * `alsoClosed` closes more tiles to this one search (sides of a city friends already hold, `getEncirclingRoute`).
 */
export function getOperationalRoute(
  state: GameState,
  unit: Unit,
  target: HexCoord,
  routing: AIOperationalRouting,
  alsoClosed?: ReadonlySet<string>,
): HexCoord[] | null {
  const knowledge = knownMapFor(state, unit.owner, routing);
  const { map } = knowledge;
  const { keys: blocked, sorted: sortedBlocked } = knownBlockedHexKeys(state, unit, routing);
  const denied = getDeniedTerritoryOwners({ ...state, map }, unit);
  const completedTechs = getMajorCiv(state.civilizations, unit.owner)?.techState.completed ?? [];
  const key = JSON.stringify([
    unit.owner, unit.id, unit.type, hexKey(unit.position), hexKey(target), knowledge.id,
    sortedBlocked, [...denied].sort(), completedTechs, ...(alsoClosed ? [[...alsoClosed].sort()] : []),
  ]);
  if (routing.routes.has(key)) return routing.routes.get(key)!;
  if (routing.remainingQueries <= 0) return null;
  routing.remainingQueries -= 1;
  const blockedHexKeys = alsoClosed ? new Set([...blocked, ...alsoClosed]) : blocked;
  const options = { unit, completedTechs, deniedOwnerIds: denied, blockedHexKeys };
  // #1866: a ship routes on water and docks beside a coastal city it cannot path onto.
  const route = UNIT_DEFINITIONS[unit.type].domain === 'naval'
    ? findPathToCity(unit.position, target, map, 'naval', options)
    : findPath(unit.position, target, map, 'land', options);
  routing.routes.set(key, route);
  return route;
}
