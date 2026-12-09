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

`tests/simulation/ai-playability.test.ts` verifies the AI over 30 turns by
default (60 with `AI_SIM_EXTENDED=1`). Whole classes of failure — expansion
stalls, economic death spirals, unwinnable stalemates, a plan that wedges for
100 turns — only appear well past turn 60. `yarn test:ai-long` runs 250–500 turn
deterministic campaigns across every challenge tier, every AI personality,
small/medium/large maps, solo and hot seat, and an early- and a late-era start,
with the full per-round invariant battery on.

It is **explicit-run only**. `tests/simulation/long-horizon/**` is excluded from
`vite.config.ts` unconditionally; only `vitest.long-horizon.config.ts` (driven by
`scripts/run-ai-long-horizon.sh`) re-includes it. It is **not** in `yarn test`,
`test:regular`, `test:intensive-simulations`, `verify:push`, the pre-push hooks, the production
build, or CI, and must never be — `tests/scripts/ai-long-horizon-isolation.test.ts`
fails in the ordinary suite if that ever changes. Do not "fix" that guard by
loosening it.

### When to run it

**What is required is decided by `yarn verify:impact`, not by this section.**
`scripts/data/verification-impact.json` requires the long-horizon suite only
when you change the suite itself or its wrapper
(`tests/simulation/long-horizon/**`, `scripts/run-ai-long-horizon.sh`). For
everything below it is an **optional diagnostic** (`verify:impact` lists it
separately, as "Optional diagnostics", for `src/ai/**` changes): useful
campaign-level evidence, never a merge gate, and independent of the separately
owned long-horizon runtime target (#1125). Reach for it when a change
materially affects:

- AI strategic planning, production, diplomacy, or movement
- pathfinding or the movement-cost model
- combat decision-making
- the economy (yields, maintenance, unrest, growth)
- victory pursuit / turn orchestration
- any large simulation system whose behaviour compounds over a campaign

**Skip it** for docs-only changes, asset-only changes, isolated CSS, trivial
copy, or test-only refactors unrelated to the simulation. It is a deliberate
extra check for substantial AI/gameplay work, not a universal gate.

**Runtime (updated by #1126, supersedes this section's old "~20 minutes"
claim, which was stale since #1094):** the matrix's per-scenario wall-clock is
documented in `campaign-scenarios.ts`'s own header and row comments — read
those for the current numbers rather than this file, which does not duplicate
them to avoid a second place to go stale. `lh-veteran-large` remains the
matrix's worst case; the matrix's historical ≤25-minute-sequential intent
**is still not met**, but as of #1126's re-measurement the remaining cost is
now fully attributed: `calculateCityYields`/production-and-research-scoring
work grows super-linearly with round count (not entity count — city/unit
counts stay nearly flat across the same window) because the number of idle
cities re-scored from scratch every round genuinely grows as a campaign
progresses, ramping up roughly 14x before plateauing around round 100-125 of
a 150-round sample. This is the already-tracked `production-idle`/`gold-hoard`
gameplay gap (**#1094** — civs exhausting buildable content or hitting their
expansion soft cap, not a redundant computation) — **#1126 is closed as fully
attributed, not as fixed**; #1094 owns any future gameplay-side improvement.
Run the full matrix expecting up to roughly 60-90 minutes wall-clock on a
comparable machine, more under heavy concurrent-agent host contention (a
documented condition on this project's usual dev host — see
`.claude/rules/hooks-and-tooling.md`'s "#608" section).
`scripts/run-ai-long-horizon.sh`'s outer wrapper is sized accordingly.

**Measured 2026-10-13 (#1454, main a990bc08, 10-core Apple Silicon host with otherwise light load): that
expectation no longer holds.** Seven scenarios took 66 minutes (veteran-medium alone 30), and `lh-veteran-large`
took **108 minutes** — over `SCENARIO_TIMEOUT_MS` (80 minutes), so Vitest reported the test as timed out after the
campaign had finished and written its artifact — while the single full invocation hit the wrapper's 8400 s cap
(exit 124) with two scenarios unstarted. Running the pieces separately (`yarn test:ai-long -t lh-veteran-large`, then
`-t "lh-hotseat-medium|lh-late-era-medium"`) completes everything; the other two took 2.5 and 11.7 minutes. Resizing
`SCENARIO_TIMEOUT_MS` / the wrapper cap belongs to the long-horizon runtime work (#1125), not to the register.

### Reading the output

Each scenario writes two files under the gitignored `.verification/` tree:

- `.verification/ai-long-horizon/<seed>.json` — **deterministic**: scenario
  config, the analysis report (`summary`, `perCiv`, `findings`, `observations`),
  and a decimated sample series. Sorted keys, no wall-clock value, no date, no
  path. Same seed ⇒ byte-identical file, so a real behaviour change shows up as a
  diff. Commit-to-commit comparison of this file is the point.
- `.verification/ai-long-horizon/<seed>.timings.json` — machine-specific
  (`roundDurationsMs`, `elapsedMs`, node version, cpu count). **Never asserted
  on.** For local human investigation only; #1007 owns real performance budgets.

`findings` are liveness / progress / envelope violations from
`campaign-analysis.ts` — a living AI that never expands, a city idle 12+ rounds,
uninterrupted net treasury growth, a unit count running away while the empire never
grows, a wedged plan, a stagnant war, an eliminated civ regaining entities.
Thresholds are in `DEFAULT_CAMPAIGN_ANALYSIS_CONFIG`, each measured against
`main` and given headroom; a detector that would need a different threshold per
challenge tier is a wrong detector — fix the detector.

When investigating a treasury streak, compare actual spending with legal opportunities in
the same rounds on both revisions. Record why a purchase was skipped, including a funded
build that would finish that turn using production. The balance can grow during a round
that includes a purchase.

### The AI Quality Scorecard (#1934)

Each deterministic artifact also carries `scorecard` (`tests/simulation/ai-quality-scorecard.ts`): measured AI
decision mistakes per 100 opportunities in nine categories (idle settler, idle city, undefended city at war, gold
hoard, research stall, unit excess, losing attack, plan stuck, weak civ ignored), plus campaign outcomes beside them.
Each category has its own denominator, so an AI cannot score better by doing less. `mistakeIndex` is the sum of the
category rates. Roll the matrix up with
`CAMPAIGN_SCORECARD_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run --config vitest.long-horizon.config.ts tests/simulation/long-horizon/campaign-scorecard-summary.test.ts`,
which writes `.verification/ai-long-horizon/scorecard-summary.json` (matrix, per challenge tier, per scenario).

It is a diagnostic, never a gate or a ratchet input. #1934's "5x better decisions" compares `matrix.mistakeIndex`
against the Phase 0 baseline recorded on that issue; compare only cards built with the same
`DEFAULT_SCORECARD_CONFIG`. Explorer is meant to stay gentle, so read `byChallenge` rather than expecting every tier
to fall alike.

### Campaign wall-clock (#1934)

Each `<seed>.timings.json` also records, per round, the game round alone (`gameRoundDurationsMs`, the
`runCompletedRound` call), and inside it the major civilizations' AI (`majorAIDurationsMs`) and the world turn
(`worldDurationsMs`). `roundDurationsMs` stays the whole fixture round, harness checks included, so their difference is
what the harness itself costs. Roll the matrix up with
`CAMPAIGN_TIMINGS_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run --config vitest.long-horizon.config.ts tests/simulation/long-horizon/campaign-timings-summary.test.ts`,
which writes `.verification/ai-long-horizon/timings-summary.json` (median, p95, max and total per span, per scenario
and pooled over the matrix). #1934's "2x faster" compares `matrix.majorAI.median` with the Phase 0 baseline on that
issue. Wall-clock is never asserted on; compare only runs on the same host with nothing else running. A partial
matrix still summarizes and lists the scenarios it lacks in `missing`; compare two summaries only over the same set.

**CI test time.** #1934's "halve AI test time" is measured from CI's own shard evidence, not a local run.
Download at least three main runs (`gh run download <id> -p 'test-suite-shard-*-evidence' -D <dir>/<id>`), then
`CI_TEST_TIMES_DIR=<dir> ./scripts/run-with-mise.sh yarn vitest run tests/scripts/ci-test-times.test.ts` writes
`.verification/ci-test-times.json`: the critical path (each run's slowest shard, median over runs), every file's
median time, and the share spent in files that drive an AI or world round (`createAIRoundClassifier`, which follows
test helpers so a campaign test that reaches the AI through a fixture counts).

### The arena (#1934)

The scorecard grades an AI against itself; the arena makes two AIs play each other. Each arena game is an
ordinary AI campaign (`runAICampaign`, every seat played by the AI) in which the round scheduler's planner and turn
executor are chosen per civilization (`majorRoundOptions`, used by nothing else): two civs play the current tree, two
play a frozen earlier tree. Every seed is played twice with the seats swapped. The winner of a game is the side with
more cities, then population, then completed techs; `currentWinRate` (wins plus half the draws) is #1934's "wins at
least 80%" measure. The frozen tree is a whole `src/` extracted by `scripts/prepare-arena-baseline.sh <ref>` into
`.verification/arena-baseline/`; `vitest.arena.config.ts` resolves `@/` per tree, so frozen modules only load frozen
modules and the two AIs share nothing but the plain-data state.

```sh
./scripts/prepare-arena-baseline.sh <ref>
./scripts/run-with-mise.sh yarn test:arena
```

It writes `.verification/arena/report.json` (deterministic). Explicit-run only, like the long-horizon suite:
`vite.config.ts` excludes `tests/simulation/arena/**` and `tests/scripts/arena-isolation.test.ts` keeps it out of every
default path. The round shell (intel refresh, network intents, propagandists, General commands, plan revalidation) and
the world run current code for both sides; a frozen tree whose plan or state shape current code cannot read fails
loudly. Two controls guard the harness itself: routing every civ through the dispatcher with the current AI must
equal a plain campaign, and a frozen copy of the current tree must mirror itself exactly in every seat-swapped pair
(run once with `prepare-arena-baseline.sh HEAD` on a clean tree).

### The known-gap ratchet

`tests/simulation/long-horizon/known-campaign-gaps.ts` is a **two-way ratchet**,
enforced by `campaign-matrix.test.ts`:

1. A finding with **no** `KNOWN_CAMPAIGN_GAPS` entry fails the run. A new stall
   can never land silently — either fix it, or add an entry citing a focused
   follow-up issue.
2. A declared gap that **no longer reproduces** in any of its scenarios also
   fails the run, telling you to delete the entry. The register can never go
   stale.

Since #1407 (ratchet v2) an entry may be **scoped**: `accepted: [{ scenario, civId?, maxRounds? }]`
covers a finding only for that scenario, that civ and a streak within `maxRounds`; a different civ is
reported `new-civ`, a longer streak `worsened`, and each occurrence that stops reproducing is stale
on its own (`staleOccurrences`). `scenarios: 'any'` needs a written `wildcardRationale`
(`findInvalidGapRegistrations`, checked in `afterAll`). Prefer scoped entries; widen a budget only with
a matrix run attached to the PR, never to make a run pass.

After a filtered run, compare its findings with clean main and the scoped registry entries
for the scenario. The filtered test checks campaign invariants and skips the matrix ratchet.

When you fix an AI bug the suite was tracking, delete its register entry in the
same change. When the suite finds something new, do **not** loosen a detector or
widen a threshold to hide it — add a register entry and file the follow-up.

**Registry integrity is checked cheaply and offline (#1454).** The ratchet above needs a multi-hour run, so
on its own it cannot notice an entry whose owner issue was closed (the register once accepted three findings
against #1413/#1113/#1127 long after they closed, none of which still reproduced). `findRegistryIntegrityProblems`
(`known-campaign-gaps.ts`), run in the ordinary suite by `tests/scripts/known-campaign-gap-registry.test.ts`
(about a second, no GitHub access), rejects:

- an owner that is **closed** in `tests/simulation/long-horizon/known-gap-owners.json` (a committed snapshot of
  each owner's GitHub state) unless the entry carries a written `ownerClosedRationale`; an owner missing from the
  snapshot; a snapshot row nothing uses;
- over-broad or malformed registrations: an entry without `accepted`, an occurrence with no `civId` or no
  `maxRounds`, a `maxRounds` larger than the scenario's rounds (it can never bind), a scenario not in the matrix, a
  malformed `#N`, an unexplained `why`, a duplicate.

The snapshot is refreshed with `./scripts/dev.sh known-gap-owners-refresh` after any `issue:` change and verified
live with `./scripts/dev.sh known-gap-owners`; `run-ai-long-horizon.sh` runs that live check first so a closed owner
fails in seconds instead of after the run (exit 3, GitHub unreachable, only warns). The offline snapshot cannot see
an owner close later, so the closing side is guarded too: `./scripts/pr-body.sh check` (run by `create`) refuses a
PR body that closes an issue the branch's register still names as an owner (#1784's entry outlived its fix that way).

When the whole matrix cannot finish inside one invocation (see Runtime), the in-test ratchet never fires because it
requires every scenario in one vitest run. Run the scenarios in pieces (`yarn test:ai-long -t <seed>`), then evaluate
the ratchet from the saved deterministic artifacts:

```sh
CAMPAIGN_RATCHET_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run --config vitest.long-horizon.config.ts tests/simulation/long-horizon/campaign-artifact-ratchet.test.ts
```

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
- **No passive knowledge source ever reaches `MIN_CITY_CENTER_DISTANCE`.** City vision is
  a fixed radius 2 (`updateVisibility`, `fog-of-war.ts`); culture-matured territory caps
  at radius 3 (`getCulturalTerritoryRadius`); both are permanently short of the legal
  floor of 4. An idle-unit administrative auto-explore loop in `basic-ai.ts`
  (`getIdleExplorerUnitIds` in `ai-exploration.ts`, reusing the player-facing
  `chooseAutoExploreMove`/`applyAutoExploreOrder`) is therefore load-bearing, not
  optional — without it, no civ that starts at peace with no visible rival can ever
  discover a legal expand site, for the entire game.
- **`getIdleExplorerUnitIds` must exclude a unit already auto-exploring.**
  The per-civ `standing-orders` step of `processTurn` (`src/core/round-phases/per-civ/standing-orders.ts`, the same generic mechanism the player's own
  auto-explore button drives) already re-issues that unit's move every round with
  freshly-reset movement, *before* the AI round scheduler ever calls into `basic-ai.ts`.
  Since that move often does not consume the unit's full movement budget, a still-idle
  already-exploring unit picked up again here gets moved a second time in the same round —
  this administrative loop only ever *initiates* exploration for a unit that isn't
  auto-exploring yet.
- **The incremental-demand rule.** Any demand meaning "one more of role R, up to a cap"
  goes through `incrementalDemandSeed`: `desired = min(owned + 1, cap)`,
  `assigned = owned`, so `missing` is structurally 0 or 1. Never hand-roll this — the bug
  it replaces (`desired: 1, assigned: 0` re-seeded every turn) produced one unit per turn
  forever. Priorities: defense 500-1000 > observed threats 180 > objective-readiness and
  settlement 90 > home guard 60 > worker infrastructure 40.
- **Home guard (#1704).** A civ at peace asks for one land combat unit per city, up to
  `HOME_GUARD_SOFT_CAP` (6), one at a time (`HOME_GUARD_SOURCE_ID`). It is a floor, not an
  addition: while a plan or threat is already short a frontline unit the home guard is not
  seeded, so one shortage never orders two units. Before it an unthreatened AI kept only its
  starting warrior. Difficulty-invariant.
- **A crisis response is a plan only if it can be staffed (#1704 B7).** `crisisDispatchPlanCandidates`
  emits a `repel` candidate for a pirate fleet (needs `naval-combat`) or a stampede (needs
  `frontline`) only when the civ owns a unit with that role. Otherwise the role is reported as
  unstaffed and seeded as a `crisis-response-readiness` demand (one unit). Before it, a civ with no
  navy held an unassignable `repel` as its primary plan for 40+ rounds, displacing the capture or
  expand plan it had actually chosen.
- **Stationing the home guard (#1704 A2).** `planHomeGuardStations` (`src/ai/ai-home-guard.ts`,
  pure, own units and cities only) gives each city without a unit in it the nearest free land
  combat unit; `basic-ai.ts` sends it with the existing `journey` standing order and keeps
  stationed units out of the administrative explore loop. Before it every idle combat unit
  auto-explored forever and most AI cities stood empty. **One unit always stays free**
  (`HOME_GUARD_ROAMERS`): exploration is load-bearing for expansion (above), and stationing a
  civ's only soldier halved its city count by turn 50. The demand is therefore cities + 1.
- `expansionDrive` gates *whether* a civ expands in exactly one place —
  `getExpansionCitySoftCap`, a 2-to-6 city soft cap on new settling (not on empire size;
  conquest is unaffected). Everywhere else it only weights *how much*.
- `weightProductionRoles`'s `settlement` term is live as of #1064. It was dead before.
- **Difficulty invariance.** Challenge profiles tune scores and timing
  (`maxPrimaryForce`, `mobilizationRounds`), never expansion legality or site selection.

**#1064 fixes expansion for every civ that forms a plan, not universally.** Before this
MR every AI civ was permanently stuck at one city, so no AI civ ever reached a multi-city
economy or a high tech count within a fixed-round campaign, and no scenario ever ran long
enough post-expansion to exercise a save/reload boundary against a contested border. Once
expansion actually works, several *pre-existing* gaps become reachable for the first time
— none caused by, or fixable within, #1064 — see `known-campaign-gaps.ts`'s file header
for the full detail on each:

- **`expansion-frozen` still reproduces in `lh-late-era-medium`** for civs that form zero
  strategic plans across the whole 250-round campaign — believed to share
  `unit-count-runaway`'s already-tracked, not-yet-triaged root cause (#1066): #1064's
  exploration loop feeds the belief layer once a plan exists, it cannot make
  `prepareMajorCivStrategicPlan` itself produce one.
- **(Historical; superseded by the #1407 full-matrix re-measurement, see `known-campaign-gaps.ts`: `production-idle` now reproduces only in `lh-late-era-medium` ai-1, `gold-hoard` in four scoped civ occurrences.)** `production-idle`/`gold-hoard` reproduced on every medium/large-map scenario (never
  on the three small-map scenarios) — the "residual idle" contingency #1064's own design
  doc anticipated (§2.20): a civ that expansion now genuinely works for eventually reaches
  its soft cap or exhausts buildable content on a bigger map. See #1094.
- **#1092 (fixed)** — a load-time territory recompute bug that froze contested border
  tiles to their previous owner across a save/reload instead of matching live play, only
  reachable once AI civs have contested, closely-packed borders. See
  `.claude/rules/save-compatibility.md`'s "Load-time territory recompute must match live
  attrition" for the fix.
- **#1093** (`tech-frozen`, registered in `known-campaign-gaps.ts`) — a civ with techs
  objectively available completes none for 135+ rounds in `lh-late-era-medium`, once
  expansion lets it reach a far higher tech count within the scenario's fixed round budget
  than was ever reachable before. A separate, pre-existing stall in `ai-research.ts`
  untouched by any #1064 change.

### Adding a scenario

Append a row to `LONG_HORIZON_SCENARIOS` in `campaign-scenarios.ts` (fixed seed,
challenge, map size, human/AI counts, turn cap, personality set). The
matrix's historical ~25-minute-sequential intent is not currently met (see the
"Runtime" note above — #1094's idle-city gameplay gap is the attributed
cause); do not make it *worse* by adding an expensive new scenario without a
genuine coverage justification. Put the measured
wall-clock in the row comment and size `SCENARIO_TIMEOUT_MS` off the slowest
row × 3, per `.claude/rules/hooks-and-tooling.md` — and re-check
`scripts/run-ai-long-horizon.sh`'s own outer wrapper is still larger than the
resulting `SCENARIO_TIMEOUT_MS` (#1125 found these can silently drift out of
sync).

**Coverage floor and observer seats (#1866).** Every row has a `minRounds`, and the matrix fails a campaign that
ends before it (an AI victory, or solo defeat of the human seat): a scenario exists to cover a span of play, and one
that ends early stops covering it without any finding. When the AIs conquer an idle human seat, hand the seat to the
AI with `aiPlaysHumanSeats` (the seat is played like any AI civ, so solo defeat never fires) rather than lowering
`minRounds`; `lh-veteran-small` deliberately keeps an idle human seat so solo defeat stays exercised. A lower
`minRounds` needs a written reason in the row comment.

**Playing on after a win (#1934).** A Legacy or Science victory leaves the other AIs standing, so every matrix
campaign plays on past it (`playOnAfterVictory`, set in `toCampaignOptions`): `clearPlayOnVictory` records the first
win in `termination.playedOnAfterVictory` and clears the game-over fields, and the campaign runs to its turn cap.
Domination and solo defeat stay final. Like the observer seat, rounds after the win are a state players never reach
(the game has no play-on mode); the point is that a scenario keeps covering its span. Before it, #1125's Legacy wins
cut `lh-standard-medium` to 317 of 400 rounds and `lh-late-era-medium` to 116 of 250. When the AI plays the human
seat and the civ in `currentPlayer` is conquered, `withLivingObserverSeat` moves the chair to the first living civ,
since no real game reaches an eliminated `currentPlayer`.

### Determinism

Every scenario must be reproducible from its seed and its deterministic artifact
byte-identical across two runs on the same commit — `campaign-continuity.test.ts`
asserts exactly that, plus save/reload continuity. The observer callback receives
**plain data only, never `GameState`**, so the analysis layer is structurally
unable to perturb the simulation and the artifact cannot pick up a live object
reference. Keep it that way: never pass `state` into `observe`.
