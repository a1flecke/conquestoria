// src/systems/world-actor-queries.ts
// #1248: read-only facts about the crisis world-actors (the Rogue Elephant host) that code
// outside them needs — combat's handler command bonus. Pure functions of GameState: no state is changed here, and
// the actors' turns and spawning stay in rogue-elephant-host-system.ts and stampede-system.ts. A leaf, so combat
// resolution does not import the world-actor turns (movement, pathfinding, combat) to ask a question. Whether a
// production discount charge is still usable is production-discount-charges.ts.
import type { GameState } from '@/core/types';
import { mapDistance } from '@/kernel/hex-utils';

/** One viewer-independent combat fact; callers may present it only after visibility checks. */
export function getRogueElephantCommandFact(
  state: GameState,
  elephantUnitId: string,
): { percent: 20; handlerUnitId: string } | undefined {
  const elephant = state.units[elephantUnitId];
  if (!elephant
    || elephant.type !== 'rogue_elephant'
    || !Number.isFinite(elephant.health)
    || elephant.health <= 0
    || elephant.transportId
    || elephant.airBase) return undefined;
  for (const host of Object.values(state.rogueElephantHosts ?? {})) {
    if (host.phase !== 'active' || !host.forceId) continue;
    const force = state.crisisForces?.[host.forceId];
    if (!force?.unitIds.includes(elephantUnitId)) continue;
    const handler = force.unitIds.map(unitId => state.units[unitId])
      .find((unit): unit is NonNullable<typeof unit> =>
        unit?.type === 'rogue_handler' && Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase);
    if (handler && mapDistance(state.map, handler.position, elephant.position) <= 2) return { percent: 20, handlerUnitId: handler.id };
  }
  return undefined;
}
