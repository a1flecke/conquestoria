import type { AirBaseRef, Unit } from './unit.types';
import type { GameState } from '@/core/types';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { mapDistance } from '@/kernel/hex-utils';

export function getAirBaseRoster(state: GameState, base: AirBaseRef): Unit[] {
  return Object.values(state.units)
    .filter(unit => unit.airBase !== undefined
      && isSameAirBase(unit.airBase, base)
      && !(typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0)))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function hasAirForceCommand(state: GameState, civId: string): boolean {
  return Object.entries(state.builtNationalProjects ?? {})
    .some(([key, project]) => project.civId === civId && key === `${civId}:air_force_command`);
}

export function isSameAirBase(left: AirBaseRef, right: AirBaseRef): boolean {
  return left.kind === right.kind
    && (left.kind === 'city' && right.kind === 'city'
      ? left.cityId === right.cityId
      : left.kind === 'carrier' && right.kind === 'carrier' && left.unitId === right.unitId);
}

export function getAirBaseCapacity(state: GameState, base: AirBaseRef): number {
  if (base.kind === 'carrier') {
    const host = state.units[base.unitId];
    if (!host || (typeof host.health === 'number' && (!Number.isFinite(host.health) || host.health <= 0))) return 0;
    return UNIT_DEFINITIONS[host.type].carrierDeckCapacity ?? 0;
  }
  const city = state.cities[base.cityId];
  if (!city) return 0;
  if (city.buildings.includes('airfield')) return hasAirForceCommand(state, city.owner) ? 4 : 3;
  if (city.buildings.includes('helicopter_base')) return 2;
  if (city.buildings.includes('stealth_airbase')) return 2;
  return 0;
}

function getAirBaseOwner(state: GameState, base: AirBaseRef): string | undefined {
  return base.kind === 'city' ? state.cities[base.cityId]?.owner : state.units[base.unitId]?.owner;
}

export function getAirBasePosition(state: GameState, base: AirBaseRef) {
  return base.kind === 'city' ? state.cities[base.cityId]?.position : state.units[base.unitId]?.position;
}

function getAirBaseKinds(state: GameState, base: AirBaseRef): string[] {
  if (base.kind === 'carrier') {
    const hostType = state.units[base.unitId]?.type;
    // #582: any carrier-family hull (Carrier, Supercarrier, ...) reports
    // 'carrier' -- driven by carrierDeckCapacity, not a hardcoded type name,
    // so a new carrier-family hull needs no change here.
    return hostType && UNIT_DEFINITIONS[hostType].carrierDeckCapacity != null ? ['carrier'] : [];
  }
  const buildings = state.cities[base.cityId]?.buildings ?? [];
  return ['airfield', 'helicopter_base', 'stealth_airbase'].filter(kind => buildings.includes(kind));
}

export function getAirBaseKind(state: GameState, base: AirBaseRef): string | undefined {
  return getAirBaseKinds(state, base)[0];
}

export function isCompatibleBase(state: GameState, unit: Unit, base: AirBaseRef): boolean {
  const definition = UNIT_DEFINITIONS[unit.type].airOperation;
  if (!definition) return false;
  return getAirBaseKinds(state, base).some(baseKind => definition.baseKinds.includes(baseKind as never));
}

export function airDistance(state: GameState, from: { q: number; r: number }, to: { q: number; r: number }): number {
  return mapDistance(state.map, from, to);
}

export function getLegalRebaseDestinations(state: GameState, unitId: string): AirBaseRef[] {
  const aircraft = state.units[unitId];
  if (
    !aircraft
    || (typeof aircraft.health === 'number' && (!Number.isFinite(aircraft.health) || aircraft.health <= 0))
    || aircraft.hasActed
    || !UNIT_DEFINITIONS[aircraft.type].airOperation?.missions.includes('rebase')
  ) return [];
  return reachableBases(state, unitId);
}

// Emergency evacuation depends on reach and capacity even after a sortie.
export function reachableBases(state: GameState, unitId: string): AirBaseRef[] {
  const unit = state.units[unitId];
  const definition = unit && UNIT_DEFINITIONS[unit.type].airOperation;
  const source = unit?.airBase && getAirBasePosition(state, unit.airBase);
  if (!unit || !definition || !source) return [];
  const candidates: AirBaseRef[] = [
    ...Object.keys(state.cities).sort().map(cityId => ({ kind: 'city' as const, cityId })),
    // #582: any carrier-family hull, not just plain 'carrier' -- same
    // carrierDeckCapacity-driven check as getAirBaseKind above.
    ...Object.values(state.units)
      .filter(candidate => (
        UNIT_DEFINITIONS[candidate.type].carrierDeckCapacity != null
        && !candidate.transportId
        && !candidate.airBase
        && !(typeof candidate.health === 'number' && (!Number.isFinite(candidate.health) || candidate.health <= 0))
      ))
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(candidate => ({ kind: 'carrier' as const, unitId: candidate.id })),
  ];
  return candidates.filter(base => {
    if (unit.airBase && isSameAirBase(base, unit.airBase)) return false;
    const position = getAirBasePosition(state, base);
    return getAirBaseOwner(state, base) === unit.owner
      && isCompatibleBase(state, unit, base)
      && getAirBaseRoster(state, base).length < getAirBaseCapacity(state, base)
      && position !== undefined
      && airDistance(state, source, position) <= definition.ferryRange;
  });
}
