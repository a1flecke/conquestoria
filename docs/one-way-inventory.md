# One way to do each thing

A snapshot taken 2026-12-25 of where `src/` solves the same problem in more than one way, the one way each should
converge on, and what would keep it that way. Counts are text or AST matches: they size the work and are not exact
call-site totals. Source wins over this file.

Preference order when choosing: single responsibility, SOLID, injected dependencies, immutable values, plain functions.
The target layering is #2056; nothing here replaces it. Progress is tracked in #2358.

## Frozen debt lists

| List | State | How to finish |
|---|---|---|
| Knip (unused exports, types, files) | **Empty.** Any new finding fails. | Done. |
| Immutable-state, layer violations, start placement, campaign gaps | Empty. | Done. |
| Legacy RNG sites (`.claude/rng-legacy-baseline.txt`) | 2 left. | See "Seeded randomness". |
| Source lint (`scripts/lint/source-lint-baseline.txt`) | 792 findings, nearly all `no-unnecessary-condition`. | See below. |
| Weak assertions | 524 in 156 test files. | One domain folder per change; each rewrite names the exact value the test means. |
| Files over 1,000 lines | 17, four over 2,000. | Split by responsibility, the way #1246 and #1249 did; `ui/city-panel.ts` and `ai/basic-ai.ts` first. |
| `core/types.ts` barrel | 621 production importers. | Move state slices to their domain (#2056 context map). |

**Source lint.** The floating-promise, misused-promise, switch and AI shift-left findings are fixed (#2358). Sprite markup enters `innerHTML` only as `SpriteMarkup` (`src/kernel/trusted-markup.ts`). Hot-seat setup, save and marketplace build DOM nodes (`appendElement`/`appendText` in `src/ui/dom-text.ts`); the city and diplomacy panel templates remain.
A `no-unnecessary-condition` finding means the type and the code disagree, and either can be
wrong. Before removing a guard, check whether the value comes from a save: if an older save can omit it, fix the type or
the migration instead of deleting the guard. Never codemod this list.

## Duplicate ways, by priority

### 1. Copied helpers

An AST comparison that ignores local names found 58 groups of identical functions across files (89 redundant copies),
not counting sprites. The largest:

| Helper | Copies | One home |
|---|---:|---|
| `compareIds` | 10 | `kernel` |
| `isRecord` / `isObject` / `isPlainRecord` | 11 | `kernel` type guards |
| `appendText` / `setText` / `text` | 17 | one DOM helper beside `ui/ui-kit.ts` |
| `isNonNegativeInt`, `isTurn`, `isFiniteCoord` | 5 | `kernel` type guards |
| `sameCoord`, coordinate canonicalising | 4 | `kernel/hex-utils` |
| `removeRequest` / `removeDiplomaticRequest` | 3 | `diplomacy-requests` |
| `getPersonality` | 3 | one AI query |
| `lcg` / `createSeededRng` | 2 | `kernel/deterministic-rng` |

Also: destroying a lost carrier's incoming claims is written out in both `unit-removal-system.ts` and
`resource-shipment-system.ts`.

**Done (#2358):** the helpers above except `lcg`, and the other identical groups the comparison found, now have one
home. Source lint refuses a second declaration of the generic ones. Left on purpose: `lcg` (see "Seeded randomness");
four ID builders that only look alike, because their template strings differ; and the carrier-claim loop above, which
is a block inside two larger functions.

### 2. How a command reports failure

`ok: true|false` (59 files), `success:` (8), `allowed` / `available` / `accepted` flags, and bare `null` or `false`.

**One way:** a kernel `Result<T, Code> = { ok: true; value: T } | { ok: false; reason: Code }`, as #2056 describes.
`null` stays only for "there is no such thing" lookups. Start with the `success:` files: `crisis-interventions`,
`event-chain-choices`, `faction-commands`, `faction-federalism`, `governance-policy-system`, `governor-system`,
`pirate-actions`, `rush-buy-system`.

### 3. How a command changes the world and announces it

Commands return a new `GameState`, or a per-family `…Result`, and many also take an `EventBus` and emit while they
work (the bus appears as a parameter about 220 times in domain, engine and AI code).

**One way:** `(state, input) => Result<{ state, events }>`. The caller in `engine` or `application` publishes the
events. Commands become pure, previews and AI search need no throwaway bus, and tests assert on returned data.
**Risk:** emission order is observable, so move one command family at a time behind its existing tests.

### 4. How state is updated

Hand-written nested spreads (`units` about 65, `cities` 29, `civilizations` 22), `updateMajorCiv`, `replaceCity` on a
working state, and `draftOf`.

**One way:** one pure updater per slice (`updateUnit`, `updateCity`, `updateMajorCiv`) in the owning context, so
callers never spell the nesting. `draftOf` stays for construction and turn processors.

### 5. Reading a civilization

`state.civilizations[id]` appears about 940 times; `getMajorCiv` / `requireMajorCiv` about a dozen. The raw record also
holds non-major owners, so each site decides for itself what a missing or minor entry means.

**One way:** where a major civilization is meant, call the helper. Convert per context, not globally: some reads
genuinely mean any entry.

### 6. Seeded randomness

`createSimulationRng` is the sanctioned stream, but AI network and tactics code and world setup seed `createRng`
directly, and the Lehmer recurrence was written out five times (now `lehmerRng`, apart from the copy in
`barbarian-camp-placement`).

**One way:** every new draw uses `createSimulationRng`. Existing streams keep their recurrence: moving one changes
outcomes for running games and needs to be a deliberate balance change. `lehmerRng` is not `seededLcg`.
**Left to do:** allow camp placement to import `kernel/deterministic-rng` (a rules-only change, which must merge first),
then delete its copy.

### 7. Building UI

DOM is assembled by hand (about 1,180 `createElement` calls in 100 files) with about 1,000 inline `style.cssText`
strings. Buttons come from `createGameButton` in most places, but about 60 are still created raw.

**One way:** a small `el(tag, { text, className, children })` factory and shared style tokens beside `ui-kit.ts`;
buttons only through `createGameButton`. **Keep it:** a shrink-only lint rule on `createElement('button')` first,
since the project rules already require the factory.

### 8. Getting a dependency

Controllers receive `…Deps` objects (the good case). Domain code also keeps about 18 module-level lazy caches, three
of which invalidate by comparing a remembered size, and takes some services through global setters
(`setGeoMapDataFetcher`, the invariant sink).

**One way:** services arrive as a parameter or port, constructed only in `main.ts`. Pure derived lookups use one
`memoize once` helper instead of a `let` and a null check each.

### 9. Small arithmetic

**Done (#2358):** `clamp` and `clampFinite` live in `kernel/compare`. Left on purpose: caps written as
`Math.min(cap, Math.max(floor, value))` where the cap is computed, because the cap wins there if it falls below the
floor, and `clamp` lets the floor win.

## Suggested order

1. Copied helpers (1) and `clamp` (9): mechanical, no behaviour change.
2. The non-`no-unnecessary-condition` source lint findings.
3. `Result` shape (2), then pure commands (3), one context at a time, alongside the #2056 domain moves.
4. State updaters (4) and civilization reads (5) as each context moves.
5. UI factory (7).
