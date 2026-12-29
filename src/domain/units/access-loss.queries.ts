import type { GameState } from '@/core/types';
import type { PendingEvent } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { BORDER_OBEDIENCE, classifyBorderMover, classifyTerritorialRelation } from './territorial-access.queries';

/**
 * Units left standing inside a border that a transition just closed to them, by owner.
 * Pure `before -> after` diff over the two states: a transition-owned answer (a steady-state
 * scan would replay the same units every turn), derived from the canonical relation rule and
 * nothing persisted. Only border-obeying units that did not move can be stranded.
 */
export function findUnitsStrandedByAccessLoss(before: GameState, after: GameState): Record<string, string[]> {
  const stranded: Record<string, string[]> = {};
  for (const [unitId, unit] of Object.entries(after.units)) {
    if (unit.transportId || unit.airBase || (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))) continue;
    const wasThere = before.units[unitId];
    if (!wasThere || wasThere.owner !== unit.owner || hexKey(wasThere.position) !== hexKey(unit.position)) continue;
    if (!BORDER_OBEDIENCE[classifyBorderMover(unit)]) continue;
    const owner = after.map.tiles[hexKey(unit.position)]?.owner;
    if (!owner || owner === unit.owner) continue;
    if (classifyTerritorialRelation(after, unit.owner, owner) !== 'closed') continue;
    if (classifyTerritorialRelation(before, unit.owner, owner) === 'closed') continue;
    (stranded[unit.owner] ??= []).push(unitId);
  }
  return stranded;
}

/** One `diplomacy:access-lost` per affected civ (deterministic civ order), for the caller to publish. */
export function accessLossNotices(before: GameState, after: GameState): PendingEvent[] {
  return Object.entries(findUnitsStrandedByAccessLoss(before, after))
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([civId, units]) => ({ type: 'diplomacy:access-lost', data: { civId, unitCount: units.length } }));
}
