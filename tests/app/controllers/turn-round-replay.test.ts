import { workingStateOf } from '@/core/working-state';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processImprovementTurns } from '@/systems/improvement-turn-system';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { processTurn } from '@/engine/turn/turn-manager';
import { applyStrategicWarningTransitions } from '@/systems/strategic-warning-system';
import { applySupplyWarningTransitions } from '@/systems/supply-warning-system';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import { emitMinorCivLeagueNotices } from '@/systems/minor-civ-league-presentation';
import { runCampaignRound } from '@/app/controllers/turn-round-replay';
import { assertSimulationEquivalent } from '../../helpers/deterministic-state';
import { simTimeout } from '../../helpers/sim-timeout';
import { isWholeState } from '../../helpers/whole-state';

/** The campaign round built from its steps by hand, one after the other, with no round runner around them. */
function runPhasesRound(state: ReturnType<typeof createNewGame>, bus: EventBus) {
  return runCompletedRound(state, bus, {
    improvements: (current, eventBus) => processImprovementTurns(current, eventBus),
    majors: (current, eventBus) => processNonHumanMajorRound(current, eventBus).state,
    world: (current, eventBus) => processTurn(current, eventBus),
    postprocess: (beforeRound, current, eventBus) => {
      const afterStrategic = applyStrategicWarningTransitions(beforeRound, current, eventBus);
      const afterCompacts = reconcileMinorCivLeagues(afterStrategic);
      applySupplyWarningTransitions(beforeRound, afterCompacts, eventBus);
      emitMinorCivLeagueNotices(beforeRound, afterCompacts, eventBus);
      return afterCompacts;
    },
  });
}

/** Records every event a round's buffer delivers, in order. */
class RecordingBus extends EventBus {
  readonly seen: Array<[string, unknown]> = [];
  override emit(event: string, data: unknown): void {
    this.seen.push([event, data]);
  }
}

function deliveredEvents(result: Extract<ReturnType<typeof runCompletedRound>, { ok: true }>) {
  const recorder = new RecordingBus();
  result.events.commitTo(recorder);
  return recorder.seen;
}

describe('campaign round (#1934)', () => {
  it('leaves the caller\'s state alone and plays the same round as its phases called one by one', () => {
    let state = createNewGame({
      civType: 'egypt', mapSize: 'small', opponentCount: 3, gameTitle: 'Owned round', seed: 'owned-campaign-round',
    });
    for (let round = 0; round < 8; round += 1) {
      const expected = runPhasesRound(structuredClone(state), new EventBus());
      const before = structuredClone(state);
      const clone = vi.spyOn(globalThis, 'structuredClone');
      const result = runCampaignRound(state, new EventBus());
      const wholeStateCopies = clone.mock.calls.filter(([value]) => isWholeState(value)).length;
      clone.mockRestore();
      expect(wholeStateCopies, `round ${round}: whole-state copies`).toBe(0);
      if (!expected.ok || !result.ok) throw new Error(`round ${round} failed`);
      assertSimulationEquivalent(state, before, `round ${round}: caller's state untouched`);
      assertSimulationEquivalent(result.state, expected.state, `round ${round}: same result`);
      expect(deliveredEvents(result)).toEqual(deliveredEvents(expected));
      state = workingStateOf(result.state);
    }
  }, simTimeout(2_300));
});
