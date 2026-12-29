import type { Result } from '@/kernel/result';
import { requireIndex } from '@/kernel/record-entry';
import { entryOf } from '@/kernel/record-entry';
import { isCityCoastal } from '@/systems/city-lifecycle';
import type { GameState, HexCoord, Unit } from '@/core/types';
import {
  canUnitAttackTarget,
  type AttackTargetOptions,
  type AttackTargetResult,
} from '@/systems/attack-targeting';
import { mapDistance, hexKey, mapNeighbors, canonicalMapCoord } from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getMovementCostForUnit } from '@/systems/unit-movement-cost';
import { getBlockingMapEntityAt, getBlockingMapEntityMessage } from '@/systems/unit-movement-legality';
import { canSpendUnitAction } from '@/systems/unit-order-state';
import { classifyTerritorialRelation, getTerritorialAccessDenial, TERRITORIAL_ACCESS_MESSAGE } from '@/systems/territorial-access';
import { isHostileOwnerTo } from '@/domain/civs';
import { buildUnitOccupancy, getUnitIdsAtCoord } from '@/systems/unit-occupancy';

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

export type TransportActionResult = Result<{ state: GameState; message: string }, TransportFailureReason, { state: GameState; message: string }>;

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

const isTransport = isNavalTransportUnit;

function transportNeighbors(state: GameState, coord: HexCoord): HexCoord[] {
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
  return isTransport(ship) && isLandUnit(unit) && unit.owner === ship.owner;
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

export type EmbarkedAssaultTarget = Extract<AttackTargetResult, { ok: true }> & {
  transportId: string;
};

function isCoastalLandDestination(state: GameState, cargo: Unit, destination: HexCoord): boolean {
  const normalized = canonicalMapCoord(state.map, destination);
  if (!isLandDestination(state, cargo, normalized)) return false;
  return transportNeighbors(state, normalized).some(neighbor => {
    const terrain = state.map.tiles[hexKey(canonicalMapCoord(state.map, neighbor))]?.terrain;
    return terrain === 'coast' || terrain === 'ocean';
  });
}

export function getEmbarkedAssaultTarget(
  state: GameState,
  cargoUnitId: string,
  coord: HexCoord,
  options: AttackTargetOptions = {},
): EmbarkedAssaultTarget | AttackTargetResult {
  const cargo = state.units[cargoUnitId];
  // #1807: the one action-points gate — an unspent same-turn Seize grant funds the
  // attack from aboard like every other attack form. (Plain load/unload keeps its own
  // stricter !hasActed gate: cargo logistics never consume a grant.)
  if (
    !cargo
    || (typeof cargo.health === 'number' && (!Number.isFinite(cargo.health) || cargo.health <= 0))
    || !cargo.transportId
    || state.civilizations[cargo.owner]?.isEliminated
    || !canSpendUnitAction(cargo, state.turn)
  ) return { ok: false, reason: 'no-target' };
  const transport = state.units[cargo.transportId];
  if (
    !transport
    || (typeof transport.health === 'number' && (!Number.isFinite(transport.health) || transport.health <= 0))
    || !isTransport(transport)
    || transport.owner !== cargo.owner
    || !(transport.cargoUnitIds ?? []).includes(cargo.id)
  ) {
    return { ok: false, reason: 'no-target' };
  }
  const destination = canonicalMapCoord(state.map, coord);
  if (mapDistance(state.map, transport.position, destination) !== 1 || !isCoastalLandDestination(state, cargo, destination)) {
    return { ok: false, reason: 'no-target' };
  }
  const effectiveAttacker = { ...cargo, position: { ...transport.position }, transportId: undefined };
  const target = canUnitAttackTarget(state, effectiveAttacker, destination, options);
  return target.ok ? { ...target, transportId: transport.id } : target;
}

/**
 * Return every legal adjacent coastal target for cargo attacking directly from its
 * transport. Keeping enumeration beside validation prevents UI and AI callers from
 * accidentally applying different shoreline rules.
 */
export function getEmbarkedAssaultTargets(
  state: GameState,
  cargoUnitId: string,
  options: AttackTargetOptions = {},
): Array<{ coord: HexCoord; result: EmbarkedAssaultTarget }> {
  const cargo = state.units[cargoUnitId];
  const transport = cargo?.transportId ? state.units[cargo.transportId] : undefined;
  if (!cargo || !transport) return [];

  return transportNeighbors(state, transport.position)
    .map(coord => ({ coord: canonicalMapCoord(state.map, coord), result: getEmbarkedAssaultTarget(state, cargoUnitId, coord, options) }))
    .filter((target): target is { coord: HexCoord; result: EmbarkedAssaultTarget } => target.result.ok);
}

export type EmbarkedAssaultDetachResult =
  | { ok: true; state: GameState; attacker: Unit; transportId: string }
  | { ok: false; state: GameState };

export function detachCargoForEmbarkedAssault(
  state: GameState,
  cargoUnitId: string,
): EmbarkedAssaultDetachResult {
  const cargo = state.units[cargoUnitId];
  const transport = cargo?.transportId ? state.units[cargo.transportId] : undefined;
  if (
    !cargo
    || (typeof cargo.health === 'number' && (!Number.isFinite(cargo.health) || cargo.health <= 0))
    || !transport
    || (typeof transport.health === 'number' && (!Number.isFinite(transport.health) || transport.health <= 0))
    || state.civilizations[cargo.owner]?.isEliminated
    || !isTransport(transport)
    || transport.owner !== cargo.owner
    || !(transport.cargoUnitIds ?? []).includes(cargo.id)
  ) {
    return { ok: false, state };
  }
  const { transportId: _transportId, ...attacker } = cargo;
  const detachedAttacker = { ...attacker, position: { ...transport.position } };
  return {
    ok: true,
    transportId: transport.id,
    attacker: detachedAttacker,
    state: {
      ...state,
      units: {
        ...state.units,
        [transport.id]: { ...transport, cargoUnitIds: (transport.cargoUnitIds ?? []).filter(id => id !== cargo.id) },
        [cargo.id]: detachedAttacker,
      },
    },
  };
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
  if (!isTransport(transport)) return failure('not-transport', 'Choose a Transport');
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

export function loadUnitOntoTransport(
  state: GameState,
  unitId: string,
  transportId: string,
): TransportActionResult {
  const check = canLoadUnitOntoTransport(state, unitId, transportId);
  if (!check.ok) return { ...check, state };

  const unit = requireIndex(state.units, unitId);
  const transport = requireIndex(state.units, transportId);
  const cargoIds = [...(transport.cargoUnitIds ?? [])];
  if (!cargoIds.includes(unitId)) cargoIds.push(unitId);

  return {
    ok: true,
    state: {
      ...state,
      units: {
        ...state.units,
        [transportId]: {
          ...transport,
          cargoUnitIds: cargoIds,
        },
        [unitId]: {
          ...unit,
          transportId,
          position: { ...transport.position },
          movementPointsLeft: 0,
          hasMoved: true,
          hasActed: true,
          isFortified: undefined,
          isResting: false,
        },
      },
    },
    message: `${UNIT_DEFINITIONS[unit.type].name} loaded onto Transport`,
  };
}

export function getUnloadDestinations(state: GameState, transportId: string, cargoUnitId: string): HexCoord[] {
  const transport = state.units[transportId];
  if (!transport || !isTransport(transport) || getTransportCargo(state, transportId).length === 0) return [];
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
  if (!isTransport(transport)) return failure('not-transport', 'Choose a Transport');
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

/**
 * True when disembarking onto `destination` is an uncontested friendly landing:
 * friendly/unclaimed territory (not hostile or closed foreign soil) with no
 * adjacent hostile non-embarked unit. Uncontested friendly disembarkation costs
 * 1 MP instead of ending the unit's turn; contested or hostile landings still
 * consume the rest of the turn.
 */
function isUncontestedFriendlyDisembark(
  state: GameState,
  cargo: Unit,
  destination: HexCoord,
): boolean {
  const normalized = canonicalMapCoord(state.map, destination);
  const tile = state.map.tiles[hexKey(normalized)];
  if (!tile) return false;
  if (tile.owner && isHostileOwnerTo(state, cargo.owner, tile.owner)) return false;
  const relation = classifyTerritorialRelation(state, cargo.owner, tile.owner);
  if (relation === 'war' || relation === 'closed') return false;

  const neighbors = transportNeighbors(state, normalized);
  const neighborKeys = new Set(neighbors.map(n => hexKey(canonicalMapCoord(state.map, n))));
  for (const candidate of Object.values(state.units)) {
    if (candidate.transportId || candidate.airBase) continue;
    if (typeof candidate.health === 'number' && (!Number.isFinite(candidate.health) || candidate.health <= 0)) continue;
    if (!isHostileOwnerTo(state, cargo.owner, candidate.owner)) continue;
    if (neighborKeys.has(hexKey(canonicalMapCoord(state.map, candidate.position)))) {
      return false;
    }
  }
  return true;
}

export function unloadUnitFromTransport(
  state: GameState,
  transportId: string,
  cargoUnitId: string,
  destination: HexCoord,
): TransportActionResult {
  const check = canUnloadUnitFromTransport(state, transportId, cargoUnitId, destination);
  if (!check.ok) return { ...check, state };

  const transport = requireIndex(state.units, transportId);
  const cargo = requireIndex(state.units, cargoUnitId);
  const { transportId: _transportId, ...cargoWithoutTransport } = cargo;
  const normalizedDestination = canonicalMapCoord(state.map, destination);
  const uncontestedFriendly = isUncontestedFriendlyDisembark(state, cargo, normalizedDestination);
  const safeCargoMp = Number.isFinite(cargo.movementPointsLeft) ? cargo.movementPointsLeft : 0;
  const movementPointsLeft = uncontestedFriendly
    ? Math.max(0, safeCargoMp - 1)
    : 0;

  return {
    ok: true,
    state: {
      ...state,
      units: {
        ...state.units,
        [transportId]: {
          ...transport,
          cargoUnitIds: (transport.cargoUnitIds ?? []).filter(unitId => unitId !== cargoUnitId),
        },
        [cargoUnitId]: {
          ...cargoWithoutTransport,
          position: normalizedDestination,
          movementPointsLeft,
          hasMoved: true,
          hasActed: !uncontestedFriendly,
          isFortified: undefined,
          isResting: false,
        },
      },
    },
    message: `${UNIT_DEFINITIONS[cargo.type].name} unloaded from Transport`,
  };
}

export function syncTransportCargoPositions(state: GameState, transportId: string): GameState {
  const transport = state.units[transportId];
  if (!transport || !isTransport(transport) || !(transport.cargoUnitIds ?? []).length) return state;

  let changed = false;
  const nextUnits = { ...state.units };
  for (const cargoUnitId of transport.cargoUnitIds ?? []) {
    const cargo = nextUnits[cargoUnitId];
    if (!cargo || cargo.transportId !== transportId) continue;
    if (hexKey(cargo.position) === hexKey(transport.position)) continue;
    nextUnits[cargoUnitId] = { ...cargo, position: { ...transport.position } };
    changed = true;
  }

  return changed ? { ...state, units: nextUnits } : state;
}
