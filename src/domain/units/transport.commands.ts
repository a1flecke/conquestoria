import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { HexCoord } from '@/kernel/hex';
import { isHostileOwnerTo } from '@/domain/civs';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { canonicalMapCoord, hexKey } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import type { Result } from '@/kernel/result';
import { classifyTerritorialRelation } from './territorial-access.queries';
import {
  canLoadUnitOntoTransport,
  canUnloadUnitFromTransport,
  isNavalTransportUnit,
  type TransportFailureReason,
  transportNeighbors,
} from './transport.queries';

export type TransportActionResult = Result<{ state: GameState; message: string }, TransportFailureReason, { state: GameState; message: string }>;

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
    || !isNavalTransportUnit(transport)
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
  if (!transport || !isNavalTransportUnit(transport) || !(transport.cargoUnitIds ?? []).length) return state;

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
