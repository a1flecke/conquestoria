// @vitest-environment jsdom
import { owned, ownedAll } from '../../helpers/owned-state';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as saveManager from '@/adapters/storage/save-manager';
import * as aiRoundScheduler from '@/engine/ai/ai-round-scheduler';
import type { GameState } from '@/core/types';
import { workingStateOf } from '@/core/working-state';
import { createTurnFlowController } from '@/application/controllers/turn-flow-controller';
import { baseDeps, clearRequiredChoices, makeFixture } from '../../helpers/turn-flow-harness';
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
 * A model of the hot-seat handoff between two human seats, explored over every interleaving of the player's
 * actions and every simulation/save failure, and replayed against the real controller and its handoff overlay.
 *
 * The handoff is a veil: from the moment a seat ends its turn until the next seat is revealed, nobody is
 * playing. `76065e9e6` fixed the bug this exists for (a second End Turn under the veil ended the *next* seat's
 * turn, and ran its round, unseen); the veil itself, the retry path after a failed save and the rule that a failed
 * round is not re-run by a save retry were each found one at a time. Here they are checked together:
 *
 *   - End Turn does nothing at all while a handoff is unrevealed;
 *   - a seat is revealed only once its handoff is ready;
 *   - a retry after a failed save never runs a second round, and a retry after a failed round runs exactly one.
 */

type Seat = 'A' | 'B';
type Phase = 'playing' | 'preparing' | 'ready' | 'error';
type Action = 'endTurn' | 'retry' | 'reveal';
type ErrorKind = 'sim' | 'persist' | 'intermediate';
type Outcome = 'ok' | 'fail';
type Fallible = 'sim' | 'save';

interface Model {
  phase: Phase;
  current: Seat;
  turn: number;
  /** Simulations of a round attempted (a failed one counts). */
  sims: number;
  /** The turn of each save attempt, in order. */
  saves: number[];
  /** How many handoff screens have been shown. */
  handoffs: number;
  errorKind: ErrorKind | null;
}

interface Ask {
  action(options: Action[]): Action;
  outcome(kind: Fallible): Outcome;
}

function enabled(model: Model): Action[] {
  const actions: Action[] = ['endTurn'];
  if (model.phase === 'error') actions.push('retry');
  if (model.phase === 'ready') actions.push('reveal');
  return actions;
}

function persistCompleted(model: Model, ask: Ask): void {
  model.saves.push(model.turn);
  if (ask.outcome('save') === 'ok') {
    model.phase = 'ready';
    model.errorKind = null;
  } else {
    model.phase = 'error';
    model.errorKind = 'persist';
  }
}

function simulate(model: Model, ask: Ask): void {
  model.phase = 'preparing';
  model.sims++;
  if (ask.outcome('sim') === 'fail') {
    model.phase = 'error';
    model.errorKind = 'sim';
    return; // a failed round adopts nothing
  }
  model.turn++;
  model.current = 'A';
  persistCompleted(model, ask);
}

function persistIntermediate(model: Model, ask: Ask): void {
  model.saves.push(model.turn);
  if (ask.outcome('save') === 'ok') {
    model.phase = 'ready';
    model.errorKind = null;
  } else {
    model.phase = 'error';
    model.errorKind = 'intermediate';
  }
}

function step(model: Model, action: Action, ask: Ask): void {
  if (action === 'endTurn') {
    if (model.phase !== 'playing') return; // the veil: nothing happens
    model.handoffs++;
    if (model.current === 'A') {
      model.current = 'B';
      model.phase = 'preparing';
      persistIntermediate(model, ask);
    } else {
      simulate(model, ask);
    }
  } else if (action === 'retry') {
    if (model.errorKind === 'sim') simulate(model, ask);
    else if (model.errorKind === 'persist') persistCompleted(model, ask);
    else persistIntermediate(model, ask);
  } else {
    model.saves.push(model.turn); // opening the turn saves the acknowledgement; its failure never blocks
    model.phase = 'playing';
  }
}

const freshModel = (turn: number): Model => ({
  phase: 'playing', current: 'A', turn, sims: 0, saves: [], handoffs: 0, errorKind: null,
});

/** One decision in a script: which action the player took, or how a fallible step went. */
type Choice = { k: 'action'; v: Action } | { k: 'sim' | 'save'; v: Outcome };

/** Drives a fresh model through `steps` player actions, asking `decide` at every branch; returns each step's model. */
function runModel(startTurn: number, steps: number, decide: Decide<Choice>): Model[] {
  const model = freshModel(startTurn);
  const snapshots: Model[] = [];
  const ask: Ask = {
    action: options => (decide(options.map(v => ({ k: 'action' as const, v }))) as Extract<Choice, { k: 'action' }>).v,
    outcome: kind => decide([{ k: kind, v: 'ok' as const }, { k: kind, v: 'fail' as const }]).v as Outcome,
  };
  for (let i = 0; i < steps; i++) {
    step(model, ask.action(enabled(model)), ask);
    snapshots.push(structuredClone(model));
  }
  return snapshots;
}

const STEPS = 6;
const SEAT_ID: Record<Seat, string> = { A: 'player', B: '' };

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function makeHotSeat(): { state: GameState; seatB: string } {
  const state = makeFixture();
  const seatB = Object.keys(state.civilizations).find(id => id !== 'player')!;
  owned(state.civilizations, 'player').isHuman = true;
  owned(state.civilizations, seatB).isHuman = true;
  state.hotSeat = {
    playerCount: 2,
    mapSize: 'small',
    players: [
      { name: 'Alice', slotId: 'player', civType: state.civilizations['player']!.civType, isHuman: true },
      { name: 'Bob', slotId: seatB, civType: state.civilizations[seatB]!.civType, isHuman: true },
    ],
  };
  clearRequiredChoices(state, 'player');
  clearRequiredChoices(state, seatB);
  return { state, seatB };
}

// #2447: Build the canonical hot-seat starting world once, freeze it against accidental writes,
// and hand every script a fresh owned clone plus fresh DOM, session, controller, mocks and EventBus.
let canonicalHotSeat: { readonly state: GameState; readonly seatB: string } | undefined;
let canonicalHotSeatCreations = 0;

function getCanonicalHotSeat(): { readonly state: GameState; readonly seatB: string } {
  if (!canonicalHotSeat) {
    canonicalHotSeatCreations += 1;
    const created = makeHotSeat();
    canonicalHotSeat = Object.freeze({ state: deepFreeze(created.state), seatB: created.seatB });
  }
  return canonicalHotSeat;
}

function cloneHotSeatFixture(): { state: GameState; seatB: string } {
  const baseline = getCanonicalHotSeat();
  return { state: structuredClone(baseline.state), seatB: baseline.seatB };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

describe('hot-seat handoff: model-checked against the real controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.replaceChildren();
  });

  const startTurn = getCanonicalHotSeat().state.turn;
  // Bounded: every action and failure sequence over STEPS steps (257 today).
  const scripts = exploreScripts<Choice, Model[]>(decide => runModel(startTurn, STEPS, decide), { maxScripts: 1_000 });
  const describeScript = (script: readonly Choice[]): string => `script [${script.map(c => c.v).join(',')}]`;

  it('clones the frozen canonical fixture once without leaking mutations across scripts (#2447)', () => {
    const baseline = getCanonicalHotSeat();
    const baselineSnapshot = JSON.stringify(baseline.state);
    expect(canonicalHotSeatCreations).toBe(1);
    expect(Object.isFrozen(baseline.state)).toBe(true);
    expect(Object.isFrozen(baseline.state.civilizations)).toBe(true);

    const first = cloneHotSeatFixture();
    const second = cloneHotSeatFixture();
    expect(first.state).not.toBe(baseline.state);
    expect(first.state).not.toBe(second.state);

    // Mutate nested containers on copy #1; neither the baseline nor copy #2 may change.
    const mutableFirst = workingStateOf(first.state);
    mutableFirst.turn += 99;
    mutableFirst.currentPlayer = first.seatB;
    const playerCiv = owned(mutableFirst.civilizations, 'player');
    playerCiv.gold += 5_000;
    owned(playerCiv, 'techState').currentResearch = null;
    for (const city of ownedAll(mutableFirst.cities)) {
      city.productionQueue = [...city.productionQueue, 'settler'];
    }

    expect(JSON.stringify(baseline.state)).toBe(baselineSnapshot);
    expect(JSON.stringify(second.state)).toBe(baselineSnapshot);
    expect(canonicalHotSeatCreations).toBe(1);
  });

  it('the model alone: End Turn under the veil is a no-op, and a retry after a failed save never runs a round', () => {
    expect(scripts.length).toBeGreaterThan(200);
    for (const { script } of scripts) {
      const model = freshModel(startTurn);
      const decide = replayDecide(script);
      const ask: Ask = {
        action: options => (decide(options.map(v => ({ k: 'action' as const, v }))) as Extract<Choice, { k: 'action' }>).v,
        outcome: kind => decide([{ k: kind, v: 'ok' as const }, { k: kind, v: 'fail' as const }]).v as Outcome,
      };
      for (let i = 0; i < STEPS; i++) {
        const action = ask.action(enabled(model));
        const before = structuredClone(model);
        step(model, action, ask);
        if (action === 'endTurn' && before.phase !== 'playing') {
          expect(model, `${describeScript(script)}: End Turn under the veil changed something`).toEqual(before);
        }
        if (action === 'retry' && before.errorKind !== 'sim') {
          expect(model.sims, 'a save retry ran a round').toBe(before.sims);
        }
        if (action === 'reveal') expect(before.phase).toBe('ready');
      }
    }
  });

  it(`the real controller agrees with the model for all ${scripts.length} action/failure sequences over ${STEPS} steps`, async () => {
    const actual = await vi.importActual<typeof aiRoundScheduler>('@/engine/ai/ai-round-scheduler');
    const baselineSnapshot = JSON.stringify(getCanonicalHotSeat().state);
    const counterexample = await minimalCounterexample(scripts, async ({ script, result: snapshots }) => {
      const answers = scriptedDecider(script);
      let revealing = false;
      const nextOutcome = (kind: Fallible): Outcome =>
        answers.next(`a ${kind} outcome`, choice => choice.k === kind).v as Outcome;

      vi.mocked(saveManager.autoSave).mockReset();
      vi.mocked(saveManager.autoSave).mockImplementation(async () => {
        if (revealing) return; // the acknowledgement save: a failure never blocks, so it is not a decision
        if (nextOutcome('save') === 'fail') throw new Error('QuotaExceededError');
      });
      vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mockReset();
      vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mockImplementation((current, bus) => {
        if (nextOutcome('sim') === 'fail') throw new Error('simulation exploded');
        return actual.processNonHumanMajorRound(current, bus);
      });

      document.body.replaceChildren();
      const { state, seatB } = cloneHotSeatFixture();
      SEAT_ID.B = seatB;
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);
      const handoffsShown = (): number => vi.mocked(deps.setBlockingOverlay).mock.calls.filter(call => call[0] === 'turn-handoff').length;

      try {
        for (let i = 0; i < STEPS; i++) {
          const action = answers.next('an action', choice => choice.k === 'action').v as Action;
          if (action === 'endTurn') {
            await turnFlow.endTurn({ allowUnmovedUnits: true });
          } else if (action === 'retry') {
            document.querySelector<HTMLButtonElement>('[data-action="retry-handoff"]')!.click();
          } else {
            revealing = true;
            document.querySelector<HTMLButtonElement>('#handoff-confirm')!.click();
            await settle();
            document.querySelector<HTMLButtonElement>('#handoff-start')!.click();
          }
          await settle();
          revealing = false;

          const expected = snapshots[i]!;
          const mismatch = firstMismatch({
            turn: { actual: deps.session.getState().turn, expected: expected.turn },
            'current seat': { actual: deps.session.getState().currentPlayer, expected: SEAT_ID[expected.current] },
            'rounds attempted': { actual: vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mock.calls.length, expected: expected.sims },
            saves: { actual: vi.mocked(saveManager.autoSave).mock.calls.map(([saved]) => saved.turn), expected: expected.saves },
            'handoff screens shown': { actual: handoffsShown(), expected: expected.handoffs },
            'veil present': { actual: document.querySelectorAll('#turn-handoff').length, expected: expected.phase === 'playing' ? 0 : 1 },
          });
          if (answers.problem) return { step: i + 1, consumed: answers.cursor, message: answers.problem };
          if (mismatch) return { step: i + 1, consumed: answers.cursor, message: `after ${action}: ${mismatch}` };
        }
        answers.assertUsedAll();
        return null;
      } finally {
        document.querySelector('#turn-handoff')?.remove();
      }
    });
    expect(counterexample && formatCounterexample(counterexample, choice => `${choice.k}:${choice.v}`)).toBeNull();
    expect(JSON.stringify(getCanonicalHotSeat().state)).toBe(baselineSnapshot);
    expect(canonicalHotSeatCreations).toBe(1);
  }, simTimeout(60_000));
});
