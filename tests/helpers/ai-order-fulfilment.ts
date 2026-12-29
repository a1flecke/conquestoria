import { demandSourceKeys } from '@/engine/ai/ai-demand-sources';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import type { AIForceDemand } from '@/engine/ai/ai-unit-assignment';
import type { GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { draftOf } from '@/kernel/immutability';
import type { WorkingState } from '@/core/working-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { owned } from './owned-state';

/**
 * #1934: a computer player that is given what it ordered must stop ordering it. An order that ignores what the civ
 * already owns trains one more unit every round without end (#1693, #2221), which only a 200-round campaign showed.
 */
type Planner = (state: GameState, civId: string) => { forceDemands: AIForceDemand[] };

export interface FillResult {
  asked: boolean;
  /** Units given when the source stopped asking, or null if it never did (or never asked). */
  stoppedAfter: number | null;
  stillAsking: AIForceDemand[];
}

/** Demands of `civId` still short that name `source`; a trailing ':' matches as a prefix. */
export function unmetOrders(
  state: GameState, civId: string, source: string, plan: Planner = prepareMajorCivStrategicPlan,
): AIForceDemand[] {
  return plan(state, civId).forceDemands.filter(demand => demand.missing > 0
    && demandSourceKeys(demand).some(id => source.endsWith(':') ? id.startsWith(source) : id === source));
}

/** Plan, give one unit per `fill`, and plan again, on a copy of `state`, until `source` stops asking. */
export function fillUntilSatisfied(
  state: GameState, civId: string, source: string,
  fill: (state: WorkingState, order: AIForceDemand) => void, maxFills: number,
  plan: Planner = prepareMajorCivStrategicPlan,
): FillResult {
  const current = draftOf(state);
  let unmet = unmetOrders(current, civId, source, plan);
  if (unmet.length === 0) return { asked: false, stoppedAfter: null, stillAsking: [] };
  for (let given = 1; given <= maxFills; given++) {
    fill(current, unmet[0]!);
    unmet = unmetOrders(current, civId, source, plan);
    if (unmet.length === 0) return { asked: true, stoppedAfter: given, stillAsking: [] };
  }
  return { asked: true, stoppedAfter: null, stillAsking: unmet };
}

/** Create the unit and add it to both the world and the civ's roster. */
export function giveUnit(state: WorkingState, civId: string, type: UnitType, at: HexCoord): Unit {
  const unit = createUnit(type, civId, { ...at }, state.idCounters);
  state.units[unit.id] = unit;
  owned(state.civilizations, civId).units.push(unit.id);
  return unit;
}
