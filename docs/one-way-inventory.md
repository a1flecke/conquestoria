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
| Legacy RNG sites (`.claude/rng-legacy-baseline.txt`) | 1 left. | See "Seeded randomness". |
| Source lint (`scripts/lint/source-lint-baseline.txt`) | Empty (#2358). | Keep it empty. |
| Weak assertions | 524 in 156 test files. | One domain folder per change; each rewrite names the exact value the test means. |
| Files over 1,000 lines | 17, four over 2,000. | Split by responsibility, the way #1246 and #1249 did; `ui/city-panel.ts` first (`ai/basic-ai.ts` was split in #2310). |
| `core/types.ts` barrel | 621 production importers. | Move state slices to their domain (#2056 context map). |

**Source lint.** The baseline is empty, so every finding fails the source lint. Sprite markup enters `innerHTML` only as
`SpriteMarkup` (`src/kernel/trusted-markup.ts`). A `no-unnecessary-condition` finding means the type and the code
disagree, and either can be wrong:

- If the value really can be absent, say so in the type: `entryOf` for a table lookup, or a `Partial<…>` / `unknown`
  view of data that may not match its type. Do not reach for a cast or an inline disable.
- If it cannot, delete the guard.

The rule is off only where the input does not match the current types: `engine/persistence` (old saves) and
`engine/state-invariants` (damaged state). Loading fills the collections an older save lacks
(`fillMissingCivFields`) and drops units of a type the game does not define.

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

**Done (#2358):** the helpers above, and the other identical groups the comparison found, now have one
home. Source lint refuses a second declaration of the generic ones. Left on purpose: four ID builders that only look alike, because their template strings differ.

### 2. How a command reports failure

`ok: true|false`, `allowed` / `available` / `accepted` flags, and bare `null` or `false`.

**One way:** a kernel `Result<T, Code> = { ok: true; value: T } | { ok: false; reason: Code }`, as #2056 describes.
`null` stays only for "there is no such thing" lookups.

**Done (#2358):** the `success:` commands report `ok`, and `Result<Done, Reason, Context>` / `Refused<Reason>`
(`src/kernel/result.ts`) declare every refusal that carries a `reason`; source lint refuses a hand-written one. Left:
refusals with no reason or only a message (event-chain, governor, start placement, supply rest orders), and the
`allowed` / `available` / `accepted` flags, which are mostly eligibility previews rather than command results.

### 3. How a command changes the world and announces it

Commands return a new `GameState`, or a per-family `…Result`, and many also take an `EventBus` and emit while they
work (the bus appears as a parameter about 220 times in domain, engine and AI code).

**One way:** `(state, input) => Result<{ state, events }>`. The caller in `engine` or `application` publishes the
events. Commands become pure, previews and AI search need no throwaway bus, and tests assert on returned data.
**Risk:** emission order is observable, so move one command family at a time behind its existing tests.

**Started (#2358):** a command returns `events: readonly PendingEvent[]` and its caller calls `publish(bus, events)`
(`src/kernel/event-bus.ts`), at the point where the command used to emit. Done: pillage, Grand Contest donation, and queuing a peace,
treaty or settlement request, committing a treaty, the access-loss notices, tribute and border-withdrawal demands, the turn warnings, victory, legacy-milestone, war-goal,
land-resurgence and general-retirement steps, trade-route removal, scrubbing and owner controls, war and peace transitions (`declareMajorWar`, `makeMajorPeace`, `addWarPair`, `applyVassalageWarConsequences`, `setMinorCivWarState`), vassalage, treaties, settlements, opportunistic-war penalty, and breakaway reabsorption (`diplomacy-vassalage`, `diplomacy-system`, `settlement-system`, `applyOpportunisticWarPenaltyIfCrisisStruck`, `tryReabsorbBreakaway`), the wonder steps (`startLegendaryWonderBuild`, `tickLegendaryWonderProjects`, `reconcileLegendaryWonderAvailability`), completed technologies (`applyResearchCompletionConsequences`, `applyResearchGain`, `settleTechsCompletedSince`), crisis scheduling, progression, lifecycle, containment, and aid (`crisis-scheduling`, `crisis-progression`, `crisis-turn`, `crisis-lifecycle`, `crisis-interventions`, `crisis-interaction-system`), unit movement, removal, journeys, auto-explore, and improvement turns (`src/domain/units`: `executeUnitMove`, `applyPostStepVisibilityAndDiscovery`, `removeUnits`, `advanceJourney`, `applyAutoExploreOrder`, `processImprovementTurns`), minor-civ quest transitions and event chains (`minorCivQuestTransitionEvents`, `event-chain-choices`, `event-chain-progression`, `event-chain-lifecycle`, `event-chain-scheduling`), factions, breakaways, religion, and religious loyalty (`faction-system`, `breakaway-system`, `religion-system`, `religion-loyalty-system`), city lifecycle (`city-capture-system`, `civilization-elimination-system`, `city-founding-system`, `city-removal-records`, `city-siege-system`, `building-production-completion`, `unit-production-completion`, `rush-buy-system`), espionage and detection (`espionage-turn`, `detection-system`), and world races, grand contests, staged lifecycle, and legacy victory (`world-race-system`, `grand-contest-system`, `staged-lifecycle-engine`, `victory-system`). A caller that still announces as it goes uses `published(bus, outcome)`, or
`announced(bus, result)` when the result carries more than the state.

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
directly, and the Lehmer recurrence was written out five times (now `lehmerRng`).

**One way:** every new draw uses `createSimulationRng`. Existing streams keep their recurrence: moving one changes
outcomes for running games and needs to be a deliberate balance change. `lehmerRng` is not `seededLcg`.
Camp placement and the barbarian turn draw from `lehmerRng` too.

### 7. Building UI

DOM is assembled by hand (about 1,180 `createElement` calls in 100 files) with about 1,000 inline `style.cssText`
strings. Buttons come from `createGameButton` in most places, but about 60 are still created raw.

**One way:** a small `el(tag, { text, className, children })` factory and shared style tokens beside `ui-kit.ts`;
buttons only through `createGameButton`. **Keep it:** a shrink-only lint rule on `createElement('button')` first,
since the project rules already require the factory.

### 8. Getting a dependency

Controllers receive `…Deps` objects (the good case). Domain code also kept about 18 module-level lazy caches, several
of which invalidate by comparing a remembered size, and takes some services through global setters
(`setGeoMapDataFetcher`, the invariant sink).

**One way:** services arrive as a parameter or port, constructed only in `main.ts`. Pure derived lookups use one
`memoize once` helper instead of a `let` and a null check each.

**Done (#2358):** the derived lookups use `once` / `oncePerSize` (`src/kernel/memoize.ts`). Left: the module-level
setters, and caches that hold images or per-round state, which are not build-once values.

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
