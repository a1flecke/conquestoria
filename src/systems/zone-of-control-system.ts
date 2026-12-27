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

/** Every unit whose zone holds this mover, wherever it stands: the one rule the three queries below answer from. */
function getZoneOfControlSources(state: Readonly<GameState>, mover: Unit): Unit[] {
  if (!isZocEligibleCombatUnit(mover) || isEliminatedCiv(state, mover.owner)) return [];
  const moverDomain = domainOf(mover);
  return Object.values(state.units).filter(candidate => isZocEligibleCombatUnit(candidate)
    && !isEliminatedCiv(state, candidate.owner)
    && domainOf(candidate) === moverDomain
    && isHostileOwnerTo(state, mover.owner, candidate.owner));
}

export function getZoneOfControlAt(
  state: Readonly<GameState>,
  mover: Unit,
  destination: HexCoord,
): ZoneOfControlResult {
  const neighbors = mapNeighbors(state.map, destination);
  const sourceUnitIds = getZoneOfControlSources(state, mover)
    .filter(source => neighbors.some(neighbor => neighbor.q === source.position.q && neighbor.r === source.position.r))
    .map(source => source.id);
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
  const sourceKeys = new Set(getZoneOfControlSources(state, mover).map(source => hexKey(source.position)));
  if (sourceKeys.size === 0) return () => false;
  return destination => mapNeighbors(state.map, destination).some(neighbor => sourceKeys.has(hexKey(neighbor)));
}

/**
 * The keys of the tiles that stop this mover, as plain data for a route search. `counts` limits it to some of the
 * units that exert a zone, such as those the mover's owner can see.
 */
export function getZoneOfControlKeys(
  state: Readonly<GameState>,
  mover: Unit,
  counts: (source: Unit) => boolean,
): Set<string> {
  return new Set(getZoneOfControlSources(state, mover)
    .filter(counts)
    .flatMap(source => mapNeighbors(state.map, source.position).map(hexKey)));
}

function isEliminatedCiv(state: Partial<Pick<GameState, 'civilizations'>>, civId: string): boolean {
  return state.civilizations?.[civId]?.isEliminated === true;
}

/** On how many tiles beside a defender `ownerId` has a unit that lends its weight to the fight. */
export type CombatAdjacentTileCount = (ownerId: string, excludedUnitId?: string, project?: (unit: Unit) => Unit | undefined) => number;

/**
 * The count for one `defender`. A forecast asks up to three times (#2308), so the units on the map are looked through
 * once for all of them, and their tiles are compared without building a key for each.
 */
export function createCombatAdjacentTileCount(state: Readonly<GameState>, defender: Unit): CombatAdjacentTileCount {
  if (!Number.isFinite(defender.health) || defender.health <= 0 || defender.transportId) return () => 0;
  const neighbors = mapNeighbors(state.map, defender.position);
  const beside: Array<{ unit: Unit; tile: HexCoord }> = [];
  for (const unit of Object.values(state.units)) {
    const { q, r } = unit.position;
    const tile = neighbors.find(neighbor => neighbor.q === q && neighbor.r === r);
    if (tile) beside.push({ unit, tile });
  }
  return (ownerId, excludedUnitId, project) => {
    if (isEliminatedCiv(state, ownerId)) return 0;
    const occupied = new Set<HexCoord>();
    for (const { unit, tile } of beside) {
      if (unit.id === excludedUnitId) continue;
      const candidate = project ? project(unit) : unit;
      if (candidate?.owner === ownerId && isZocEligibleCombatUnit(candidate)) occupied.add(tile);
    }
    return occupied.size;
  };
}
