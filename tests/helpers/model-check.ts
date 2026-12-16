/**
 * #1992 — bounded exhaustive model checking for small state machines, extracted from the hot-seat handoff test
 * (`fa01f044f`).
 *
 * A model is a plain function that drives itself through `decide(options)`: every point where the world could go
 * more than one way (which button the player presses, whether a save fails, which write comes next) is one call.
 * `exploreScripts` runs that function again and again, depth first, until every combination of answers has been
 * taken once: each run returns one *script* (the answers, in order) and whatever the model recorded on the way.
 *
 * A test then replays every script against the real code (`scriptedDecider` hands the real code's fault injectors
 * the same answers, in the same order, and fails if the real code asks for something the model did not), compares
 * each step with the model, and reports the shortest failing script (`minimalCounterexample`). The bound is
 * explicit: exploration throws past `maxScripts`, so a model that grows does not silently become a slow test.
 */

/** Thrown inside a run when it asks for an answer the current prefix does not hold yet. */
class NeedChoice<C> extends Error {
  constructor(readonly options: readonly C[]) {
    super('model-check: need a choice');
  }
}

export type Decide<C> = <T extends C>(options: readonly T[]) => T;

export interface ExploredScript<C, R> {
  /** Every answer the run took, in order. */
  script: C[];
  /** What the run returned (snapshots, the decisions' kinds, …). */
  result: R;
}

export interface ExploreOptions {
  /** Exploration fails instead of growing past this many complete scripts. */
  maxScripts: number;
}

/**
 * Every script `run` can be driven through: depth first, each answer offered in the order `decide` lists it.
 * `run` must be deterministic given its answers and must start from scratch each time it is called.
 */
export function exploreScripts<C, R>(run: (decide: Decide<C>) => R, options: ExploreOptions): ExploredScript<C, R>[] {
  const leaves: ExploredScript<C, R>[] = [];
  const pending: C[][] = [[]];
  while (pending.length > 0) {
    const prefix = pending.pop() as C[];
    let cursor = 0;
    const decide = <T extends C>(choices: readonly T[]): T => {
      if (choices.length === 0) throw new Error('model-check: decide() needs at least one option');
      if (cursor >= prefix.length) throw new NeedChoice<C>(choices);
      return prefix[cursor++] as T;
    };
    let result: R;
    try {
      result = run(decide);
    } catch (error) {
      if (!(error instanceof NeedChoice)) throw error;
      // Reversed, so the first option is explored first.
      for (const option of [...(error.options as C[])].reverse()) pending.push([...prefix, option]);
      continue;
    }
    if (cursor !== prefix.length) throw new Error(`model-check: the run used ${cursor} of ${prefix.length} answers; is it deterministic?`);
    leaves.push({ script: prefix, result });
    if (leaves.length > options.maxScripts) {
      throw new Error(`model-check: more than ${options.maxScripts} scripts; lower the bound or raise maxScripts deliberately`);
    }
  }
  return leaves;
}

/**
 * Hands out a script's answers to the real code, in order. `next(asked, isExpected)` returns the next answer after
 * checking it with `isExpected` (for example, that the real flow asked for a save outcome where the script holds
 * one). A refusal is recorded as well as thrown, because the real code may catch it (a mocked save that throws is
 * just a failed save to the code under test): `problem` keeps the first one, and `assertUsedAll()` rethrows it,
 * then fails if the real code took fewer answers than the model.
 */
export function scriptedDecider<C>(script: readonly C[]) {
  let cursor = 0;
  let problem: string | null = null;
  return {
    get cursor(): number { return cursor; },
    get problem(): string | null { return problem; },
    next(asked: string, isExpected: (choice: C) => boolean): C {
      const choice = script[cursor];
      if (choice === undefined || !isExpected(choice)) {
        const message = `at answer ${cursor} the real code asked for ${asked}, but the script holds ${JSON.stringify(choice) ?? 'nothing'}`;
        problem ??= message;
        throw new Error(message);
      }
      cursor += 1;
      return choice;
    },
    assertUsedAll(): void {
      if (problem !== null) throw new Error(problem);
      if (cursor !== script.length) {
        throw new Error(`the real code used ${cursor} of ${script.length} answers`);
      }
    },
  };
}

export interface Counterexample<C> {
  script: readonly C[];
  /** The step (1-based) at which the real code first disagreed with the model. */
  step: number;
  message: string;
}

/** What `check` reports for a script that disagrees with its model. */
export interface Disagreement {
  /** The step (1-based) at which the real code first disagreed. */
  step: number;
  /** How many answers the run had taken by then; the reported script is cut there. Defaults to all of them. */
  consumed?: number;
  message: string;
}

/**
 * Runs `check` on every script and returns the shortest disagreement: the earliest failing step, then the fewest
 * answers taken, then the first script explored. The script is cut after the answers the failing step used, so
 * the trace ends where it went wrong. A `check` that throws disagrees after its last step, so it is never lost.
 */
export async function minimalCounterexample<C, R>(
  explored: readonly ExploredScript<C, R>[],
  check: (explored: ExploredScript<C, R>) => Promise<Disagreement | null> | Disagreement | null,
): Promise<Counterexample<C> | null> {
  let best: Counterexample<C> | null = null;
  for (const leaf of explored) {
    const { script } = leaf;
    let failure: Disagreement | null;
    try {
      failure = await check(leaf);
    } catch (error) {
      failure = { step: Number.MAX_SAFE_INTEGER, message: error instanceof Error ? error.message : String(error) };
    }
    if (!failure) continue;
    const trace = script.slice(0, failure.consumed ?? script.length);
    const better = best === null
      || failure.step < best.step
      || (failure.step === best.step && trace.length < best.script.length);
    if (better) best = { script: trace, step: failure.step, message: failure.message };
  }
  return best;
}

/** One line for a counterexample: the step, the answers taken, and what went wrong. */
export function formatCounterexample<C>(counterexample: Counterexample<C>, label: (choice: C) => string): string {
  return `minimal counterexample (step ${counterexample.step}): [${counterexample.script.map(label).join(', ')}]: ${counterexample.message}`;
}

/**
 * A `Decide` that answers from `script`, for re-driving the model itself (to check a property between steps).
 * It fails if an answer is not among the options the model offers at that point.
 */
export function replayDecide<C>(script: readonly C[]): Decide<C> {
  let cursor = 0;
  return <T extends C>(options: readonly T[]): T => {
    const choice = script[cursor];
    const key = JSON.stringify(choice);
    if (choice === undefined || !options.some(option => JSON.stringify(option) === key)) {
      throw new Error(`model-check: answer ${cursor} (${key}) is not among the offered ${JSON.stringify(options)}`);
    }
    cursor += 1;
    return choice as T;
  };
}

/** The first field where `actual` and `expected` differ, as "name: expected X, got Y", or null. */
export function firstMismatch(fields: Record<string, { actual: unknown; expected: unknown }>): string | null {
  for (const [name, { actual, expected }] of Object.entries(fields)) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      return `${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
    }
  }
  return null;
}
