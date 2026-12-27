/** Runs an AI turn step by step and notes every unit a step gave orders to without holding it (#2310). */
import type { GameState, Unit } from '@/core/types';
import type { PreparedMajorCivPlan } from '@/engine/ai/ai-prepared-turn';
import type { AgendaItem, UnitHolder } from '@/engine/ai/ai-turn-agenda';
import { AI_AGENDA, openAITurn } from '@/engine/ai/basic-ai';
import type { EventBus } from '@/kernel/event-bus';

/** What an order leaves on a unit. Cargo is carried by its hull, so where it is says nothing about who ordered it. */
const orderMarks = (unit: Unit): string => JSON.stringify([
  unit.transportId ?? unit.position, unit.movementPointsLeft, unit.hasActed, unit.automation ?? null,
]);

export interface Misorder {
  readonly step: string;
  readonly unitId: string;
  readonly type: string;
  readonly holder: UnitHolder | 'nobody';
}

export function runWatchedTurn(
  state: GameState, prepared: PreparedMajorCivPlan, bus: EventBus, agenda: readonly AgendaItem[] = AI_AGENDA,
): { state: GameState; misorders: Misorder[]; ordered: Set<string> } {
  const { state: opened, turn } = openAITurn(state, prepared, bus);
  const misorders: Misorder[] = [];
  const ordered = new Set<string>();
  if (!turn) return { state: opened, misorders, ordered };
  let next = opened;
  for (const { name, run, orders = [] } of agenda) {
    const before = next;
    next = run(before, turn);
    if (next.units === before.units) continue;
    for (const unit of Object.values(before.units)) {
      const after = next.units[unit.id];
      if (unit.owner !== prepared.civId || after === unit || !after || orderMarks(after) === orderMarks(unit)) continue;
      ordered.add(`${name}:${unit.id}`);
      const holder = turn.units.holderOf(unit.id);
      if (holder === undefined || !orders.includes(holder)) {
        misorders.push({ step: name, unitId: unit.id, type: unit.type, holder: holder ?? 'nobody' });
      }
    }
  }
  return { state: next, misorders, ordered };
}
