import type { Result } from '@/kernel/result';
import { requireIndex } from '@/kernel/record-entry';
import type { UnitType } from '@/core/types/unit-type';
import { withUnit } from '@/domain/civs';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getAirBaseCapacity, getAirBaseRoster, isCompatibleBase, type Unit } from '@/domain/units';
import type { AirBaseFailureReason, AirOperationFailureReason } from './air-mission-failure.catalog';

type AirBaseRef = NonNullable<Unit['airBase']>;

type BasingGameState = Parameters<typeof getAirBaseRoster>[0];

export type AirOperationResult = Result<{ state: BasingGameState }, AirOperationFailureReason, { state: BasingGameState }>;
export type AirBaseCheck = Result<{ base: Extract<AirBaseRef, { kind: 'city' }> }, AirBaseFailureReason>;

/**
 * May a new aircraft of `type` be based at `cityId`? `replacingUnitId` names an aircraft that becomes the new one
 * (an in-place upgrade): it already holds a slot, so it is not counted against the capacity.
 */
export function canCompleteAirUnitProduction(
  state: BasingGameState,
  cityId: string,
  type: UnitType,
  replacingUnitId?: string,
): AirBaseCheck {
  const definition = UNIT_DEFINITIONS[type].airOperation;
  if (!definition) return { ok: false, reason: 'not-based-aircraft' };
  const city = state.cities[cityId];
  if (!city) return { ok: false, reason: 'base-missing' };
  const base: Extract<AirBaseRef, { kind: 'city' }> = { kind: 'city', cityId };
  if (!isCompatibleBase(state, { type } as Unit, base)) return { ok: false, reason: 'incompatible-base' };
  const occupied = getAirBaseRoster(state, base).filter(unit => unit.id !== replacingUnitId).length;
  if (occupied >= getAirBaseCapacity(state, base)) return { ok: false, reason: 'base-full' };
  return { ok: true, base };
}

export function baseNewAirUnit(state: BasingGameState, cityId: string, unit: Unit): AirOperationResult {
  // `unit` may already be in `state` (an upgrade); its own slot is then not a competitor.
  const check = canCompleteAirUnitProduction(state, cityId, unit.type, unit.id);
  if (!check.ok) return { ok: false, state, reason: check.reason };
  const city = requireIndex(state.cities, cityId);
  if (city.owner !== unit.owner) return { ok: false, state, reason: 'incompatible-base' };
  return {
    ok: true,
    state: withUnit(state, { ...unit, airBase: check.base, position: { ...city.position } }),
  };
}
