import type { GameState, HexCoord, Unit } from '@/core/types';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { UNIT_CLASS_BY_TYPE } from '@/systems/unit-modifier-definitions';
// #1010: import from the catalog leaf, not the unit-system barrel — unit-system
// imports getZoneOfControlAt from here, so this used to be an import cycle.
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { isHostileOwnerTo } from '@/systems/owner-hostility';

function domainOf(unit: Unit): 'land' | 'naval' | 'air' {
  return UNIT_DEFINITIONS[unit.type].domain ?? 'land';
}

export function isZocEligibleCombatUnit(unit: Unit): boolean {
  const definition = UNIT_DEFINITIONS[unit.type];
  return !unit.transportId
    && !unit.airBase
    && Number.isFinite(unit.health)
    && unit.health > 0
    && definition.strength > 0
    && domainOf(unit) !== 'air'
    && !UNIT_CLASS_BY_TYPE[unit.type].includes('recon');
}

export interface ZoneOfControlResult {
  limited: boolean;
  sourceUnitIds: readonly string[];
}

export function getZoneOfControlAt(
  state: Readonly<GameState>,
  mover: Unit,
  destination: HexCoord,
): ZoneOfControlResult {
  if (!isZocEligibleCombatUnit(mover) || isEliminatedCiv(state, mover.owner)) return { limited: false, sourceUnitIds: [] };
  const neighbors = mapNeighbors(state.map, destination);
  const sourceUnitIds = Object.values(state.units)
    .filter(candidate => isZocEligibleCombatUnit(candidate)
      && !isEliminatedCiv(state, candidate.owner)
      && domainOf(candidate) === domainOf(mover)
      && isHostileOwnerTo(state, mover.owner, candidate.owner)
      && neighbors.some(neighbor => neighbor.q === candidate.position.q && neighbor.r === candidate.position.r))
    .map(candidate => candidate.id);
  return { limited: sourceUnitIds.length > 0, sourceUnitIds };
}

/**
 * #1934: `getZoneOfControlAt(state, mover, destination).limited` for many destinations of one mover, as the movement
 * range asks it for every tile it reaches. The units that exert a zone on this mover are found once, by position,
 * instead of once per destination. Valid for as long as `state` is not written.
 */
export function createZoneOfControlProbe(
  state: Readonly<GameState>,
  mover: Unit,
): (destination: HexCoord) => boolean {
  if (!isZocEligibleCombatUnit(mover) || isEliminatedCiv(state, mover.owner)) return () => false;
  const moverDomain = domainOf(mover);
  const sourceKeys = new Set<string>();
  for (const candidate of Object.values(state.units)) {
    if (isZocEligibleCombatUnit(candidate)
      && !isEliminatedCiv(state, candidate.owner)
      && domainOf(candidate) === moverDomain
      && isHostileOwnerTo(state, mover.owner, candidate.owner)) sourceKeys.add(hexKey(candidate.position));
  }
  if (sourceKeys.size === 0) return () => false;
  return destination => mapNeighbors(state.map, destination).some(neighbor => sourceKeys.has(hexKey(neighbor)));
}

function isEliminatedCiv(state: Partial<Pick<GameState, 'civilizations'>>, civId: string): boolean {
  return state.civilizations?.[civId]?.isEliminated === true;
}

export function getCombatAdjacentOccupiedTileCount(
  state: Readonly<GameState>,
  ownerId: string,
  defender: Unit,
  excludedUnitId?: string,
  project?: (unit: Unit) => Unit | undefined,
): number {
  if (isEliminatedCiv(state, ownerId) || !Number.isFinite(defender.health) || defender.health <= 0 || defender.transportId || defender.airBase) return 0;
  const neighbors = mapNeighbors(state.map, defender.position);
  const keys = new Set(neighbors.map(hexKey));
  const occupied = new Set<string>();
  for (const unit of Object.values(state.units)) {
    const key = hexKey(unit.position);
    if (unit.id === excludedUnitId || !keys.has(key)) continue;
    const candidate = project ? project(unit) : unit;
    if (candidate?.owner === ownerId && isZocEligibleCombatUnit(candidate)) occupied.add(key);
  }
  return occupied.size;
}
