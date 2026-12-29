import type { GameState } from '@/core/types';
import { getCapitalCityId, withUnit } from '@/domain/civs';
import { findStrandedUnitExit, isUnitStranded } from './stranded-units.queries';
import { syncTransportCargoPositions } from './transport.commands';

/**
 * #1698: after ownership changes in place (a city-state conquered or graduated, a breakaway seceding or rejoining),
 * each listed unit that is stranded (`isUnitStranded`) steps out by the one rule (`findStrandedUnitExit`, home is
 * its owner's capital). A unit with nowhere legal to go stays; nothing is deleted. Units are visited in id order,
 * so the result is deterministic. Returns `state` itself when nothing moved.
 */
export function settleStrandedUnits(state: GameState, unitIds: readonly string[]): GameState {
  let next = state;
  for (const unitId of [...unitIds].sort()) {
    const unit = next.units[unitId];
    if (!unit || !isUnitStranded(next, unit)) continue;
    const home = getCapitalCityId(next, unit.owner);
    const destination = findStrandedUnitExit(next, unit, unit.position, home ? next.cities[home]?.position : undefined);
    if (!destination) continue;
    next = withUnit(next, { ...unit, position: { ...destination } });
    if ((unit.cargoUnitIds?.length ?? 0) > 0) next = syncTransportCargoPositions(next, unitId);
  }
  return next;
}
