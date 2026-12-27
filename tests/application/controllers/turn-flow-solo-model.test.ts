// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as saveManager from '@/adapters/storage/save-manager';
import * as aiRoundScheduler from '@/engine/ai/ai-round-scheduler';
import { createTurnFlowController } from '@/application/controllers/turn-flow-controller';
import { baseDeps, makeFixture } from '../../helpers/turn-flow-harness';
import { simTimeout } from '../../helpers/sim-timeout';
import {
  exploreScripts,
  firstMismatch,
  formatCounterexample,
  minimalCounterexample,
  replayDecide,
  scriptedDecider,
  type Decide,
} from '../../helpers/model-check';

vi.mock('@/adapters/storage/save-manager', async () => {
  const actual = await vi.importActual<typeof saveManager>('@/adapters/storage/save-manager');
  return { ...actual, autoSave: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('@/engine/ai/ai-round-scheduler', async () => {
  const actual = await vi.importActual<typeof aiRoundScheduler>('@/engine/ai/ai-round-scheduler');
  return { ...actual, processNonHumanMajorRound: vi.fn(actual.processNonHumanMajorRound) };
});

/**
 * A model of solo End Turn, explored over every sequence of failures, and replayed against the real controller.
 *
 * The solo flow is a small state machine with three fallible steps: simulate the round, (present it), persist it.
 * `ceb998bcd` fixed it three times over: a failed save left an advanced round with nothing durable and the next End
 * Turn ran another round on top of it, a victory returned before its save, and a throwing presentation skipped the
 * publication and the save. Each was found by hand. This test enumerates instead: for every ordering of
 * simulation and save outcomes over several End Turn presses it asks the model what must happen, runs the real
 * controller through the same outcomes, and requires the two to agree, plus the guarantee itself:
 *
 *   a round is never run while the previous one is not durable.
 */

type Outcome = 'ok' | 'fail';
type Decision = 'save' | 'sim';

interface Model {
  turn: number;
  /** The last round's save failed and has not been retried successfully. */
  unsaved: boolean;
  simAttempts: number;
  /** The turn of each save attempt, in order. */
  saves: number[];
  /** Highest turn whose save succeeded. */
  durable: number;
}

/** One End Turn press, reading each outcome from the oracle in the order the real flow asks for it. */
function press(model: Model, ask: (kind: Decision) => Outcome): void {
  if (model.unsaved) {
    model.saves.push(model.turn);
    if (ask('save') === 'fail') return; // the retry failed: no new round
    model.unsaved = false;
    model.durable = model.turn;
  }
  model.simAttempts++;
  if (ask('sim') === 'fail') return; // a failed simulation adopts nothing
  model.turn++;
  model.saves.push(model.turn);
  if (ask('save') === 'fail') {
    model.unsaved = true;
  } else {
    model.durable = model.turn;
  }
}

/** One fallible step's outcome, tagged with which step it was. */
interface Choice { k: Decision; v: Outcome }

const freshModel = (turn: number): Model => ({ turn, unsaved: false, simAttempts: 0, saves: [], durable: turn });

/** Drives a fresh model through `presses` End Turn presses, asking `decide` for every fallible step. */
function runModel(startTurn: number, presses: number, decide: Decide<Choice>): Model[] {
  const model = freshModel(startTurn);
  const snapshots: Model[] = [];
  for (let i = 0; i < presses; i++) {
    press(model, kind => decide([{ k: kind, v: 'ok' as const }, { k: kind, v: 'fail' as const }]).v);
    snapshots.push(structuredClone(model));
  }
  return snapshots;
}

const describeScript = (script: readonly Choice[]): string => `script [${script.map(c => `${c.k}:${c.v}`).join(',')}]`;

const PRESSES = 3;

describe('solo End Turn: model-checked against the real controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('the model alone never runs a round on top of a round that is not durable', () => {
    const scripts = exploreScripts<Choice, Model[]>(decide => runModel(1, 4, decide), { maxScripts: 1_000 });
    expect(scripts.length).toBeGreaterThan(50);
    for (const { script } of scripts) {
      const model = freshModel(1);
      const decide = replayDecide(script);
      const ask = (kind: Decision): Outcome => decide([{ k: kind, v: 'ok' as const }, { k: kind, v: 'fail' as const }]).v;
      for (let i = 0; i < 4; i++) {
        const before = { ...model };
        press(model, ask);
        const ranARound = model.simAttempts > before.simAttempts;
        // A round may start only when everything before it is durable.
        if (ranARound) expect(before.unsaved && model.durable < before.turn, describeScript(script)).toBe(false);
        expect(model.turn - model.durable, `${describeScript(script)} left two rounds undurable`).toBeLessThanOrEqual(1);
      }
    }
  });

  const startTurn = makeFixture().turn;
  // Bounded: every outcome sequence over PRESSES presses (34 today).
  const scripts = exploreScripts<Choice, Model[]>(decide => runModel(startTurn, PRESSES, decide), { maxScripts: 1_000 });

  it(`the real controller agrees with the model for all ${scripts.length} outcome sequences over ${PRESSES} presses`, async () => {
    const actual = await vi.importActual<typeof aiRoundScheduler>('@/engine/ai/ai-round-scheduler');
    const counterexample = await minimalCounterexample(scripts, async ({ script, result: snapshots }) => {
      // The real flow must ask for outcomes in exactly the order the model did: each answer names its step.
      const answers = scriptedDecider(script);
      const next = (kind: Decision): Outcome => answers.next(`a ${kind} outcome`, choice => choice.k === kind).v;
      vi.mocked(saveManager.autoSave).mockReset();
      vi.mocked(saveManager.autoSave).mockImplementation(async () => {
        if (next('save') === 'fail') throw new Error('QuotaExceededError');
      });
      vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mockReset();
      vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mockImplementation((current, bus) => {
        if (next('sim') === 'fail') throw new Error('simulation exploded');
        return actual.processNonHumanMajorRound(current, bus);
      });

      const deps = baseDeps(makeFixture());
      const turnFlow = createTurnFlowController(deps);
      for (let i = 0; i < PRESSES; i++) {
        await turnFlow.endTurn({ allowUnmovedUnits: true });
        const expected = snapshots[i]!;
        const mismatch = firstMismatch({
          turn: { actual: deps.session.getState().turn, expected: expected.turn },
          'rounds attempted': { actual: vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mock.calls.length, expected: expected.simAttempts },
          saves: { actual: vi.mocked(saveManager.autoSave).mock.calls.map(([saved]) => saved.turn), expected: expected.saves },
        });
        if (answers.problem) return { step: i + 1, consumed: answers.cursor, message: answers.problem };
        if (mismatch) return { step: i + 1, consumed: answers.cursor, message: `press ${i + 1}: ${mismatch}` };
      }
      answers.assertUsedAll();
      return null;
    });
    expect(counterexample && formatCounterexample(counterexample, choice => `${choice.k}:${choice.v}`)).toBeNull();
  }, simTimeout(20_000));
});
