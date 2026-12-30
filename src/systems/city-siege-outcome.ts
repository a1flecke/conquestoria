import type { CommandOutcome } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';
import { withUnit } from '@/domain/civs';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { findLegalSpawnTile, spawnNeighbours, syncTransportCargoPositions } from '@/domain/units';
import { removeDestroyedCity } from './city-removal-records';
import { applyCitySiegeDamage, type CitySiegeResult } from './city-siege-system';

type SiegeOutcomeState = Parameters<typeof removeDestroyedCity>[0];

// Immutable state transform for a resolveCitySiegeDamage result. 'blocked' never
// reaches here from a real caller (no HP change to apply) but is a documented no-op
// for callers that don't special-case it.
export function applyCitySiegeOutcome(
  state: SiegeOutcomeState,
  cityId: string,
  result: CitySiegeResult,
): CommandOutcome<SiegeOutcomeState> {
  if (result.outcome === 'blocked') return { state, events: [] };

  const city = state.cities[cityId];
  if (!city) return { state, events: [] };

  if (result.outcome === 'destroyed') {
    // Ships in its port move to adjacent water (cargo with them) if there is a legal tile.
    const removed = removeDestroyedCity(state, cityId);
    let next = removed.state;
    const cityKey = hexKey(city.position);
    const shipsInPort = Object.values(next.units)
      .filter(unit => !unit.transportId && (UNIT_DEFINITIONS[unit.type].domain ?? 'land') === 'naval'
        && hexKey(unit.position) === cityKey)
      .map(unit => unit.id)
      .sort();
    for (const shipId of shipsInPort) {
      const ship = requireIndex(next.units, shipId);
      const water = findLegalSpawnTile(
        next,
        { ownerId: ship.owner, unitType: ship.type, stacking: 'same-owner' },
        spawnNeighbours(next, city.position),
      );
      if (!water) continue;
      next = withUnit(next, { ...ship, position: { ...water } });
      if (ship.cargoUnitIds?.length) next = syncTransportCargoPositions(next, shipId);
    }
    return { state: next, events: removed.events };
  }

  return { state: applyCitySiegeDamage(state, cityId, result), events: [] };
}
