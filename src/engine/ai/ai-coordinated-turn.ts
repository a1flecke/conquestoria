/**
 * #2308: one civilization's coordinated turn while it is under way. Fights, landings, the march and the aircraft all
 * give their orders here, through the executor every other AI order goes through. A refused order changes nothing, and
 * the next one starts from the board as the last one left it.
 */
import type { GameState } from '@/core/types';
import type { EventBus } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { entryOf } from '@/kernel/record-entry';
import { withUnit } from '@/domain/civs';
import { executeAction, type CoordinatedOrders } from './ai-major-turn';
import type { AIOperationalRouting } from './ai-operational-routing';
import type { AITacticalAction } from './ai-tactics-prediction';
import type { AIDecisionWhy } from './ai-decision-why';

export interface TurnUnderway extends CoordinatedOrders {
  /** The board as the last order left it. */
  readonly state: GameState;
  /** Keeps a unit from being ordered by anybody else this turn, and ends the standing order it had. */
  claim(unitId: string): void;
  /**
   * Carries `action` out and claims its unit; `false`, with nothing changed, when the rules refuse it. A tile that refuses
   * a move is shut for the rest of the turn, so whoever is refused can choose again.
   */
  order(action: AITacticalAction, why: AIDecisionWhy): boolean;
  /** Takes a board changed by something no unit was ordered to do, such as a look from the air. */
  advance(next: GameState): void;
}

export function beginCoordinatedTurn(
  state: GameState, civId: string, bus: EventBus, routing: Pick<AIOperationalRouting, 'shut'>,
): TurnUnderway {
  let now = state;
  const steps: CoordinatedOrders['steps'][number][] = [];
  const unitIds = new Set<string>();
  const claim = (unitId: string): void => {
    unitIds.add(unitId);
    const unit = entryOf(now.units, unitId);
    if (!unit?.automation) return;
    const { automation: _ended, ...freed } = unit;
    now = withUnit(now, freed);
  };
  return {
    get state() { return now; },
    steps,
    unitIds,
    claim,
    order(action, why) {
      const done = executeAction(now, action, civId, bus);
      if (!done.succeeded) {
        if (action.kind === 'move') routing.shut.add(hexKey(action.destination));
        return false;
      }
      for (const each of [action, ...done.followUps]) steps.push({ action: each, before: now, after: done.state, why });
      now = done.state;
      claim(action.unitId);
      return true;
    },
    advance(next) { now = next; },
  };
}
