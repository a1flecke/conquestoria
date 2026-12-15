---
paths:
  - "src/ai/**"
  - "src/core/**"
  - "tests/simulation/**"
---

# AI Simulation Rules

When production changes affect a force demand, verify a live queue choice with a fundable unit at the
relevant era. Include the roster after an older unit becomes obsolete. Check that a substitute can fill
the intended role. A newly enqueued head, a funded replacement and a purchase each satisfy at most
one residual demand. An unfunded head or a queue tail is still a plan. For production
efficiency comparisons, measure `forfeitedStored / produced` from production-disposition events.
Stored losses are separate from the current turn's output accounting. Use identical campaign settings
on both revisions and compare workers, defenses, expansion, research, treasury and idle streaks.
Break down losses by item and campaign phase to catch shifts from one kind of loss to another.

AI tactical evaluators (`src/ai/ai-tactics.ts`) must never scan raw `state.units` or `state.cities` for enemy threats or targets without checking the actor's fog-of-war visibility and concealment (`getObservedUnitForViewer` / `getObservedAirStrikeUnit` / `getVisibility === 'visible'`, #1830). Pinned by `tests/ai/ai-tactics.test.ts`.

## The long-horizon campaign suite (`yarn test:ai-long`, #1005)

`tests/simulation/ai-playability.test.ts` covers 30 turns (60 with `AI_SIM_EXTENDED=1`); `yarn test:ai-long` runs
250–500-turn deterministic campaigns across every tier, personality, map size, solo and hot seat. It is **explicit-run
only**: `vite.config.ts` excludes `tests/simulation/long-horizon/**`, and `tests/scripts/ai-long-horizon-isolation.test.ts`
fails if it ever reaches `yarn test`, `test:regular`, `test:intensive-simulations`, `verify:push`, the hooks, the build or
CI. Never loosen that guard. Running, reading and extending the suite: `.claude/rules/ai-long-horizon-suite.md`.

### When to run it

**`yarn verify:impact` decides what is required, not this section.** It requires the suite only when you change the
suite or its wrapper (`tests/simulation/long-horizon/**`, `scripts/run-ai-long-horizon.sh`). For `src/ai/**` it lists
the suite as an **optional diagnostic**, never a merge gate: reach for it after a change that materially affects AI
planning, production, diplomacy or movement, pathfinding, combat decisions, the economy, victory pursuit or turn
orchestration. Skip it for docs, assets, CSS, copy and unrelated test refactors. The matrix takes well over an hour;
run it in pieces when one invocation cannot finish (see the suite rule).

## AI expansion (#1064)

Expansion is a real strategic-plan objective, not an administrative side-channel.

- `objectiveCandidates()` (`src/ai/ai-prepared-turn.ts`) emits an `expand` candidate with
  `requiredRoles: { settlement: 1 }` and a `region` target. With no settler the candidate
  is ineligible but still reports `settlement` via `missingRoles`, which becomes an
  `objective-readiness` demand and makes the settler buildable. With a settler it becomes
  a plan, the settler is assigned to it, and `ai-tactics.ts` walks it to the anchor.
- **Exactly one** expand candidate is emitted per turn. `assertLegalChoices` in
  `tests/simulation/ai-playability-fixture.ts` hard-throws above 12 trace candidates, so
  this bound is structural, not a tuning choice. The shortlist inside
  `getKnownExpansionSites` exists only so an unreachable best site falls back to a
  reachable one.
- **Belief vs legality.** `src/ai/ai-expansion-sites.ts` answers "as far as this civ
  knows, could a city stand here?" and must never import `GameState` — it receives an
  already-fog-bounded map, so information safety is structural rather than a convention.
  Legality is validated at execution time by `canFoundCityAt` and `foundCityInState`. The
  belief layer imports `isCityCenterTerrain`, `MIN_CITY_CENTER_DISTANCE` and the
  wrap-aware `cityDistance` from `city-territory-system.ts` so the two can differ only in
  which cities the civ knows about. `knownCityPositions` in `ai-prepared-turn.ts` MUST
  include **both** `perception.ownCities` and `perception.knownCities` — the latter is
  built only from *other* civs' cities, never the actor's own, and omitting the former
  let a site win one tile from the civ's own capital, permanently freezing the settler.
- **Site enumeration is radius-bounded** (`EXPANSION_SEARCH_RADIUS`). An unbounded scan is
  `O(known tiles x known cities)` per civ per round.
- **The idle-unit auto-explore loop is load-bearing.** City vision (radius 2) and matured territory (radius 3) never
  reach `MIN_CITY_CENTER_DISTANCE` (4), so without `getIdleExplorerUnitIds` (`ai-exploration.ts`, reusing the player's
  `chooseAutoExploreMove`/`applyAutoExploreOrder`) a civ at peace with no visible rival never finds a legal site. It
  must **exclude a unit already auto-exploring**: the `standing-orders` round phase has already moved that unit this
  round, and picking it up again moves it twice.
- **The incremental-demand rule.** Any demand meaning "one more of role R, up to a cap"
  goes through `incrementalDemandSeed`: `desired = min(owned + 1, cap)`,
  `assigned = owned`, so `missing` is structurally 0 or 1. Never hand-roll this — the bug
  it replaces (`desired: 1, assigned: 0` re-seeded every turn) produced one unit per turn
  forever. Priorities: defense 500-1000 > observed threats 180 > objective-readiness and
  settlement 90 > home guard 60 > worker infrastructure 40.
- **Home guard (#1704).** At peace, one land combat unit per city up to `HOME_GUARD_SOFT_CAP`, one at a time
  (`HOME_GUARD_SOURCE_ID`); a floor, not an addition, so it is not seeded while a plan or threat is already short a
  frontline unit. Difficulty-invariant. `planHomeGuardStations` (`ai-home-guard.ts`, pure, own units and cities only)
  stations the nearest free unit in each empty city via the `journey` standing order; **one unit always stays free**
  (`HOME_GUARD_ROAMERS`) because exploration is load-bearing, so the demand is cities + 1.
- **Journeys go only as far as the civ can see (#1934).** `ai-standing-journeys.ts` is the only AI writer of the
  `journey` order (pinned by its test); scouts, home guards and side settlers walk the part of their believed route in
  sight (`lastStepInSight`) and plan again from its end. A way that closed out of sight was refused every round.
- **A crisis response is a plan only if it can be staffed (#1704 B7).** `crisisDispatchPlanCandidates` emits a `repel`
  candidate only when the civ owns a unit with the needed role (`naval-combat` for a pirate fleet, `frontline` for a
  stampede); otherwise it seeds a one-unit `crisis-response-readiness` demand.
- **Land pathfinder scouts (#1866).** Leashed exploration never met distant civs, and an AI never weighs war against a
  civ it has not met. A civ with no scout owned or queued, a trainable one (`isLandPathfinderHull`) and a land frontier
  on its own known map (`findLandFrontier`) seeds one `recon` demand (`LAND_RECONNAISSANCE_SOURCE_ID`, priority 45),
  only from a free queue and not while a reachable crisis needs production. The scout explores unleashed; a frontier
  beyond auto-explore's search gets a `journey` (`pathfinderJourneys`). Difficulty-invariant.
- `expansionDrive` gates *whether* a civ expands in exactly one place —
  `getExpansionCitySoftCap`, a 2-to-6 city soft cap on new settling (not on empire size;
  conquest is unaffected). Everywhere else it only weights *how much*. At the cap a settler the civ already owns still
  gets a side-settlement site, never an expand objective, so no settler demand (#1934).
- **A site behind a held tile waits (#1934).** `getKnownExpansionSites` skips a site the civ reaches over known land only
  through a tile where it sees another civ's unit (`visibleForeignUnitKeys`); it returns once the unit moves.
- `weightProductionRoles`'s `settlement` term is live as of #1064. It was dead before.
- **Difficulty invariance.** Challenge profiles tune scores and timing
  (`maxPrimaryForce`, `mobilizationRounds`), never expansion legality or site selection.

What #1064 left reachable, and the runtime history: `docs/rules-rationale/ai-simulation.md`.
