---
paths:
  - "src/engine/ai/**"
  - "src/kernel/**"
  - "src/domain/**"
  - "src/systems/**"
  - "src/core/**"
  - "src/engine/**"
  - "tests/helpers/shortlist-cut-boundaries.ts"
---

# Bounded Searches: Rank What Can Be Done First (#1922)

A shortlist bounds the work a costly test (a path search, a route, a staffing check) may cost. Cut the ranked list
first and test afterwards, and you bound the candidates instead: when the best few all fail, a feasible one further
down is never looked at, and the caller sees "nothing to do".

Babylon (lh-late-era-medium) kept its three best-scoring expansion sites, then dropped every one it could not reach.
All three lay across water, so it formed no expansion plan, trained no settler and stayed at two cities for the whole
campaign beside dozens of reachable sites. The same shape hid merchant ships from pirates behind the 24 nearest land
units, a reachable port behind three nearer ports on another sea, a reachable camp behind a nearer island camp, and
reachable targets behind eight nearer ones across water in the objective shortlist.

## Rules

- **Test feasibility before the cut.** Filter, then `slice(0, n)`; never `slice(0, n)` and then `filter`, `find`,
  `some`, `every`, `flatMap`, or a loop that skips.
- **When the test is too costly to run on everything, rank by a cheap proxy of it first**, so the cut keeps what can
  be done: same landmass (`regionKey`) before across water (`getKnownExpansionSites`, `campClearingCandidate`, the
  objective shortlist in `resolveObjectiveTravelCandidates`), landings joined to the target over known land first
  (#1866), the ship's own sea first.
- **Or spend the budget on checks, not candidates:** `takeFeasible(ranked, { want, maxChecks, isFeasible })`
  (`src/engine/ai/ai-feasible-shortlist.ts`) returns the first `want` feasible items in rank order.
- **Pick-the-best-then-check is the same bug with n = 1.** When the best item can fail its test, try the next
  (`chooseWarScoutTarget` tries each known city of the rival, nearest first).
- **Nearest means nearest it can get to (#1934).** For ships use `nearestSeaTarget` (`src/engine/ai/ai-known-sea.ts`), for the
  start or end of a march `nearestOnLandmass` (`src/engine/ai/ai-nearest-on-landmass.ts`), otherwise `takeFeasible` over routes.
  Straight line alone froze spies, relief fleets, escorts, retreats and whole war plans beside a strait.

## Enforcement

`tests/engine/ai/shortlist-cut-boundary.test.ts` parses `src/engine/ai`, `src/systems`, `src/core` and `src/engine` and fails on a front cut
(`.slice(0, n)`) that is searched afterwards, in the same chain or through the variable it initialises
(`tests/helpers/shortlist-cut-boundaries.ts`). A cut whose later test is not about feasibility (membership in the
first two, a per-turn trial budget over candidates already ranked feasible first) carries
`// shortlist-cut: <reason>` within three lines above it and is counted in `EXPECTED_SHORTLIST_CUT_MARKERS`, so a
new one is a deliberate, reviewed edit. A cut in one function filtered in another is out of the guard's reach: rank
by feasibility inside the function that cuts.

The same test file fails on a list sorted by straight-line distance in `src/engine/ai` whose first item is taken. Where straight
line is the right measure, mark it `// straight-line: <reason>` and count it in `EXPECTED_STRAIGHT_LINE_MARKERS`.

`conquestoria/ai-shift-left` (`scripts/lint/ai-shift-left.mjs`, #2302) covers the other shapes in `src/engine/ai` and the
non-major actor systems (barbarians, pirates, beasts, city-states, rebels, stampedes): a distance sort or `reduce`,
`Math.min` over distances and a best-so-far loop each need the same `// straight-line: <reason>`. It also refuses, in a
function that takes a perception view, a scan of `state.units`/`cities`/`barbarianCamps`/`map.tiles`; and in `src/engine/ai`, a
`structuredClone` of the whole state (the round scheduler marks its one with `// scheduler-snapshot: <reason>`) or a
`getCivAvailableResources`/`calculateMaintenance` call per candidate. Fixtures: `tests/hooks/source-lint-rules.mjs`.
