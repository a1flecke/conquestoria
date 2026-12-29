// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createGuardedAsyncAction } from '@/adapters/ui/guarded-async-action';
import {
  exploreScripts,
  firstMismatch,
  formatCounterexample,
  minimalCounterexample,
  type Decide,
} from '../../helpers/model-check';

/**
 * #1992 — the single-flight guarded action, model-checked over every interleaving of starts and settlements.
 *
 * The contract (#1451, `.claude/rules/input-reliability.md`): one task at a time, a start while one is pending is
 * refused with `false` and never runs its task; while pending every control is disabled, the region is aria-busy
 * and the pending message shows; a success resolves `true` and leaves the controls locked for the owner; a failure
 * resolves `false`, restores each control to what it was when that run started, shows the failure copy and focuses
 * the retry target. Tasks here are promises the script settles, so a start can land while another is in flight.
 *
 * A success ends the exploration: the contract leaves the controls locked for the owner, and every owner closes its
 * view then (the save panel, the pause menu's Save & Start, the setup flight). A start after a success is outside
 * the contract: it would record the locked controls as the state a later failure restores, so that failure would
 * leave every control disabled and its retry focus on a disabled button (found by this model, #1992).
 */

type Op = 'start' | 'succeed' | 'fail';
const STEPS = 9;
const PENDING = 'Saving…';
const FAILURE = 'Could not save.';

interface Observation {
  tasksStarted: number;
  /** What each `run` call has resolved to so far, in call order (`null` while it is still pending). */
  results: Array<boolean | null>;
  pending: boolean;
  disabled: boolean[];
  busy: string | null;
  status: string;
  errorShown: boolean;
  errorText: string;
  focusedRetry: boolean;
}

interface ActionModel extends Observation {
  /** The controls' state when the pending run started. */
  priorDisabled: boolean[] | null;
  pendingCall: number | null;
}

const INITIAL_DISABLED = [false, true];

function enabledOps(model: ActionModel): Op[] {
  return model.pending ? ['start', 'succeed', 'fail'] : ['start'];
}

function apply(model: ActionModel, op: Op): void {
  if (op === 'start') {
    if (model.pending) {
      model.results.push(false); // refused: the task never runs
      return;
    }
    model.results.push(null);
    model.pendingCall = model.results.length - 1;
    model.tasksStarted += 1;
    model.pending = true;
    model.priorDisabled = [...model.disabled];
    model.disabled = model.disabled.map(() => true);
    model.busy = 'true';
    model.status = PENDING;
    model.errorShown = false;
    model.errorText = '';
    model.focusedRetry = false;
    return;
  }
  model.results[model.pendingCall!] = op === 'succeed';
  model.pending = false;
  model.pendingCall = null;
  model.busy = 'false';
  model.status = '';
  if (op === 'fail') {
    model.disabled = [...model.priorDisabled!];
    model.errorShown = true;
    model.errorText = FAILURE;
    model.focusedRetry = true;
  }
  model.priorDisabled = null;
}

function observe(model: ActionModel): Observation {
  const { priorDisabled: _prior, pendingCall: _call, ...observation } = structuredClone(model);
  return observation;
}

function runModel(decide: Decide<Op>): { ops: Op[]; expected: Observation[] } {
  const model: ActionModel = {
    tasksStarted: 0, results: [], pending: false, disabled: [...INITIAL_DISABLED], busy: null, status: '',
    errorShown: false, errorText: '', focusedRetry: false, priorDisabled: null, pendingCall: null,
  };
  const ops: Op[] = [];
  const expected: Observation[] = [];
  for (let i = 0; i < STEPS; i++) {
    const op = decide(enabledOps(model));
    ops.push(op);
    apply(model, op);
    expected.push(observe(model));
    if (op === 'succeed') break; // the owner closes its view on success
  }
  return { ops, expected };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function runReal(ops: readonly Op[]): Promise<Observation[]> {
  document.body.replaceChildren();
  const controls = INITIAL_DISABLED.map(disabled => {
    const button = document.createElement('button');
    button.disabled = disabled;
    document.body.appendChild(button);
    return button;
  });
  const region = document.createElement('div');
  const status = document.createElement('div');
  const error = document.createElement('div');
  error.hidden = true;
  const retry = controls[0]!;
  document.body.append(region, status, error);
  const action = createGuardedAsyncAction({
    controls: () => controls,
    busyTarget: region,
    status,
    error,
    pendingMessage: PENDING,
    failureMessage: FAILURE,
    focusOnError: () => retry,
  });

  let tasksStarted = 0;
  const settlers: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const results: Array<boolean | null> = [];
  const observations: Observation[] = [];
  for (const op of ops) {
    if (op === 'start') {
      const index = results.push(null) - 1;
      void action.run(() => new Promise<void>((resolve, reject) => {
        tasksStarted += 1;
        settlers.push({ resolve, reject });
      })).then(result => { results[index] = result; });
    } else {
      // Settle the oldest unsettled task.
      const settler = settlers.shift();
      if (op === 'succeed') settler?.resolve();
      else settler?.reject(new Error('QuotaExceededError: storage internals'));
    }
    await settle();
    // Read the focus, then blur below, so each step reports only a focus its own failure caused.
    const focusedRetry = document.activeElement === retry;
    observations.push({
      tasksStarted,
      results: [...results],
      pending: action.isPending(),
      disabled: controls.map(control => control.disabled),
      busy: region.getAttribute('aria-busy'),
      status: status.textContent ?? '',
      errorShown: !error.hidden,
      errorText: error.textContent ?? '',
      focusedRetry,
    });
    retry.blur();
  }
  return observations;
}

describe('#1992 — guarded async action, model-checked', () => {
  // Bounded: every start/settle interleaving over STEPS operations.
  const scripts = exploreScripts<Op, ReturnType<typeof runModel>>(runModel, { maxScripts: 2_000 });

  it(`the real action agrees with the model for all ${scripts.length} start/settle sequences of up to ${STEPS} operations`, async () => {
    expect(scripts.length).toBeGreaterThan(100);
    const counterexample = await minimalCounterexample(scripts, async ({ result: { ops, expected } }) => {
      const actual = await runReal(ops);
      for (const [index, want] of expected.entries()) {
        const got = actual[index]!;
        const mismatch = firstMismatch(Object.fromEntries(
          (Object.keys(want) as Array<keyof Observation>).map(key => [key, { actual: got[key], expected: want[key] }]),
        ));
        if (mismatch) return { step: index + 1, consumed: index + 1, message: `after ${ops[index]}: ${mismatch}` };
      }
      return null;
    });
    expect(counterexample && formatCounterexample(counterexample, op => op)).toBeNull();
  });

  it('does not move focus when busyTarget is detached before the task rejects', async () => {
    document.body.replaceChildren();
    const region = document.createElement('div');
    const button = document.createElement('button');
    const status = document.createElement('div');
    const error = document.createElement('div');
    error.hidden = true;
    region.append(button, status, error);
    document.body.appendChild(region);

    let focusCalls = 0;
    const action = createGuardedAsyncAction({
      controls: () => [button],
      busyTarget: region,
      status,
      error,
      pendingMessage: PENDING,
      failureMessage: FAILURE,
      focusOnError: () => {
        focusCalls += 1;
        return button;
      },
    });

    let rejectTask!: (err: Error) => void;
    const resultPromise = action.run(() => new Promise<void>((_res, rej) => { rejectTask = rej; }));
    region.remove();
    rejectTask(new Error('detached fail'));

    expect(await resultPromise).toBe(false);
    expect(focusCalls).toBe(0);
    expect(action.isPending()).toBe(false);
  });

  it('resets pending state and reports failure if options.controls() throws synchronously', async () => {
    document.body.replaceChildren();
    const region = document.createElement('div');
    const button = document.createElement('button');
    const status = document.createElement('div');
    const error = document.createElement('div');
    error.hidden = true;
    region.append(button, status, error);
    document.body.appendChild(region);

    let shouldThrow = true;
    const action = createGuardedAsyncAction({
      controls: () => {
        if (shouldThrow) throw new Error('DOM query failed');
        return [button];
      },
      busyTarget: region,
      status,
      error,
      pendingMessage: PENDING,
      failureMessage: FAILURE,
      focusOnError: () => button,
    });

    expect(await action.run(() => Promise.resolve())).toBe(false);
    expect(action.isPending()).toBe(false);
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe(FAILURE);

    // Subsequent run must succeed rather than being wedged in pending state.
    shouldThrow = false;
    expect(await action.run(() => Promise.resolve())).toBe(true);
    expect(action.isPending()).toBe(false);
  });

  it('skips status, error, and control writes when busyTarget detaches before resolution or rejection', async () => {
    document.body.replaceChildren();
    const region = document.createElement('div');
    const button = document.createElement('button');
    const status = document.createElement('div');
    const error = document.createElement('div');
    error.hidden = true;
    region.append(button, status, error);
    document.body.appendChild(region);

    const action = createGuardedAsyncAction({
      controls: () => [button],
      busyTarget: region,
      status,
      error,
      pendingMessage: PENDING,
      failureMessage: FAILURE,
      focusOnError: () => button,
    });

    let resolveTask!: () => void;
    const okPromise = action.run(() => new Promise<void>(res => { resolveTask = res; }));
    expect(region.getAttribute('aria-busy')).toBe('true');
    expect(status.textContent).toBe(PENDING);
    region.remove();
    resolveTask();

    expect(await okPromise).toBe(true);
    expect(action.isPending()).toBe(false);
    // Detached DOM nodes must not be mutated after unmount.
    expect(status.textContent).toBe(PENDING);
    expect(region.getAttribute('aria-busy')).toBe('true');

    // Re-mount and test detached rejection skips error and control restoration writes.
    document.body.appendChild(region);
    button.disabled = false;
    let rejectTask!: (err: Error) => void;
    const failPromise = action.run(() => new Promise<void>((_res, rej) => { rejectTask = rej; }));
    region.remove();
    rejectTask(new Error('unmounted failure'));

    expect(await failPromise).toBe(false);
    expect(action.isPending()).toBe(false);
    expect(error.hidden).toBe(true);
    expect(error.textContent).toBe('');
    expect(button.disabled).toBe(true);
  });
});
