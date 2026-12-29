/**
 * #2308: the enemy units a civilization knows of, as units a forecast can read. What it sees stands as it appears (a
 * disguised agent is its cover). What it only remembers stands where it was last seen, as hurt as it looked then.
 */
import type { GameState, HexCoord, Unit } from '@/core/types';
import { draftOf } from '@/kernel/immutability';
import { getVisibility, HEALTH_BAND_MIDPOINTS, type PerceivedUnit } from '@/domain/visibility';
import { isNavalTransportUnitType, UNIT_DEFINITIONS } from '@/domain/roster';
import { createUnit } from '@/systems/unit-lifecycle';
import { isAIHostileOwner, isAIHostileUnit } from './ai-hostility';
import { observedDefender } from './ai-tactics-prediction';

/** The hostile units on the map that `actorId` sees now and may fight. */
export function seenFoes(state: GameState, actorId: string): Unit[] {
  return Object.values(state.units).flatMap(unit => {
    if (unit.owner === actorId || unit.transportId || unit.airBase || !Number.isFinite(unit.health) || unit.health <= 0) return [];
    const seen = observedDefender(state, actorId, unit.id);
    return seen && isAIHostileUnit(state, actorId, seen) ? [seen] : [];
  });
}

/**
 * Whether a unit `actorId` sees on `hex` is none of its enemies: its own, or a visitor from a civilization it is not at
 * war with. Nobody walks into a city past one, and there is no fighting it out of the way.
 */
export function bystanderOn(state: GameState, actorId: string, hex: HexCoord): boolean {
  return Object.values(state.units).some(unit => {
    if (unit.position.q !== hex.q || unit.position.r !== hex.r || unit.transportId || unit.airBase || !Number.isFinite(unit.health) || unit.health <= 0) return false;
    if (unit.owner === actorId) return true;
    const seen = observedDefender(state, actorId, unit.id);
    return seen !== undefined && !isAIHostileUnit(state, actorId, seen);
  });
}

/** The hostile fighters `actorId` has lost sight of, from what it remembers. `seen` are the ones it has in view. */
export function rememberedFoes(
  state: GameState,
  actorId: string,
  known: readonly PerceivedUnit[],
  seen: readonly Unit[],
): Unit[] {
  const visibility = state.civilizations[actorId]?.visibility;
  const inView = new Set(seen.map(unit => unit.id));
  const counters = draftOf(state.idCounters);
  return known.flatMap(memory => {
    const { id, type, position, owner, healthBand } = memory;
    if (memory.confidence !== 'remembered' || !type || !position || inView.has(id)) return [];
    const isTransport = isNavalTransportUnitType(type);
    if ((UNIT_DEFINITIONS[type].strength <= 0 && !isTransport) || !isAIHostileOwner(state, actorId, owner)) return [];
    // The tile is in view and the unit is not on it: it has moved on.
    if (getVisibility(visibility, position) === 'visible') return [];
    const unit = createUnit(type, owner, position, counters);
    return [{ ...unit, id, health: HEALTH_BAND_MIDPOINTS[healthBand ?? 'healthy'] }];
  });
}
