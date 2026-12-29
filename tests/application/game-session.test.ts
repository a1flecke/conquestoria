import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect, vi } from 'vitest';
import {
  afterWrite,
  createGameSession,
  enterBatch,
  exitBatch,
  IMMEDIATE_PUBLICATION,
  type SessionPublication,
} from '@/application/game-session';
import type { GameState } from '@/core/types';
import { deepFreeze, freezePublishedState } from '@/kernel/published-state-freeze';
import {
  exploreScripts,
  firstMismatch,
  formatCounterexample,
  minimalCounterexample,
  type Decide,
} from '../helpers/model-check';

const stub = (turn: number): GameState => ({ turn } as unknown as GameState);

describe('createGameSession', () => {
  it('exposes an empty startup session until campaign state is adopted', () => {
    const session = createGameSession();
    const listener = vi.fn();
    const transform = vi.fn();
    session.subscribe(listener);

    expect(session.getState).toThrow('No campaign is active');
    expect(session.getStateIfPresent()).toBeUndefined();
    expect(() => session.update(transform)).toThrow('No campaign is active');
    expect(transform).not.toHaveBeenCalled();

    const first = stub(1);
    session.unpublished.adopt(first, 'pre-world-entry');
    expect(session.getStateIfPresent()).toBe(first);
    expect(session.getState()).toBe(first);
    expect(listener).not.toHaveBeenCalled();

    session.commit(first);
    expect(listener).toHaveBeenCalledExactlyOnceWith(first);
  });

  it('commit publishes the new state to every subscriber exactly once', () => {
    const session = createGameSession(stub(1));
    const a = vi.fn();
    const b = vi.fn();
    session.subscribe(a);
    session.subscribe(b);

    session.commit(stub(2));

    expect(session.getState().turn).toBe(2);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(a).toHaveBeenCalledWith(session.getState());
  });

  it('unpublished.adopt changes state and notifies nobody', () => {
    const session = createGameSession(stub(1));
    const listener = vi.fn();
    session.subscribe(listener);

    session.unpublished.adopt(stub(2), 'pre-world-entry');

    expect(session.getState().turn).toBe(2);
    expect(listener).not.toHaveBeenCalled();
  });

  it('exposes no silent write on the controller-facing GameSession surface (#1015)', () => {
    const session = createGameSession(stub(1));
    // The silent writer is reachable only through the separate `unpublished` handle,
    // which bootstrap hands to named owners; a controller typed as GameSession has
    // no such member. (The type-level half is pinned in architecture-boundaries.)
    expect(Object.keys(session).sort()).toEqual([
      'batch', 'commit', 'getState', 'getStateIfPresent', 'subscribe', 'unpublished', 'update',
    ]);
    expect('setStateWithoutRefresh' in session).toBe(false);
  });

  describe('batch', () => {
    it('applies each write to getState immediately but publishes the FINAL state exactly once', () => {
      const session = createGameSession(stub(1));
      const listener = vi.fn();
      session.subscribe(listener);
      const seenInside: number[] = [];

      session.batch(() => {
        session.commit(stub(2));
        seenInside.push(session.getState().turn);
        session.update(state => ({ ...state, turn: state.turn + 1 } as GameState));
        seenInside.push(session.getState().turn);
        expect(listener).not.toHaveBeenCalled();
      });

      expect(seenInside).toEqual([2, 3]);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(session.getState());
      expect(session.getState().turn).toBe(3);
    });

    it('publishes synchronously when the batch returns, before the caller continues', () => {
      const session = createGameSession(stub(1));
      const order: string[] = [];
      session.subscribe(() => order.push('publish'));

      session.batch(() => { session.commit(stub(2)); order.push('inside'); });
      order.push('after');

      expect(order).toEqual(['inside', 'publish', 'after']);
    });

    it('returns the callback value, so a whole function body can be wrapped and return through it', () => {
      const session = createGameSession(stub(1));
      const result = session.batch(() => { session.commit(stub(5)); return session.getState().turn * 2; });
      expect(result).toBe(10);
    });

    it('a batch that never wrote publishes nothing', () => {
      const session = createGameSession(stub(1));
      const listener = vi.fn();
      session.subscribe(listener);

      session.batch(() => { session.getState(); });

      expect(listener).not.toHaveBeenCalled();
    });

    it('nested batches coalesce into the outermost one', () => {
      const session = createGameSession(stub(1));
      const listener = vi.fn();
      session.subscribe(listener);

      session.batch(() => {
        session.commit(stub(2));
        session.batch(() => { session.commit(stub(3)); });
        expect(listener).not.toHaveBeenCalled();
        session.commit(stub(4));
      });

      expect(listener).toHaveBeenCalledTimes(1);
      expect(session.getState().turn).toBe(4);
    });

    it('still publishes the final state, once, when the callback throws after a write, and rethrows', () => {
      const session = createGameSession(stub(1));
      const listener = vi.fn();
      session.subscribe(listener);

      expect(() => session.batch(() => { session.commit(stub(2)); throw new Error('boom'); })).toThrow('boom');

      expect(listener).toHaveBeenCalledTimes(1);
      expect(session.getState().turn).toBe(2);
      // and the session is usable afterwards: depth was unwound
      session.commit(stub(3));
      expect(listener).toHaveBeenCalledTimes(2);
    });

    it('does not leak deferral: an unpublished adopt inside a batch stays silent', () => {
      const session = createGameSession(stub(1));
      const listener = vi.fn();
      session.subscribe(listener);

      session.batch(() => { session.unpublished.adopt(stub(2), 'derived-bookkeeping'); });

      expect(listener).not.toHaveBeenCalled();
    });
  });

  it('update applies a pure transform and publishes once', () => {
    const session = createGameSession(stub(1));
    const listener = vi.fn();
    session.subscribe(listener);

    session.update(state => ({ ...state, turn: state.turn + 1 }));

    expect(session.getState().turn).toBe(2);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('unsubscribe stops delivery', () => {
    const session = createGameSession(stub(1));
    const listener = vi.fn();
    const off = session.subscribe(listener);

    off();
    session.commit(stub(2));

    expect(listener).not.toHaveBeenCalled();
  });

  it('notifies subscribers in registration order', () => {
    // main.ts registers the renderer before the HUD and relies on that order:
    // updateHUD() reads the same state the renderer was just handed.
    const session = createGameSession(stub(1));
    const order: string[] = [];
    session.subscribe(() => order.push('renderer'));
    session.subscribe(() => order.push('hud'));

    session.commit(stub(2));
    session.update(state => ({ ...state, turn: state.turn + 1 }));

    expect(order).toEqual(['renderer', 'hud', 'renderer', 'hud']);
  });

  it('a subscriber that throws does not prevent later subscribers from running', () => {
    const session = createGameSession(stub(1));
    const boom = vi.fn(() => { throw new Error('render failed'); });
    const after = vi.fn();
    session.subscribe(boom);
    session.subscribe(after);

    expect(() => session.commit(stub(2))).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('skips a subscriber unsubscribed by an earlier subscriber during the same publish', () => {
    const session = createGameSession(stub(1));
    const removed = vi.fn();
    let unsubscribeRemoved!: () => void;
    session.subscribe(() => { unsubscribeRemoved(); });
    unsubscribeRemoved = session.subscribe(removed);

    session.commit(stub(2));

    expect(removed).not.toHaveBeenCalled();
  });

  describe('#2455 — monotonic commandSequence at logical action boundaries', () => {
    const sequenced = (turn: number, commandSequence = 0): GameState =>
      ({ turn, commandSequence } as unknown as GameState);

    it('increments commandSequence once per state-changing commit/update and once per dirty batch', () => {
      const session = createGameSession(sequenced(1, 0));
      expect(session.getState().commandSequence).toBe(0);

      session.commit({ ...session.getState(), turn: 1 });
      expect(session.getState().commandSequence).toBe(1);

      session.update(s => ({ ...s, turn: 1 }));
      expect(session.getState().commandSequence).toBe(2);

      // Multi-commit batch is one logical action -> single +1 increment
      session.batch(() => {
        session.commit({ ...session.getState(), turn: 1 });
        session.update(s => ({ ...s, turn: 2 }));
      });
      expect(session.getState().commandSequence).toBe(3);
    });

    it('keeps no-op commits, unpublished bookkeeping, and failed updates neutral', () => {
      const session = createGameSession(sequenced(1, 5));

      session.commit(session.getState());
      expect(session.getState().commandSequence).toBe(5);

      session.unpublished.adopt({ ...session.getState(), turn: 1 }, 'presentation-bookkeeping');
      expect(session.getState().commandSequence).toBe(5);

      expect(() => session.update(() => { throw new Error('refused'); })).toThrow('refused');
      expect(session.getState().commandSequence).toBe(5);
    });

    it('does not double-increment when a caller already advanced commandSequence (M2 handoff)', () => {
      const session = createGameSession(sequenced(1, 10));
      session.commit({ ...session.getState(), commandSequence: 11 });
      expect(session.getState().commandSequence).toBe(11);
    });

    it('preserves the target campaign commandSequence verbatim when switching playthroughId', () => {
      const first = { ...sequenced(1, 7), playthroughId: 'pt-a' } as GameState;
      const second = { ...sequenced(1, 0), playthroughId: 'pt-b' } as GameState;
      const session = createGameSession(first);
      session.commit(second);
      expect(session.getState()).toBe(second);
      expect(session.getState().commandSequence).toBe(0);
    });
  });
});

describe('#1996 — the published state is deep-frozen in tests and development', () => {
  const civState = (gold: number): GameState =>
    ({ turn: 1, civilizations: { player: { id: 'player', gold, knownCivilizations: [] } } } as unknown as GameState);

  it('throws at the line that writes the live civ instead of committing (the #1199 Viking spoils bug)', () => {
    const session = createGameSession(civState(10));
    const capturingCiv = session.getState().civilizations.player;

    // a707b5dbb's original code: `capturingCiv.gold += 30` on the committed civ.
    expect(() => Object.assign(fixtureValue(capturingCiv), { gold: 40 })).toThrow(TypeError);
    expect(fixtureValue(session.getState().civilizations.player).gold).toBe(10);
  });

  it('freezes what commit, update and unpublished.adopt install, nested lists included', () => {
    const session = createGameSession(civState(1));
    for (const install of [
      () => session.commit(civState(2)),
      () => session.update(() => civState(3)),
      () => session.unpublished.adopt(civState(4), 'pre-world-entry'),
    ]) {
      install();
      const known = fixtureValue(session.getState().civilizations.player).knownCivilizations!;
      expect(() => Array.prototype.push.call(known, 'rival')).toThrow(TypeError);
      expect(Object.isFrozen(session.getState())).toBe(true);
    }
  });

  it('still lets a caller build the next state from a spread of the published one', () => {
    const session = createGameSession(civState(10));
    session.update(state => ({
      ...state,
      civilizations: { ...state.civilizations, player: { ...fixtureValue(state.civilizations.player), gold: 40 } },
    }));
    expect(fixtureValue(session.getState().civilizations.player).gold).toBe(40);
  });
});

describe('#1996 — deepFreeze', () => {
  it('freezes every reachable object and array', () => {
    const value = { a: { b: [{ c: 1 }] } };
    deepFreeze(value);
    expect(Object.isFrozen(value.a)).toBe(true);
    expect(Object.isFrozen(value.a.b)).toBe(true);
    expect(Object.isFrozen(value.a.b[0])).toBe(true);
  });

  it('does not walk into a subtree that is already frozen', () => {
    const shared = Object.freeze({ inner: { mutable: 1 } });
    deepFreeze({ shared, fresh: { x: 1 } });
    // The skip keeps a commit cheap: only objects new since the last publication are walked.
    expect(Object.isFrozen(shared.inner)).toBe(false);
  });

  it('is on under Vitest, where import.meta.env.DEV is true', () => {
    expect(import.meta.env.DEV).toBe(true);
    expect(Object.isFrozen(freezePublishedState({ x: 1 }))).toBe(true);
  });

  it('passes primitives and null through', () => {
    expect(deepFreeze(null)).toBeNull();
    expect(deepFreeze(3)).toBe(3);
  });
});

/**
 * #1992 — every sequence of session writes, model-checked against the real session.
 *
 * Writes: `commit`, `update`, an `update` whose function throws, the silent `adopt`, and `batch`es nested two deep
 * that end normally or by throwing. A subscriber that always throws is installed first, so every publication must
 * still reach the one after it. The model is the publication contract written out independently: a write outside a
 * batch publishes at once; inside one it marks the batch, and the outermost batch publishes the final state once
 * when it returns or throws; `adopt` and a throwing `update` never publish. Batches still open when a script ends
 * are closed in order.
 */
describe('#1992 — GameSession writes and batches, model-checked', () => {
  type Op = 'commit' | 'update' | 'update-throws' | 'adopt' | 'begin' | 'end' | 'raise';
  const MAX_DEPTH = 2;
  const STEPS = 5;

  interface Observation { turn: number; published: number[] }
  interface SessionModel { turn: number; depth: number; dirty: boolean; published: number[] }

  function enabledOps(model: SessionModel): Op[] {
    const ops: Op[] = ['commit', 'update', 'update-throws', 'adopt'];
    if (model.depth < MAX_DEPTH) ops.push('begin');
    if (model.depth > 0) ops.push('end', 'raise');
    return ops;
  }

  function apply(model: SessionModel, op: Op): void {
    switch (op) {
      case 'commit':
      case 'update':
        model.turn += 1;
        if (model.depth > 0) model.dirty = true;
        else model.published.push(model.turn);
        return;
      case 'update-throws':
        return; // the function threw before anything was written
      case 'adopt':
        model.turn += 1; // silent by design
        return;
      case 'begin':
        model.depth += 1;
        return;
      case 'end':
      case 'raise':
        model.depth -= 1;
        if (model.depth === 0 && model.dirty) {
          model.dirty = false;
          model.published.push(model.turn);
        }
    }
  }

  /** The ops a script chose, and the observation the model predicts after each one and after the final close. */
  function runModel(decide: Decide<Op>): { ops: Op[]; expected: Observation[] } {
    const model: SessionModel = { turn: 1, depth: 0, dirty: false, published: [] };
    const ops: Op[] = [];
    const expected: Observation[] = [];
    for (let i = 0; i < STEPS; i++) {
      const op = decide(enabledOps(model));
      ops.push(op);
      apply(model, op);
      expected.push({ turn: model.turn, published: [...model.published] });
    }
    while (model.depth > 0) apply(model, 'end');
    expected.push({ turn: model.turn, published: [...model.published] });
    return { ops, expected };
  }

  const RAISE = new Error('batch body threw');

  /** Runs `ops` against a real session; batches nest by recursion, so `end` and `raise` return from a level. */
  function runReal(ops: readonly Op[], seed = createGameSession): Observation[] {
    const session = seed(stub(1));
    const published: number[] = [];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    session.subscribe(() => { throw new Error('a failing view'); });
    session.subscribe(state => { published.push(state.turn); });
    const observations: Observation[] = [];
    const observe = (): void => { observations.push({ turn: session.getState().turn, published: [...published] }); };
    let cursor = 0;
    let turn = 1;
    const level = (): 'end' | 'raise' | 'eof' => {
      while (cursor < ops.length) {
        const op = ops[cursor++]!;
        if (op === 'end' || op === 'raise') return op;
        if (op === 'begin') {
          let closedBy: 'end' | 'raise' | 'eof' = 'eof';
          try {
            session.batch(() => {
              observe();
              closedBy = level();
              if (closedBy === 'raise') throw RAISE;
            });
          } catch (error) {
            if (error !== RAISE) throw error;
          }
          if (closedBy !== 'eof') observe();
          else return 'eof';
          continue;
        }
        if (op === 'commit') session.commit(stub(++turn));
        else if (op === 'update') session.update(() => stub(++turn));
        else if (op === 'adopt') session.unpublished.adopt(stub(++turn), 'pre-world-entry');
        else {
          try { session.update(() => { throw new Error('the update function threw'); }); } catch { /* expected */ }
        }
        observe();
      }
      return 'eof';
    };
    level();
    observe(); // after every open batch has closed
    errors.mockRestore();
    // The observation for a batch's `end`/`raise` step is taken after the batch returns, as the model's is.
    return observations;
  }

  // Bounded: every write sequence of STEPS operations with at most MAX_DEPTH open batches.
  const scripts = exploreScripts<Op, ReturnType<typeof runModel>>(runModel, { maxScripts: 20_000 });

  it(`the real session agrees with the model for all ${scripts.length} write sequences of ${STEPS} operations`, async () => {
    expect(scripts.length).toBeGreaterThan(1_000);
    const counterexample = await minimalCounterexample(scripts, ({ result: { ops, expected } }) => {
      const actual = runReal(ops);
      for (const [index, want] of expected.entries()) {
        const got = actual[index];
        const mismatch = firstMismatch({
          'current turn': { actual: got?.turn, expected: want.turn },
          'states published to the working view': { actual: got?.published, expected: want.published },
        });
        if (mismatch) {
          const after = index < ops.length ? ops[index] : 'closing the open batches';
          return { step: index + 1, consumed: Math.min(index + 1, ops.length), message: `after ${after}: ${mismatch}` };
        }
      }
      return null;
    });
    expect(counterexample && formatCounterexample(counterexample, op => op)).toBeNull();
  });

  /** The union's view of the model: no batch open is `immediate`, and only an open batch carries `dirty`. */
  const asPublication = (model: SessionModel): SessionPublication => (model.depth === 0
    ? IMMEDIATE_PUBLICATION
    : { kind: 'batching', depth: model.depth, dirty: model.dirty });

  it(`every step of the publication union agrees with the model across all ${scripts.length} sequences`, () => {
    for (const { result: { ops } } of scripts) {
      const model: SessionModel = { turn: 1, depth: 0, dirty: false, published: [] };
      let publication = IMMEDIATE_PUBLICATION;
      const closing: Op[] = [...ops];
      for (let d = 0; d < MAX_DEPTH + STEPS; d++) closing.push('end');
      for (const op of closing) {
        if ((op === 'end' || op === 'raise') && model.depth === 0) break;
        const publishedBefore = model.published.length;
        apply(model, op);
        let publishNow = false;
        if (op === 'commit' || op === 'update') ({ next: publication, publishNow } = afterWrite(publication));
        else if (op === 'begin') publication = enterBatch(publication);
        else if (op === 'end' || op === 'raise') ({ next: publication, publishNow } = exitBatch(publication));
        expect({ op, publication, publishNow }).toEqual({
          op,
          publication: asPublication(model),
          publishNow: model.published.length > publishedBefore,
        });
      }
    }
  });

  it('refuses to leave a batch that was never entered', () => {
    expect(() => exitBatch(IMMEDIATE_PUBLICATION)).toThrow(/never been entered|without being entered/);
  });

  it('cannot read a batch field outside a batch (compile-time)', () => {
    const outside: SessionPublication = IMMEDIATE_PUBLICATION;
    // @ts-expect-error -- `dirty` exists only while a batch is open
    expect(outside.dirty).toBeUndefined();
  });
});
