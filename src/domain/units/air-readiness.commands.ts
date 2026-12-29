import type { Unit } from './unit.types';
import {
  AIR_MAX_STRAIN,
  AIR_MISSION_STRAIN,
  type AirReadinessMission,
  readStrain,
  unitParticipatesInAirReadiness,
} from './air-readiness.queries';

/** Returns the unit with `mission`'s strain added (bounded). Used by the mission executors. */
export function withAirStrain<T extends Unit>(unit: T, mission: AirReadinessMission): T {
  if (!unitParticipatesInAirReadiness(unit)) return unit;
  const next = Math.min(AIR_MAX_STRAIN, readStrain(unit) + AIR_MISSION_STRAIN[mission]);
  return { ...unit, airStrain: next };
}
