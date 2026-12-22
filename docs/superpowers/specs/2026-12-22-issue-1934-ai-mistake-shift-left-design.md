# Finding computer-player mistakes earlier (#1934)

Status: approved 2026-12-22. Measurements are from 2026-12-22 on main `70b82fbf8`, except where a commit is named.

## Why

Most computer-player mistakes surface in the long-horizon matrix. It takes 65 minutes, is optional for AI changes, and
says that something went wrong but not what caused it. We want the common kinds to fail on the pull request that adds
them, and the rest to arrive with their cause attached.

## Goals

- A unit order that ignores what the civ already owns fails on the PR, naming the order.
- When a long campaign goes wrong, its output says which order produced each unit.
- No added wait on any PR, and no net increase in total test time.

## Non-goals

- Fixing oversized armies. Another session owns that.
- Catching slow growth late in a game. That stays with the matrix (see "What this will not catch").
- Turning the mistake score into a merge gate.

## What the experiment showed

The test case was the runaway fixed in #2221: `ai-2` in `lh-standard-medium` grew from 10 units to 179 at five cities.
Probes ran on the commit before the fix (`402582ae2`), the fix (`c3add7e26`) and main.

| Idea | Result |
|---|---|
| Watch for repeated orders in the campaigns CI already plays | **Rejected.** The faulty order first appears at turn 186. CI campaigns stop at round 160. Three of the four were checked before the fix (the fourth could not start on the busy host) and none contained it. |
| Flag an order still unmet after several matching units arrive | **Rejected.** It fired at turns 201 to 222. The plain size limit is crossed at turn 199. |
| **Fill the order, plan again, and require the order to stop** | **Works.** It flags the faulty order at turn 186, the first turn it exists. After the fix, that crisis order is never flagged. |

The third idea on main, giving eight units per order, in seven campaigns to round 160:

- 842 orders checked, 52 flagged (6%).
- 30 of the 52 are the probe's fault. 15 are sea-scouting orders, which need an ocean-going hull and were given a galley.
  15 are spy orders, which count the spy roster, not units on the map.
- 22 are not explained yet: 14 from war and defence plans, 7 `naval-crisis-readiness`, 1 `land-reconnaissance`. Some may
  be real bugs. Others may be units that cannot reach the plan's target.
- One check costs 8 to 30 ms (median per campaign).

Two consequences for the design. The check must know how to fill each kind of order. And the faulty order did not occur
naturally in the CI campaigns, so the check needs small boards built to trigger each order.

## Approaches considered

1. **Late-game campaigns in CI.** Catches the most, costs the most. Not now: the fill-the-order check catches the same
   bug without playing 186 turns.
2. **Checks inside the existing CI campaigns.** Free, but the experiment shows it misses this bug.
3. **Fill-the-order check on built boards, cause records, then a code guard.** Recommended. It replaces the agreed
   starting point (approach 2), which the experiment ruled out.

## Design

Each part is its own PR, in this order.

### 1. Fill-the-order check

- One entry per standing order source: every id in `PLAN_AGNOSTIC_DEMAND_SOURCE_IDS`, plus the city-overflow and
  domination prefixes. An entry has a small board that triggers the order, and a function that fills it correctly (a
  spy through the spy roster, an ocean-going hull for sea scouting).
- The test plans once and requires the order to be present. It then fills the order, plans again, and requires that
  source to ask for nothing.
- A source with no entry fails the test, so a new kind of order cannot skip it. An entry may be deferred only with an
  issue number.
- The same check runs over the 16 saved positions the CI campaigns already produce. Standing orders must pass. Orders
  from war and defence plans are only reported until the 14 flags above are explained.
- **Proof it works:** it must fail with the #2221 fix removed, and with the #1693 city-overflow fix removed.
- Test files only. The `crisis-response-readiness` lead in #1934 (it always counts zero owned units) is not a bug on its
  own board: a prototype showed the order disappears once the civ has one soldier. It still gets an entry, because the
  #2221 bug shows up there.

### 2. Cause records

- `AIForceDemand` gains the shortfall per source, beside the existing `missingByPlanId`. Today orders for the same role
  are merged, and the merged total hides which source is short.
- Long campaigns record, for each new unit, the source that ordered it, or that it was a gift or a capture. The army
  session is doing this today with a throwaway probe of over 100 lines.
- When a campaign check fails, the run saves the game state from the start of that round under `.verification/`, so the
  fix can start from one round instead of a full replay.
- No change to decisions or to saved games. Proof: the existing AI equivalence and determinism tests pass without
  regenerating anything.
- This edits unit-ordering code, so it starts only after the army session's work lands.

### 3. Straight-line distance guard

- A source check like the existing `shortlist-cut` one. It flags code in `src/ai` that picks the nearest option by
  `mapDistance`. A use that is right (aircraft, a range check, a cheap first sort before a real route) carries a
  `// straight-line: <reason>` comment, and the reviewed comments are counted.
- The first run lists every current use. Real bugs become issues or fixes, and are not silenced with a comment.
- **Proof it works:** it must flag the code that #2236 replaced in land withdrawal and scout choice.

### 4. Frozen units: experiment first

Before #2236, a wounded unit stood beside a city for 70 rounds. Test whether "a unit with somewhere to go has not moved
for N rounds" would have caught that by round 160, with few false alarms. Build it only if so.

### Also: #2217

A partial matrix run can currently be reused as proof of a full one. Fix it as a separate small PR, because it weakens
the evidence behind every AI change.

## CI time

- Every PR here reports seconds added and seconds removed. If the total goes up, it does not merge.
- Expected cost of part 1 is a few seconds, estimated from 8 to 30 ms per check plus board setup. Part 3 should cost about
  2 s, like the guard it copies. Part 2 adds no test campaigns.
- Part 1 is paid for by one planning test that finds a path from every map tile and uses only the first (3.5 s in the CI
  profile). For larger savings, look at `world-pressure-fairness` (88 s) and the three graduation campaigns (87 s
  together). A saving must not weaken what those tests check.
- The slowest test shard took 260 to 317 s on the last four main runs, against a 230 s target. New tests go in the
  shortest shard.

## What this will not catch

- **Slow army growth.** Only 9 of 257 oversized-army samples in the last matrix came by round 160. If each order is
  reasonable but the sum is too large, only the matrix sees it. Cause records make it quicker to explain.
- **Poor strategy that breaks no rule,** such as wars declared and never fought. The scorecard and arena cover that.
- **Unit orders that depend on a position nobody has built a board for.**

If these gaps still hurt after parts 1 to 3, reconsider the late-game CI job, under the same time rule.

## Left to the builder

File names, board layouts, how many units fill an order, and how the reviewed comments are counted.
