import type { AIStrategicPlan } from '@/core/types/ai';
import type { GameState, HexCoord } from './ai-perception';
import { hexKey, mapDistance } from '@/systems/hex-utils';
import { entryOf } from '@/systems/record-entry';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { countAIStrategicRoleCapabilities } from '@/systems/unit-strategic-roles';

/** How close to the staging city a land unit must stand to count as gathered. */
export const CAPTURE_STAGING_RADIUS = 2;

/**
 * #1934: where a capture force gathers before it advances: its own city nearest the target, on the target's landmass.
 * A unit there is in supply and can heal. Without it a mobilizing unit walked to the target alone, ran out of supply
 * beside it and withdrew the whole plan just as the next unit arrived; in lh-hotseat-medium ai-2 fought a
 * one-warrior seat that way for 240 rounds. Undefined across water (the crossing has its own staging) and for any
 * other plan. Reads only the civ's own cities and the target's last known tile.
 */
export function captureStagingPoint(state: GameState, plan: AIStrategicPlan): HexCoord | undefined {
  if (plan.objective !== 'capture' || plan.target.kind !== 'city') return undefined;
  const target = plan.target.lastKnownPosition;
  const landmass = entryOf(state.map.tiles, hexKey(target))?.regionKey;
  if (!landmass) return undefined;
  const staging = Object.values(state.cities)
    .filter(city => city.owner === plan.actorId && entryOf(state.map.tiles, hexKey(city.position))?.regionKey === landmass)
    // straight-line: only cities on the target's own landmass are left
    .map(city => ({ city, distance: mapDistance(state.map, city.position, target) }))
    .sort((left, right) => left.distance - right.distance || left.city.id.localeCompare(right.city.id))
    .at(0);
  return staging ? { ...staging.city.position } : undefined;
}

function landUnits(state: GameState, unitIds: readonly string[]) {
  return unitIds.flatMap(unitId => {
    const unit = entryOf(state.units, unitId);
    return unit && (UNIT_DEFINITIONS[unit.type].domain ?? 'land') === 'land' ? [unit] : [];
  });
}

/**
 * Where this force must gather first, if anywhere: the staging city while its land units are scattered (two more than
 * twice `CAPTURE_STAGING_RADIUS` apart) or still short of the plan's roles. A complete force already together goes on.
 */
export function captureRallyPoint(state: GameState, plan: AIStrategicPlan, unitIds: readonly string[]): HexCoord | undefined {
  const stage = captureStagingPoint(state, plan);
  if (!stage) return undefined;
  const land = landUnits(state, unitIds);
  const together = land.every((unit, index) => land.slice(index + 1).every(other =>
    mapDistance(state.map, unit.position, other.position) <= 2 * CAPTURE_STAGING_RADIUS));
  const capable = countAIStrategicRoleCapabilities(
    unitIds.flatMap(unitId => entryOf(state.units, unitId) ?? []), plan.requiredRoles);
  const complete = Object.entries(plan.requiredRoles).every(([role, desired]) =>
    (capable[role as keyof typeof capable] ?? 0) >= desired);
  return together && complete ? undefined : stage;
}

/** The assigned units that have gathered: land units within `CAPTURE_STAGING_RADIUS` of the staging point. */
export function stagedUnitIds(state: GameState, stage: HexCoord, unitIds: readonly string[]): string[] {
  return unitIds.filter(unitId => {
    const unit = entryOf(state.units, unitId);
    if (!unit) return false;
    if ((UNIT_DEFINITIONS[unit.type].domain ?? 'land') !== 'land') return true;
    return mapDistance(state.map, unit.position, stage) <= CAPTURE_STAGING_RADIUS;
  });
}
