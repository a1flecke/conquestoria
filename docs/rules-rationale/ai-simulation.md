# AI simulation: history and measurements

Moved out of `.claude/rules/ai-simulation.md` (#2005). A snapshot.

## Nine campaigns became four, and the ratchet went (#2313)

Until 2026-12-28 the suite was nine campaigns, and a register (`known-campaign-gaps.ts`) listed every behaviour finding
that was accepted: a new finding failed the run, and so did a listed one that no longer happened. Each finding came from
one civ in one seed, so an unrelated change to the AI often moved it. The register was edited many times to follow
chance, and the full run took hours. The suite now fails only when the game is broken. AI quality is measured over many
seeds by the arenas and the paired-seeds comparison. `lh-standard-small`, `lh-veteran-medium`, `lh-standard-medium`,
`lh-veteran-small`, `lh-hotseat-medium` and `lh-late-era-medium` left the suite (the last two became
`lh-late-era-hotseat`); three of them are still played by the paired-seeds comparison. What is no longer covered:
an early start on a medium map, Standard on a small map, and Veteran on small and medium maps. Only `lh-late-era-medium`
used `intercept`, so the long campaigns do not require it until #2596. The names below are from before.

## Long-horizon runtime (#1126, #1454)

**Runtime (updated by #1126, supersedes this section's old "~20 minutes"
claim, which was stale since #1094):** the matrix's per-scenario wall-clock is
then kept in `campaign-scenarios.ts`'s header and row comments. `lh-veteran-large` remains the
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
The measurements are in `docs/superpowers/specs/2026-09-20-issue-1126-remeasure-design.md`.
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

## What #1064's expansion fix exposed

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

## Units no plan can use (#1934)

A plan demand is met only by assigning a unit, so a unit that can never be assigned leaves the shortage in place and the
civ trains another next round, forever. Four ways this happened, each found by recording the origin and the duty of
every unit in campaigns that went over 6 x cities + 6 units:

- **A closed border in between.** lh-veteran-small's player seat held 23 soldiers with no route to their capture target
  except through a third civ at peace; lh-veteran-large ai-4 went from 57 to 111 units in 20 rounds.
  `restrictLandDemandsToReach` (`ai-demand-reach.ts`) bars the cities that cannot march to a short plan, by the borders
  its travel estimate uses, and `hasServiceableShortage` keeps a shortage nobody can serve from standing in for a guard.
- **One transport slot.** Cargo waiting for space raised the transport demand, but the plan had one slot, so the ship
  it ordered was never assigned: eleven in 22 rounds. `commissionSpareTransport` (`ai-unit-assignment.ts`) takes a free one.
- **Missionaries sent by city id.** All of a civ's missionaries chose the eligible city with the lowest id. Unreachable,
  they stood idle for good; reachable, they crossed the map past nearer ones. `ai-missionaries.ts` takes the nearest it has
  a route to, and production stops at the number of cities left to convert.
- **Captured missionaries** (115 in lh-veteran-large) piled up for the same reason, and go to work the same way.

The surplus had been hiding a second bug. The home guard counted every soldier the civ owned, so at war the ones out on a
capture passed for guards, and with no surplus left standing in the cities, more city-rounds went undefended
(8.9 to 10.8 per 100). `homeGuardUnits` (`ai-demand-seeds.ts`) leaves out, at war with a major civ, every soldier the
primary plan holds for anything but defence. The one-at-a-time request and `HOME_GUARD_SOFT_CAP` are unchanged.

Not addressed: allied city-states give a warrior or scout every few rounds without end, and the AI never moves a Great
General, so one that is not beside a fight never spends its commands and never retires.

## Needs only research can answer (#1934)

A plan short of a unit asks production for it. When no technology the civ knows provides such a unit, production has
nothing to offer and says nothing, and research is the only system that can help. It did not. Over five campaigns (5,004
civ-rounds), 2,626 unmet demands stood on a missing technology, against 175 on a resource and 124 on a route. Two cheap
technologies, one step away, explained all of them: Foraging (19 science, for the expedition) in 2,203, for up to 165
rounds in a row, and Archery in 423.

Research ranks its targets by a cheap value, keeps 24 and only then scores them against what plans need. Foraging was cut
from 309 of 309 choices made while a plan waited for an expedition, Archery from 86 of 95. Unrest relief (#919) and
science starvation (#1127) had met the same cut and each got its own bonus on both sides of it. `techBlockedRoles`
(`ai-blocked-needs.ts`) names the needs only research can answer, and `needBonuses` (`ai-research.ts`) is now the one place
all three enter the shortlist value and the score, so a new kind of need cannot be added to one and forgotten in the other.

Lifting the cut alone would not have been enough: Foraging would have won 27 of the 309. The score counted one more unit
for the role, whether or not the civ could already train one.

Paired seeds (29, one left out for a crash both revisions have) show no scorecard measure that changed for certain. AI
captures fell from 3.3 to 1.8 a game, a hint. Listed city by city in the six games that differed most, 56 changes of
hands became 24, while the cities that stayed conquered went from 12 to 14: cities went back and forth less, and lasting
conquest did not fall. Asking for siege units instead of any ranged unit in a stalled assault did not bring the captures
back (24 of 29 games unchanged) and was dropped.
