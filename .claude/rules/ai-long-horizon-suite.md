---
paths:
  - "tests/simulation/**"
  - "scripts/run-ai-long-horizon.sh"
  - "scripts/run-campaign-games.mjs"
  - "scripts/prepare-arena-baseline.sh"
  - "scripts/run-ai-arena.sh"
  - "vitest.long-horizon.config.ts"
  - "vitest.arena.config.ts"
  - "tests/scripts/ai-long-horizon-isolation.test.ts"
  - "tests/scripts/arena-isolation.test.ts"
---

# AI Long-Horizon Suite, Scorecard and Arena

Split out of `ai-simulation.md` (#2005), which says what the suite is and when to run it. The runtime
history is in `docs/rules-rationale/ai-simulation.md`. The suite is four campaigns (#2313): Explorer on a small map,
Standard with an idle human on a large one, Veteran for 500 rounds, and an Era-9 hot seat.

### Reading the output

- `.verification/ai-long-horizon/<seed>.json` is **deterministic** (sorted keys, no wall-clock, date or path): same
  seed ⇒ byte-identical, so compare it commit to commit. `<seed>.timings.json` is machine-specific and **never asserted
  on**; performance budgets are `performance-budgets.md`'s.
- `findings` come from `campaign-analysis.ts` (never expands, a city idle 12+ rounds, runaway treasury or units, a
  wedged plan, a stagnant war, an eliminated civ regaining entities), with thresholds in
  `DEFAULT_CAMPAIGN_ANALYSIS_CONFIG`. A detector that needs a different threshold per challenge tier is wrong: fix it.
- Investigating a treasury streak: compare spending with legal opportunities in the same rounds on both revisions and
  record why each purchase was skipped.

### Diagnostics: scorecard, wall-clock, arena (#1934)

- The **AI Quality Scorecard** (`scorecard` in each artifact: mistakes per 100 opportunities, each category with its own
  denominator) and the **campaign timings** (`<seed>.timings.json` spans) are diagnostics, **never a gate**. Compare only cards built with the same `DEFAULT_SCORECARD_CONFIG`, and wall-clock only from the same host
  with nothing else running (`AI_LONG_HORIZON_WORKERS=1`).
- The **arena** (`yarn test:arena`, after `./scripts/prepare-arena-baseline.sh <ref>`) plays 24 full games of
  the current AI against a frozen tree, one file per seed, and prints win rates with intervals. It is explicit-run only like this suite: `vite.config.ts` excludes `tests/simulation/arena/**` and
  `tests/scripts/arena-isolation.test.ts` keeps it out of every default path. Its two harness controls (current-vs-plain
  campaign equality, frozen-HEAD self-mirror) must keep passing.
- The **Micro-Arena** (`yarn test:ai-micro-arena`, #2306) plays sixty paired games on fifteen small symmetric boards
  against the same frozen tree in about two minutes, and prints a win rate, Scorecard v2 and an Explorer gentleness
  pair. Explicit-run only too.
- **Judge an AI change on paired seeds** (`yarn test:ai-paired <baseline-ref>`), never on one game per campaign: another
  seed moves the index more than most changes do. Only a `REAL` row supports a claim that the AI got better or worse.
  Explicit-run only, by the arena's config and isolation guard.
- Commands, roll-ups and how to read them: `docs/ai-campaign-diagnostics.md`.

### What fails a campaign (#2313)

**A broken game fails; a badly played one is reported.** `campaign-gates.ts` and `campaign-matrix.ts` fail a campaign on a
crash or a broken invariant, an eliminated civ that comes back, a stuck plan, a journey refused where it was refused the
round before, a differing repeat, and a differing or broken save and reload. Every other finding and the mistake index
are printed by `campaign-suite-report.test.ts` after a whole run, which also fails when a campaign left no artifact or
the AI did not use an action family it must (`ai-usage-policy.ts`).

- Never make a behaviour finding a gate: one seed takes another course after any unrelated change. Prove a claim about how
  well the AI plays on many seeds (Micro-Arena, arena, paired seeds).
- A finding that looks like a real AI fault gets an issue and a focused test or puzzle (`./scripts/dev.sh ai-fast`), not a
  register entry. Never loosen a detector to hide it.
- After running the suite in pieces (`yarn test:ai-long -t <seed>`), run the report on the saved artifacts:

```sh
CAMPAIGN_REPORT_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run --config vitest.long-horizon.config.ts --disableConsoleIntercept tests/simulation/long-horizon/campaign-suite-report.test.ts
```

### Adding a scenario

Append a row to `LONG_HORIZON_SCENARIOS` (`campaign-scenarios.ts`), give it a file `matrix/<seed>.test.ts` (campaigns run
side by side only as separate files, #1934), and add it to `diagnostics.yml` and, by its time, to `SLOWEST_FIRST` in
`scripts/run-campaign-games.mjs`; `ai-long-horizon-isolation.test.ts` checks all three. The suite is slow: add a campaign
only with a coverage reason, size `SCENARIO_TIMEOUT_MS` off the slowest row (#608), and keep `run-ai-long-horizon.sh`'s
outer wrapper larger than it (#1125). A campaign wanted only for paired seeds goes in `paired-scenarios.ts`.

**Coverage floor and observer seats (#1866, #2579).** A campaign runs to its round count. It may end sooner only by a win
in its second half: a stronger AI conquers sooner, and that is a result. When the AIs conquer an idle human seat early,
hand the seat to the AI with `aiPlaysHumanSeats` (played like any AI civ, so solo defeat never fires).

**Playing on after a win (#1934).** Every matrix campaign plays on past a Legacy or Science win (`playOnAfterVictory`;
`clearPlayOnVictory` records it in `termination.playedOnAfterVictory`) so a scenario keeps covering its span;
domination and solo defeat stay final. `withLivingObserverSeat` moves the chair off a conquered `currentPlayer`.

### Determinism

Every scenario must be reproducible from its seed and its deterministic artifact
byte-identical across two runs on the same commit — `matrix/lh-explorer-small.test.ts`
asserts exactly that, and `matrix/lh-late-era-hotseat.test.ts` that saving and loading midway leaves the same game. The observer callback receives
**plain data only, never `GameState`**, so the analysis layer is structurally
unable to perturb the simulation and the artifact cannot pick up a live object
reference. Keep it that way: never pass `state` into `observe`.
