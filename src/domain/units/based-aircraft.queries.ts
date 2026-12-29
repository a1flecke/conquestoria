import type { Unit } from './unit.types';

// #1248: the questions about air basing that movement, occupancy and targeting all ask — "is this unit housed at an
// air base, and so not a map-occupying entity?" and "where do a carrier's based aircraft sit when it moves?". A leaf: it
// reads Unit fields and the unit catalog, so the occupancy/targeting/movement layer no longer imports the air-operations
// system (strikes, interception, rebasing) to ask them. The roster, capacity and mission rules stay in
// air-operations-system.ts.

export function isBasedAirUnit(unit: Unit): boolean {
  return unit.airBase !== undefined;
}
