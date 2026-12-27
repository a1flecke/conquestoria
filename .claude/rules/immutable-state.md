---
paths:
  - "src/core/types.ts"
  - "src/core/types/**"
  - "src/domain/**"
  - "src/kernel/**"
  - "src/core/working-state.ts"
  - "src/core/pirate-state.ts"
  - "src/core/notification-log.ts"
  - "src/systems/*-types.ts"
  - "src/application/ports.ts"
  - "scripts/immutable-state-ratchet.mjs"
  - "scripts/data/immutable-state-baseline.json"
---

# Immutable Game State (#1976)

A system takes state and returns a new state, so its input is read-only. The type says so: every domain type reachable
from `GameState` is `readonly` all the way down, and the writable forms are an owned `Draft` and an owned
`WorkingState`. The compiler refuses the write, through an alias too, so no lint rule looks for it.

## The types (`src/kernel/immutability.ts`)
- `DeepReadonly<T>`: every field, array, tuple, map, set and index signature read-only, recursively.
- `Draft<T>`: the writable form. A `Draft<T>` is assignable to `T`; a `T` is not assignable to `Draft<T>` (a readonly
  array or map is not a mutable one), so handing state you do not own to a function that writes in place fails to
  compile.
- `draftOf(value)`: a deep copy the caller owns. It is the only way to turn state into a draft; never cast to `Draft`.

## Ownership
- **A pure transition** takes the readonly type and returns a new value by spreading:
  `{ ...state, cities: { ...state.cities, [id]: next } }` and `[...list, item]` compile against readonly types.
- **A function that writes in place** takes `Draft<…>` and says so in its signature. Its caller passes a draft it
  owns (`draftOf`, or a value it just created). A `GameState` parameter that is written in place is the hidden "caller
  must clone first" contract this rule removes.
- **A function that creates a new value** (a constructor or factory) returns `Draft<…>`: the value belongs to the
  caller, who may finish it in place. This is also how test fixtures stay editable.
- **A function that builds up a whole state over several steps** takes a `WorkingState` (`src/core/working-state.ts`) from
  `workingStateOf(state)`: new slots and tables around the same records, so `next.units[id] = {…}` is allowed and
  `next.units[id].health = 1` is not. Records are replaced, never written. `createNewGame` returns one.
- **Every round phase is pure:** it takes `GameState` and returns the next one. Its caller must use the result. For one
  unit use `withUnit`, one city `withCity`, one civilization `withMajorCiv` (all linted); otherwise prefer `withMinorCiv`, `withEspionageCiv`; `updateMajorCiv` and `replaceCity` need a `WorkingState`.
- **A helper that writes one table takes the whole `WorkingState`,** not the table: TypeScript accepts a readonly record
  where a writable one is asked for, so a table passed alone is not refused.
- **Id counters:** an allocator takes `Draft<IdCounters>`. Published counters are refused (the never-set `published`
  member); use `draftOf(state.idCounters)` and put the advanced copy in the state you return, or two entities share an id.

## Converting a type
1. Declare every member `readonly`; arrays `readonly T[]`, maps `ReadonlyMap`, sets `ReadonlySet`, records
   `Readonly<Record<…>>` or `{ readonly [k: string]: T }`. `Readonly<T>` on a field is shallow and does not count.
2. Fix each compile error at its cause: spread instead of writing, or take an owned `Draft` where in-place writing is
   the design. A constructor the tests edit returns `Draft<…>`; a test that edits a system's output calls `draftOf`.
3. Before replacing an in-place write, look for a second holder of the same object. A write into a shared nested object
   reached every holder; a copy reaches only the one you assign. The per-civ phase keeps a snapshot (`turn.civ`) beside
   the live record, and a later step computed from the snapshot silently undid a peak count recorded since. Run
   `tests/engine/turn/round-phase-order.test.ts`: a changed digest is that bug, never a reason to regenerate it.
4. Run `./scripts/dev.sh immutable-state-refresh` to lower the baseline, and commit it.

## What enforces it
- `scripts/immutable-state-ratchet.mjs` (`./scripts/dev.sh immutable-state`; CI hooks shard 1) counts the writable
  members reachable from `GameState`, per declaring type, against `scripts/data/immutable-state-baseline.json`.
  Growth fails (a new field must be `readonly`); a stale entry fails until it is lowered; CI also fails a baseline that
  grew against the PR's base. Any cast to `Draft` or `WorkingState` in `src` fails. `tests/scripts/immutable-state-ratchet.test.ts`.
- A shared container type (`string[]`, `Record<string, number>`, `string[] | undefined`) is one object in the checker:
  it counts at every field that uses it, never once for the first field reached. A change to what is counted raises
  `METHOD` in the script; `refresh` then re-records the whole baseline once, and the merge-base comparison is skipped
  for that PR only.
- `tests/kernel/immutability.test.ts` holds the compile-time refusals (direct, nested, record, delete, array,
  tuple, map and set writes; a draft parameter given published state or an alias of it) and the owner's allowed
  writes.
- The runtime freeze (#1996, `session-publication.md`) stays for what types cannot see: `Object.assign` (TypeScript
  accepts a readonly target), casts, and `any` from parsed JSON. The same test proves each throws.

## Readers and writers (`src/application/ports.ts`)
- `GameSession` is `GameStateReader` (`getState`, `getStateIfPresent`, `subscribe`) plus `GameStateWriter` (`commit`,
  `update`, `batch`). A consumer that only shows state depends on the reader: presentation registrars
  (`PresentationContext.session`), the playtest recorder, `saveTradeRouteChange`, `getCurrentCiv`. Give a new
  read-only consumer the reader, so being able to publish shows in its dependencies.
