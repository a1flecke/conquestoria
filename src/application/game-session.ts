import type { GameState } from '@/core/types';
import type { GameSession, UnpublishedStateWriter } from '@/application/ports';
import { freezePublishedState } from '@/systems/published-state-freeze';

/**
 * A session plus the restricted writer for the few transitions that must NOT
 * publish (#1015). Controllers are typed against `GameSession`, which has no
 * silent write at all; only `bootstrap.ts` holds this wider type and hands
 * `unpublished` to the named callers pinned in `architecture-boundaries.test.ts`.
 */
export type GameSessionHandle = GameSession & { readonly unpublished: UnpublishedStateWriter };

/**
 * When a write is published (#1992). Outside a batch every write publishes at once; inside one the depth and
 * whether anything was written travel together, so a pending publication cannot outlive its batch.
 */
export type SessionPublication =
  | { readonly kind: 'immediate' }
  | { readonly kind: 'batching'; readonly depth: number; readonly dirty: boolean };

/** Local exhaustiveness check: importing `assertNever` would add an app -> systems edge to the audit baseline. */
function unknownPublication(publication: never): never {
  throw new Error(`Unknown GameSession publication state: ${JSON.stringify(publication)}`);
}

export const IMMEDIATE_PUBLICATION: SessionPublication = { kind: 'immediate' };

/** Entering a batch: the outermost one starts clean, a nested one only deepens. */
export function enterBatch(publication: SessionPublication): SessionPublication {
  switch (publication.kind) {
    case 'immediate': return { kind: 'batching', depth: 1, dirty: false };
    case 'batching': return { ...publication, depth: publication.depth + 1 };
    default: return unknownPublication(publication);
  }
}

/** A publishing write: publish now outside a batch, else mark the batch dirty. */
export function afterWrite(publication: SessionPublication): { readonly next: SessionPublication; readonly publishNow: boolean } {
  switch (publication.kind) {
    case 'immediate': return { next: publication, publishNow: true };
    case 'batching': return { next: { ...publication, dirty: true }, publishNow: false };
    default: return unknownPublication(publication);
  }
}

/** Leaving a batch: only the outermost exit publishes, and only if something was written inside it. */
export function exitBatch(publication: SessionPublication): { readonly next: SessionPublication; readonly publishNow: boolean } {
  switch (publication.kind) {
    case 'immediate': throw new Error('GameSession batch exited without being entered');
    case 'batching':
      return publication.depth > 1
        ? { next: { ...publication, depth: publication.depth - 1 }, publishNow: false }
        : { next: IMMEDIATE_PUBLICATION, publishNow: publication.dirty };
    default: return unknownPublication(publication);
  }
}

export function createGameSession(initial?: GameState): GameSessionHandle {
  // #1996: every state the session holds is deep-frozen in development, tests and e2e, so a write
  // that bypasses `commit`/`update` throws at the offending line instead of skipping subscribers.
  let state = initial === undefined ? undefined : freezePublishedState(initial);
  const listeners = new Set<(next: GameState) => void>();
  let publication: SessionPublication = IMMEDIATE_PUBLICATION;

  const getState = (): GameState => {
    if (!state) throw new Error('No campaign is active');
    return state;
  };

  const publish = (): void => {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try {
        listener(getState());
      } catch (error) {
        // One failing view must not strand the others mid-refresh.
        console.error('GameSession subscriber failed:', error);
      }
    }
  };

  // Every publishing write funnels through here so `batch` can defer it.
  const requestPublish = (): void => {
    const step = afterWrite(publication);
    publication = step.next;
    if (step.publishNow) publish();
  };

  return {
    getState,
    getStateIfPresent: () => state,
    commit(next) { state = freezePublishedState(next); requestPublish(); },
    update(fn) { state = freezePublishedState(fn(getState())); requestPublish(); },
    batch<T>(fn: () => T): T {
      publication = enterBatch(publication);
      try {
        return fn();
      } finally {
        // Publish the FINAL state once, even if `fn` threw after a write: the
        // state did change and a stale view is worse than a late one.
        const step = exitBatch(publication);
        publication = step.next;
        if (step.publishNow) publish();
      }
    },
    unpublished: {
      adopt(next, _reason) { state = freezePublishedState(next); },
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
