/**
 * Deep-freezes a published `GameState` in development, tests and the e2e server (#1996).
 *
 * The published state is never written in place: a write that skips `GameSession.commit` tells no
 * subscriber (`.claude/rules/session-publication.md`), and an in-place write to a round's input
 * corrupts its `beforeRound` snapshot. Freezing turns that mistake into a `TypeError` at the line that
 * makes it ("Cannot assign to read only property"). Production builds have `DEV` false, so the shipped
 * game never pays for the walk.
 */
// No `import.meta` here: Playwright e2e specs import `scenario-builder` (and transitively `dispatch` ->
// `completed-round-orchestrator`) under Node's CommonJS loader, where `import.meta` is a SyntaxError
// (see `invariant.ts` and `geo-map-asset-fetcher.ts`).
// Under Vitest (`VITEST` / `NODE_ENV === 'test'`) this defaults to `true`; under `tsx` scripts and
// Playwright fixtures it defaults to `false`; in the browser `bootstrap` installs `import.meta.env.DEV`.
const nodeEnv = (globalThis as {
  readonly process?: { readonly env?: { readonly VITEST?: string; readonly NODE_ENV?: string } };
}).process?.env;
let freezePublishedStateEnabled = nodeEnv?.VITEST === 'true' || nodeEnv?.NODE_ENV === 'test';

/** Installed by the composition root: freeze in dev/e2e browser builds, skip in production builds. */
export function installPublishedStateFreezeDefault(enabled: boolean): void {
  freezePublishedStateEnabled = enabled;
}

/**
 * Freezes `value` and everything reachable from it. A subtree that is already frozen is skipped: a
 * commit shares most of its objects with the previous published state, so only what changed is walked.
 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

/** `deepFreeze` in development, tests and e2e; the identity in a production build. */
export function freezePublishedState<T>(value: T): T {
  return freezePublishedStateEnabled ? deepFreeze(value) : value;
}
