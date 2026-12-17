---
paths:
  - "src/**"
  - "tsconfig.strict-index.json"
  - "scripts/strict-index-ratchet.mjs"
  - "scripts/data/strict-index-baseline.json"
---

# Unchecked Indexed Access (#1975)

`state.civilizations[id]` types as `Civilization` even when `id` is a pirate, a minor civ or a stale id. 910d95e6a's
capture code spread `civilizations[newOwner]` for a barbarian owner and injected a partial civilization.

## The ratchet
- `tsconfig.strict-index.json` turns on `noUncheckedIndexedAccess` for `src`. `scripts/strict-index-ratchet.mjs` counts
  its errors per file, and indexed accesses silenced with `x[i]!` or `x[i] as T`, against
  `scripts/data/strict-index-baseline.json`. More of either fails, in a clean file or one with debt; fewer fails until the
  entry is lowered (`./scripts/dev.sh strict-index-refresh`, which only lowers). CI (hooks shard 1) also fails a
  baseline that grew against the PR's base. `./scripts/dev.sh strict-index` runs the check.
- The baseline also fingerprints the trimmed source lines and diagnostic code or assertion kind. Moving the same
  lines is safe. Replacing one unsafe read with a different one in the same file fails even at equal counts.
  When editing a line with existing debt, handle the missing case before refreshing. The check keeps duplicate
  occurrences and compares the recorded sites against the PR base once that base carries fingerprints.
- All of `src` is clean. The regression test requires an empty baseline. Source lint uses this same project.
- Preview automated rewrites with `./scripts/run-with-mise.sh yarn fix:strict-index`. Only use `--write` for
  reviewed migrations. A required value at a use site does not prove the key exists at lookup time.
  Keep sparse reads optional and reserve `requireIndex` for proven invariants such as a bounded array index.

## Handle the missing case
- A lookup that can miss gets a guard, `?? fallback` or a loop over `Object.entries` that carries the value. Never `!`
  or `as` on an indexed access: the ratchet counts it.
- Major civilizations: `getMajorCiv` (undefined for any other owner kind, a stale id or an inherited key),
  `requireMajorCiv(civs, id, context)` (throws, for a caller whose id is known-major) and `updateMajorCiv` (writes a
  working copy only for an existing major civ, never creating a partial one), in `src/systems/civilization-liveness.ts`.
  `src/core` must not import them (that adds `core -> systems` edges to the maintainability baseline); it guards locally.
- Once a layer is clean, #2056 F2 turns the option on for it through project references and its entries go.
