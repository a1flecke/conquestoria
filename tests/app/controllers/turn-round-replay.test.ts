import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/core/event-bus';
import { createNewGame } from '@/core/game-state';
import { runCompletedRound } from '@/core/completed-round-orchestrator';
import { processImprovementTurns } from '@/systems/improvement-turn-system';
import { processNonHumanMajorRound } from '@/ai/ai-round-scheduler';
import { processTurn } from '@/core/turn-manager';
import { applyStrategicWarningTransitions } from '@/systems/strategic-warning-system';
import { applySupplyWarningTransitions } from '@/systems/supply-warning-system';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import { emitMinorCivLeagueNotices } from '@/systems/minor-civ-league-presentation';
import { runCampaignRound } from '@/app/controllers/turn-round-replay';
import { assertSimulationEquivalent } from '../../helpers/deterministic-state';
import { simTimeout } from '../../helpers/sim-timeout';

/** The campaign round with every step copying its input, as each step does when called on its own. */
function runCopyingRound(state: ReturnType<typeof createNewGame>, bus: EventBus) {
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

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('campaign round (#1934)', () => {
  it('works on the round\'s own copy in place, leaves the caller\'s state alone and plays the copying round', () => {
    let state = createNewGame({
      civType: 'egypt', mapSize: 'small', opponentCount: 3, gameTitle: 'Owned round', seed: 'owned-campaign-round',
    });
    for (let round = 0; round < 8; round += 1) {
      const expected = runCopyingRound(structuredClone(state), new EventBus());
      const before = structuredClone(state);
      const result = runCampaignRound(state, new EventBus());
      if (!expected.ok || !result.ok) throw new Error(`round ${round} failed`);
      assertSimulationEquivalent(state, before, `round ${round}: caller's state untouched`);
      assertSimulationEquivalent(result.state, expected.state, `round ${round}: same result`);
      expect(deliveredEvents(result)).toEqual(deliveredEvents(expected));
      state = result.state;
    }
  }, simTimeout(2_300));

  it('is the only production code that tells a step it owns its input', () => {
    // `runCompletedRound` hands its phases a state it copied itself, so only its phases may skip their own copy. Inside
    // the world turn, the city-states' turn works on the round's working state (the prelude's copy, or the owned input).
    const root = join(process.cwd(), 'src');
    const owners = sourceFiles(root)
      .filter(path => /ownsInput:\s*true/.test(readFileSync(path, 'utf8')))
      .map(path => relative(process.cwd(), path));
    expect(owners.sort()).toEqual(['src/app/controllers/turn-round-replay.ts', 'src/core/round-phases/minor-civs.ts']);
  });
});
