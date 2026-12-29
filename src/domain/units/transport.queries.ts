import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { HexCoord } from '@/kernel/hex';
import { isCityCoastal } from '@/domain/cities';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { canonicalMapCoord, hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { entryOf } from '@/kernel/record-entry';
import type { Result } from '@/kernel/result';
import { getMovementCostForUnit } from './movement-cost.queries';
import { getBlockingMapEntityAt, getBlockingMapEntityMessage } from './movement-legality.queries';
import { buildUnitOccupancy, getUnitIdsAtCoord } from './occupancy.queries';
import { getTerritorialAccessDenial, TERRITORIAL_ACCESS_MESSAGE } from './territorial-access.queries';

export type TransportFailureReason =
  | 'missing-unit'
  | 'missing-transport'
  | 'not-land-unit'
  | 'not-transport'
  | 'wrong-owner'
  | 'already-loaded'
  | 'no-action'
  | 'not-adjacent-to-shore'
  | 'no-capacity'
  | 'missing-destination'
  | 'invalid-destination'
  | 'destination-occupied'
  | 'destination-not-land'
  // Canonical hostile-structure blockers (#970): a Transport can no more
  // disembark its cargo onto one of these than a land unit can walk onto it
  // (#843 / #845 / #965). Mirrors `getBlockingMapEntityAt`'s reason union.
  | 'foreign-city'
  | 'barbarian-camp'
  | 'pirate-enclave'
  // #871: cargo is an armed land unit the moment it disembarks, so a peaceful sovereign's
  // closed border denies the unload tile exactly as it would deny the same unit walking there.
  | 'closed-border';

export type TransportCheckResult = Result<object, TransportFailureReason, { message: string }>;

function failure(reason: TransportFailureReason, message: string): TransportCheckResult {
  return { ok: false, reason, message };
}

/**
 * A unit that can carry land-unit cargo: a naval hull whose definition declares
 * `cargoCapacity`. The single definition of "is this a transport" — used by the
 * load/unload helpers here and by the `assertCargoReciprocity` invariant and its
 * `normalizeCargoReciprocity` repair (#1000), so all three agree.
 *
 * Returns a plain `boolean` (not a `unit is Unit` type guard): "transport" is a
 * property of `unit.type`, not a structural subtype of `Unit`, so a guard here
 * would narrow the *false* branch of an already-`Unit` value to `never`. Callers
 * that pass `Unit | undefined` keep their own explicit existence check.
 */
export function isNavalTransportUnit(unit: Unit | undefined): boolean {
  if (!unit) return false;
  // Also checks damaged saves, where a unit's type may not exist.
  const def = entryOf(UNIT_DEFINITIONS, unit.type);
  return Boolean(def && (def.domain ?? 'land') === 'naval' && def.cargoCapacity !== undefined);
}

export function transportNeighbors(state: GameState, coord: HexCoord): HexCoord[] {
  return mapNeighbors(state.map, coord);
}

function isLandUnit(unit: Unit): boolean {
  return (UNIT_DEFINITIONS[unit.type].domain ?? 'land') === 'land';
}

/**
 * Shared type-compatibility check between a land unit and a ship, factored
 * out of `canLoadUnitOntoTransport` so naval shore supply (#544,
 * supply-naval.ts) reuses exactly this ownership/domain logic instead of
 * duplicating it — the two call sites can never drift apart.
 */
export function isLandUnitCompatibleWithShip(unit: Unit, ship: Unit): boolean {
  return isNavalTransportUnit(ship) && isLandUnit(unit) && unit.owner === ship.owner;
}

function isCoastalCityShortcut(state: GameState, unit: Unit, transport: Unit): boolean {
  const unitKey = hexKey(unit.position);
  if (hexKey(transport.position) !== unitKey) return false;
  return Object.values(state.cities).some(city =>
    city.owner === unit.owner && hexKey(city.position) === unitKey && isCityCoastal(city, state.map)
  );
}

function isAdjacentLoad(state: GameState, unit: Unit, transport: Unit): boolean {
  return mapDistance(state.map, unit.position, transport.position) === 1
    || isCoastalCityShortcut(state, unit, transport);
}

function isLandDestination(state: GameState, unit: Unit, destination: HexCoord): boolean {
  const normalized = canonicalMapCoord(state.map, destination);
  const tile = state.map.tiles[hexKey(normalized)];
  if (!tile) return false;
  const domain = UNIT_DEFINITIONS[unit.type].domain ?? 'land';
  return domain === 'land' && getMovementCostForUnit(tile.terrain, 'land', UNIT_DEFINITIONS[unit.type].terrainCostOverrides) < Infinity;
}

function isDestinationOccupied(state: GameState, destination: HexCoord): boolean {
  const normalized = canonicalMapCoord(state.map, destination);
  const occupancy = buildUnitOccupancy(state.units);
  return getUnitIdsAtCoord(occupancy, normalized).length > 0;
}

/**
 * The canonical hostile-structure gate (#970), applied to the unload tile from
 * the disembarking cargo unit's point of view. Ordinary movement's executor and
 * range preview both already route through `getBlockingMapEntityAt`; transport
 * unload is the same "a unit arrives on a tile" question, so it consults the same
 * source of truth instead of a bespoke foreign-city-only check.
 *
 * The enumerator (`getUnloadDestinations`) and the validator
 * (`canUnloadUnitFromTransport`) share this one query so the highlighted tiles
 * and the tiles the executor actually accepts can never drift apart -- unlike
 * before #970, where the two kept independent legality lists.
 */
function blockingStructureAt(state: GameState, cargo: Unit, destination: HexCoord) {
  return getBlockingMapEntityAt(state, cargo, canonicalMapCoord(state.map, destination));
}

/**
 * Typed denial for an unload tile the cargo may not arrive on, reusing movement's player-facing
 * copy: first a physical blocker (#970), then territorial access (#871) -- the same two peer
 * questions `validateUnitMove` asks, in the same order. Cargo carries its own category, so the
 * transport hull (naval, exempt) never smuggles an armed unit across a closed border.
 */
function unloadTileFailure(state: GameState, cargo: Unit, destination: HexCoord): TransportCheckResult | null {
  const blocker = blockingStructureAt(state, cargo, destination);
  if (blocker) return failure(blocker.reason, getBlockingMapEntityMessage(cargo, blocker));
  const denial = getTerritorialAccessDenial(state, cargo, canonicalMapCoord(state.map, destination));
  return denial ? failure(denial.reason, TERRITORIAL_ACCESS_MESSAGE) : null;
}

function canCargoSpendUnloadAction(cargo: Unit): boolean {
  return !cargo.hasActed && Number.isFinite(cargo.movementPointsLeft) && cargo.movementPointsLeft > 0;
}

/** Land this cargo could step onto straight from a ship: legal for it, and beside water. */
export function isCoastalLandDestination(state: GameState, cargo: Unit, destination: HexCoord): boolean {
  const normalized = canonicalMapCoord(state.map, destination);
  if (!isLandDestination(state, cargo, normalized)) return false;
  return transportNeighbors(state, normalized).some(neighbor => {
    const terrain = state.map.tiles[hexKey(canonicalMapCoord(state.map, neighbor))]?.terrain;
    return terrain === 'coast' || terrain === 'ocean';
  });
}

export function getUnitCargoSize(unit: Unit): number {
  const definition = UNIT_DEFINITIONS[unit.type];
  if ((definition.domain ?? 'land') === 'naval') return definition.cargoSize ?? 0;
  return definition.cargoSize ?? 1;
}

export function getTransportCapacity(transport: Unit): number {
  return UNIT_DEFINITIONS[transport.type].cargoCapacity ?? 0;
}

export function getTransportCargo(state: GameState, transportId: string): Unit[] {
  const transport = state.units[transportId];
  if (!transport) return [];
  return (transport.cargoUnitIds ?? [])
    .map(unitId => state.units[unitId])
    .filter((unit): unit is Unit => unit !== undefined && unit.transportId === transportId);
}

export function getTransportCargoUsed(state: GameState, transportId: string): number {
  return getTransportCargo(state, transportId).reduce((total, unit) => total + getUnitCargoSize(unit), 0);
}

export function canLoadUnitOntoTransport(
  state: GameState,
  unitId: string,
  transportId: string,
): TransportCheckResult {
  const unit = state.units[unitId];
  if (!unit || (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))) return failure('missing-unit', 'Unit not found');
  const transport = state.units[transportId];
  if (!transport || (typeof transport.health === 'number' && (!Number.isFinite(transport.health) || transport.health <= 0))) return failure('missing-transport', 'Transport not found');
  if (!isNavalTransportUnit(transport)) return failure('not-transport', 'Choose a Transport');
  if (!isLandUnit(unit)) return failure('not-land-unit', 'Only land units can load onto a Transport');
  if (unit.owner !== transport.owner) return failure('wrong-owner', 'Use a friendly Transport');
  if (unit.transportId || unit.airBase) return failure('already-loaded', 'Unit is already aboard a Transport');
  if (unit.hasActed || !Number.isFinite(unit.movementPointsLeft) || unit.movementPointsLeft <= 0) return failure('no-action', 'Unit needs movement left to load');
  if (!isAdjacentLoad(state, unit, transport)) return failure('not-adjacent-to-shore', 'Load next to a friendly Transport');

  const used = getTransportCargoUsed(state, transportId);
  if (used + getUnitCargoSize(unit) > getTransportCapacity(transport)) {
    return failure('no-capacity', 'No room on this Transport');
  }

  return { ok: true };
}

export function getUnloadDestinations(state: GameState, transportId: string, cargoUnitId: string): HexCoord[] {
  const transport = state.units[transportId];
  if (!transport || !isNavalTransportUnit(transport) || getTransportCargo(state, transportId).length === 0) return [];
  const cargo = state.units[cargoUnitId];
  if (!cargo || cargo.transportId !== transportId) return [];
  if (!canCargoSpendUnloadAction(cargo)) return [];

  return transportNeighbors(state, transport.position).filter(destination =>
    isLandDestination(state, cargo, destination)
    && !isDestinationOccupied(state, destination)
    && !unloadTileFailure(state, cargo, destination)
  );
}

export function canUnloadUnitFromTransport(
  state: GameState,
  transportId: string,
  cargoUnitId: string,
  destination: HexCoord,
): TransportCheckResult {
  const transport = state.units[transportId];
  if (!transport) return failure('missing-transport', 'Transport not found');
  if (!isNavalTransportUnit(transport)) return failure('not-transport', 'Choose a Transport');
  const cargo = state.units[cargoUnitId];
  if (!cargo) return failure('missing-unit', 'Cargo unit not found');
  if (cargo.transportId !== transportId || !(transport.cargoUnitIds ?? []).includes(cargoUnitId)) {
    return failure('missing-unit', 'Unit is not aboard this Transport');
  }
  if (!canCargoSpendUnloadAction(cargo)) return failure('no-action', 'Unit needs movement left to unload');
  const normalizedDestination = canonicalMapCoord(state.map, destination);
  if (!isLandDestination(state, cargo, normalizedDestination)) return failure('destination-not-land', 'Unload onto land');
  if (mapDistance(state.map, transport.position, normalizedDestination) !== 1) return failure('invalid-destination', 'Unload next to land');
  if (isDestinationOccupied(state, normalizedDestination)) return failure('destination-occupied', 'Unload tile is occupied');
  const blocked = unloadTileFailure(state, cargo, normalizedDestination);
  if (blocked) return blocked;
  return { ok: true };
}
