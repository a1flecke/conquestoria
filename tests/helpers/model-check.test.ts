import { describe, expect, it } from 'vitest';
import {
  exploreScripts,
  firstMismatch,
  formatCounterexample,
  minimalCounterexample,
  replayDecide,
  scriptedDecider,
  type Decide,
} from './model-check';

/** A counter driven by up to `steps` presses of +1 or ×2, stopping early once it reaches `stopAt`. */
function counter(steps: number, stopAt = Number.POSITIVE_INFINITY) {
  return (decide: Decide<'inc' | 'dbl'>): number[] => {
    let value = 1;
    const values: number[] = [];
    for (let i = 0; i < steps && value < stopAt; i++) {
      value = decide(['inc', 'dbl'] as const) === 'inc' ? value + 1 : value * 2;
      values.push(value);
    }
    return values;
  };
}

describe('model-check (#1992)', () => {
  it('explores every script exactly once, first option first', () => {
    const explored = exploreScripts(counter(3), { maxScripts: 100 });
    expect(explored).toHaveLength(8);
    expect(explored[0]!.script).toEqual(['inc', 'inc', 'inc']);
    expect(explored[7]!.script).toEqual(['dbl', 'dbl', 'dbl']);
    expect(new Set(explored.map(leaf => leaf.script.join())).size).toBe(8);
    expect(explored.find(leaf => leaf.script.join() === 'dbl,inc,dbl')!.result).toEqual([2, 3, 6]);
  });

  it('allows runs of different lengths', () => {
    const explored = exploreScripts(counter(3, 3), { maxScripts: 100 });
    expect(explored.map(leaf => leaf.script.join()).sort()).toEqual(
      ['dbl,inc', 'dbl,dbl', 'inc,inc', 'inc,dbl'].sort(),
    );
  });

  it('refuses to grow past its bound', () => {
    expect(() => exploreScripts(counter(4), { maxScripts: 15 })).toThrow('more than 15 scripts');
    expect(exploreScripts(counter(4), { maxScripts: 16 })).toHaveLength(16);
  });

  it('fails a run that does not use every answer it was given', () => {
    let calls = 0;
    expect(() => exploreScripts(decide => (calls++ === 0 ? decide(['a', 'b']) : 'skipped'), { maxScripts: 10 }))
      .toThrow('is it deterministic?');
  });

  it('reports the earliest failing step, cut where it failed, and never loses a throwing check', async () => {
    const explored = exploreScripts(counter(3), { maxScripts: 100 });
    // "The value never reaches 4": [inc, dbl] and [dbl, dbl] both break it at step 2, and the first explored wins.
    const counterexample = await minimalCounterexample(explored, ({ result }) => {
      const index = result.findIndex(value => value >= 4);
      return index < 0 ? null : { step: index + 1, consumed: index + 1, message: `reached ${result[index]}` };
    });
    expect(counterexample).toEqual({ script: ['inc', 'dbl'], step: 2, message: 'reached 4' });
    expect(formatCounterexample(counterexample!, choice => choice)).toBe(
      'minimal counterexample (step 2): [inc, dbl]: reached 4',
    );

    const thrown = await minimalCounterexample(explored.slice(0, 1), () => { throw new Error('boom'); });
    expect(thrown?.message).toBe('boom');
    expect(await minimalCounterexample(explored, () => null)).toBeNull();
  });

  it('replays a script into the model and rejects an answer the model does not offer', () => {
    expect(counter(2)(replayDecide(['dbl', 'inc']))).toEqual([2, 3]);
    expect(() => counter(1)(replayDecide(['halve' as 'inc']))).toThrow('is not among the offered');
  });

  it('hands answers to the real code and keeps a refusal the real code swallows', () => {
    const answers = scriptedDecider<{ k: 'save' | 'sim'; v: 'ok' | 'fail' }>([{ k: 'save', v: 'ok' }, { k: 'sim', v: 'fail' }]);
    expect(answers.next('a save outcome', choice => choice.k === 'save').v).toBe('ok');
    try {
      answers.next('a save outcome', choice => choice.k === 'save');
    } catch {
      // the code under test caught it, as a failed save
    }
    expect(answers.problem).toContain('at answer 1 the real code asked for a save outcome');
    expect(() => answers.assertUsedAll()).toThrow('asked for a save outcome');

    const short = scriptedDecider(['a', 'b']);
    short.next('a letter', () => true);
    expect(() => short.assertUsedAll()).toThrow('used 1 of 2 answers');
  });

  it('names the first mismatching field', () => {
    expect(firstMismatch({ turn: { actual: 2, expected: 2 }, saves: { actual: [1], expected: [1, 2] } }))
      .toBe('saves: expected [1,2], got [1]');
    expect(firstMismatch({ turn: { actual: 2, expected: 2 } })).toBeNull();
  });
});
