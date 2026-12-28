# AI campaign diagnostics: scorecard, paired seeds, wall-clock, CI test time and the arena (#1934)

How to produce and read the explicit-run AI diagnostics. The rules that govern them (diagnostics only, never a gate;
explicit-run only; isolation guards) are in `.claude/rules/ai-long-horizon-suite.md`. Kept honest in the PR that changes
the harness it describes.

## The AI Quality Scorecard (#1934)

Each deterministic artifact also carries `scorecard` (`tests/simulation/ai-quality-scorecard.ts`): measured AI
decision mistakes per 100 opportunities in nine categories (idle settler, idle city, undefended city at war, gold
hoard, research stall, unit excess, losing attack, plan stuck, weak civ ignored), plus campaign outcomes beside them.
Each category has its own denominator, so an AI cannot score better by doing less. `mistakeIndex` is the sum of the
category rates. Roll the matrix up with
`CAMPAIGN_SCORECARD_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run --config vitest.long-horizon.config.ts tests/simulation/long-horizon/campaign-scorecard-summary.test.ts`,
which writes `.verification/ai-long-horizon/scorecard-summary.json` (matrix, per challenge tier, per scenario).

It is a diagnostic, never a gate. #1934's "5x better decisions" compares `matrix.mistakeIndex`
against the Phase 0 baseline recorded on that issue; compare only cards built with the same
`DEFAULT_SCORECARD_CONFIG`. Explorer is meant to stay gentle, so read `byChallenge` rather than expecting every tier
to fall alike.

## Paired seeds: is the change better, or was it luck? (#1934)

One game per campaign cannot tell an AI change from luck. On one unchanged revision, giving each of five campaigns
another seed moved the pooled `mistakeIndex` between 31 and 126. To judge a change, play both revisions on the same new
seeds:

```sh
./scripts/run-with-mise.sh yarn test:ai-paired origin/main
```

The argument is the baseline revision; "current" is this working tree. The default is five campaigns times three seeds,
30 games in all (measured 2026-12-22 on a shared host: about 35 minutes a side, plus the wait for a slot).
`PAIRED_SEEDS_SCENARIOS=a,b`, `PAIRED_SEEDS_COUNT=<seeds per campaign>` and `PAIRED_SEEDS_ROUNDS=<n>`
(a short trial of the tool, never a measurement) change that. It writes `.verification/paired-seeds/report.md`, a table
ready for a PR body, and `report.json`.

- **Change** is the change within seeds: each seed's change of rate, weighted by the chances both revisions had. It
  can differ a little from Current minus Baseline, which pool all games as the matrix roll-up does.
- **Chance of luck** comes from a sign-flip test (`tests/simulation/paired-seeds.ts`): if the change did nothing, which
  game of a pair came from which revision is a coin toss, so it counts how many of all possible swaps differ by at
  least as much. **Luck alone** is the size that 19 of 20 such swaps stay within.
- **REAL** needs the chance to stay at or below 5% after allowing for every measure in the table (Holm). A **hint**
  passes only on its own, and with 13 measures one hint in a table is unremarkable: add seeds before believing it.
- **Could be luck** does not mean "no effect". It means these seeds cannot tell. Fix the seed count before looking, or
  report every count you tried: adding seeds until something turns up defeats the test.
- Captures are neither good nor bad by themselves, so a real change there gets no "better" or "WORSE". The count also
  holds every time a city goes back and forth: a drop can mean cities that stay conquered. Look at who holds what.
- **Left out** names a seed that one revision or both could not finish: a game crashed. The run ends as failed; read
  the crash. If only one revision crashes, the seeds that remain are not a fair draw.

Finished games are kept in `.verification/paired-seeds/<hash>/`, where the hash covers the revision's `src/`,
`tests/simulation/` and `tests/helpers/`. A stopped run continues where it was, and a second experiment on the same
baseline replays only its own side. Editing one of those trees mid-run fails the games in flight. Both revisions are
played by the current harness, so a baseline whose modules it cannot load fails loudly. Unlike the arena, no game mixes
the two AIs, and the whole old game plays, rules included: compare revisions whose only difference is the AI.

Two checks of the tool: a baseline that differs from the current tree only by a comment must report every measure as
unchanged, and `paired-seeds.test.ts` holds false alarms on pure noise to about 1 comparison in 20.

## Campaign wall-clock (#1934)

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

## The round that failed (#2310)

`CONQUESTORIA_DUMP_FAILED_ROUND=1` in front of a campaign command keeps the round in which an invariant broke. The file is
`.verification/failed-rounds/<seed>-round-<n>.json`: the error, the state before and after the round, and every decision
the AI made in it with its reasons. Without the variable nothing is written. The state is large, so do not commit it.

## The arena (#1934)

The scorecard grades an AI against itself; the arena makes two AIs play each other. Each arena game is an
ordinary AI campaign (`runAICampaign`, every seat played by the AI) in which the round scheduler's planner and turn
executor are chosen per civilization (`majorRoundOptions`, used by nothing else): two civs play the current tree, two
play a frozen earlier tree. Every seed is played twice with the seats swapped. The winner of a game is the side with
more cities, then population, then completed techs; `currentWinRate` (wins plus half the draws) is the win rate. The frozen tree is a whole `src/` extracted by `scripts/prepare-arena-baseline.sh <ref>` into
`.verification/arena-baseline/`; `vitest.arena.config.ts` resolves `@/` per tree, so frozen modules only load frozen
modules and the two AIs share nothing but the plain-data state.

```sh
./scripts/prepare-arena-baseline.sh <ref>
./scripts/run-with-mise.sh yarn test:arena
```

Twenty-four games: four seeds each at Explorer, Standard and Veteran, both seat orders, 150 rounds. Each seed is a file
under `tests/simulation/arena/full/`, so up to three play side by side. The run prints the win rate per tier with its
95% interval. It writes `.verification/arena/report.json` (deterministic). Explicit-run only, like the long-horizon suite:
`vite.config.ts` excludes `tests/simulation/arena/**` and `tests/scripts/arena-isolation.test.ts` keeps it out of every
default path. The round shell (intel refresh, network intents, propagandists, General commands, plan revalidation) and
the world run current code for both sides; a frozen tree whose plan or state shape current code cannot read fails
loudly. The one exception is unit orders from before #2299: `speakingOlderDemands` (`arena-match.ts`) translates them, so
the #2297 baseline stays playable. Two controls guard the harness itself: routing every civ through the dispatcher with the current AI must
equal a plain campaign, and a frozen copy of the current tree must mirror itself exactly in every seat-swapped pair
(run once with `prepare-arena-baseline.sh HEAD` on a clean tree).


## The Micro-Arena (#2306)

The same question as the arena, answered in about two minutes. Fifteen small boards, each a point reflection of itself,
cover early skirmish, a single-lane siege, two shores across a sea, a combined-arms front and a developed peace, at
three eras each (`tests/simulation/arena/micro-arena-boards.ts`). Each is played with two seeds and with the seats
swapped: sixty games against the frozen tree.

```sh
./scripts/prepare-arena-baseline.sh <ref>   # d7ac446 is the #2297 baseline
./scripts/run-with-mise.sh yarn test:ai-micro-arena
```

It prints and saves to `.verification/arena/micro-arena-report.json` (deterministic):

- the win rate with its 95% Wilson interval, and per archetype a sign test with Holm-Bonferroni adjustment. A side wins
  a game on material at the end (cities, people, soldiers, technology, gold); a margin under 1% is a draw;
- Scorecard v2 (`ai-quality-scorecard.ts`): the v1 mistake index with unfought wars no longer counted as pressure,
  five competence scores for the current AI, and six for the other world actors. A score is `n/a` when no game gave the
  chance, which is the case for pirates and rebels on these boards;
- the Explorer gentleness pair: what the AI does to a human seat that gives no orders, at Standard and at Explorer. The
  run fails unless Explorer does at most 60% of the harm, takes no more cities, and has no stuck plan. Only the AI's own
  blows count, over sixteen seeds of three boards.

Sixty games cannot show a small difference: at an even score the interval is about plus or minus 12 points.
`MICRO_ARENA_SEEDS=c,d,e,f` in front of the command plays other seeds: check a value on games it was not tuned on.
