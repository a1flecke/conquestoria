---
paths:
  - "src/**"
  - "tsconfig.strict-index.json"
  - "scripts/strict-index-ratchet.mjs"
  - "tsconfig.json"
---

# Unchecked Indexed Access (#1975)

`state.civilizations[id]` can be undefined when `id` is a pirate, a minor civ or a stale id. 910d95e6a's
capture code spread `civilizations[newOwner]` for a barbarian owner and injected a partial civilization.

## Build and CI
- The normal TypeScript project enables `noUncheckedIndexedAccess` for source and tests.
  `tsconfig.strict-index.json` inherits it for source lint and the production assertion check.
- `./scripts/dev.sh strict-index` rejects source diagnostics and direct indexed assertions
  (`xs[i]!`, `xs[i] as T`, or an angle-bracket cast). CI runs it on hooks shard 1.
- In tests, use `fixtureValue` from `tests/helpers/fixture-value.ts` only when a missing entry
  must fail the test. Leave absence checks optional. Preview migrations with
  `./scripts/run-with-mise.sh yarn fix:strict-index --fixtures` and review all changes before committing.

## Handle the missing case
- A lookup that can miss gets a guard, `?? fallback` or a loop over `Object.entries` that carries the value. Never `!`
  or `as` on an indexed access: the source check rejects it.
- Major civilizations: `getMajorCiv` (undefined for any other owner kind, a stale id or an inherited key),
  `requireMajorCiv(civs, id, context)` (throws, for a caller whose id is known-major) `withMajorCiv`
  (returns the state with an existing major civ replaced, never creating a partial one) and `updateMajorCiv` (the same
  on a `WorkingState` the caller owns), in `src/systems/civilization-liveness.ts`.
  `requireIndex` and `entryOf` on a civilization table are refused by the source lint.
  `src/core` must not import them (that adds `core -> systems` edges to the maintainability baseline); it guards locally.
