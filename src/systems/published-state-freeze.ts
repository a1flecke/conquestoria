/**
 * Deep-freezes a published `GameState` in development, tests and the e2e server (#1996).
 *
 * The published state is never written in place: a write that skips `GameSession.commit` tells no
 * subscriber (`.claude/rules/session-publication.md`), and an in-place write to a round's input
 * corrupts its `beforeRound` snapshot. Freezing turns that mistake into a `TypeError` at the line that
 * makes it ("Cannot assign to read only property"). Production builds have `DEV` false, so the shipped
 * game never pays for the walk.
 */
// `import.meta.env` is absent when a `tsx` script loads game code outside Vite and Vitest.
const viteEnv = (import.meta as { readonly env?: { readonly DEV?: boolean } }).env;
const FREEZE_PUBLISHED_STATE = viteEnv?.DEV === true;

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
  return FREEZE_PUBLISHED_STATE ? deepFreeze(value) : value;
}
