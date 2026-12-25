---
paths:
  - "tests/simulation/**"
  - "scripts/run-ai-long-horizon.sh"
  - "scripts/run-campaign-games.mjs"
  - "scripts/prepare-arena-baseline.sh"
  - "vitest.long-horizon.config.ts"
  - "vitest.arena.config.ts"
  - "tests/scripts/ai-long-horizon-isolation.test.ts"
  - "tests/scripts/arena-isolation.test.ts"
  - "tests/scripts/known-campaign-gap-registry.test.ts"
---

# AI Long-Horizon Suite, Scorecard and Arena

Split out of `ai-simulation.md` (#2005), which says what the suite is and when to run it. Per-scenario wall-clock is in
`campaign-scenarios.ts`'s header and row comments; the runtime history is in `docs/rules-rationale/ai-simulation.md`.
When one invocation cannot finish the matrix, run it in pieces (`yarn test:ai-long -t <seed>`) and evaluate the ratchet
from the saved artifacts (below).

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
  denominator) and the **campaign timings** (`<seed>.timings.json` spans) are diagnostics, **never a gate or a ratchet
  input**. Compare only cards built with the same `DEFAULT_SCORECARD_CONFIG`, and wall-clock only from the same host
  with nothing else running (`AI_LONG_HORIZON_WORKERS=1`).
- The **arena** (`yarn test:arena`, after `./scripts/prepare-arena-baseline.sh <ref>`) plays the current AI against a
  frozen tree. It is explicit-run only like this suite: `vite.config.ts` excludes `tests/simulation/arena/**` and
  `tests/scripts/arena-isolation.test.ts` keeps it out of every default path. Its two harness controls (current-vs-plain
  campaign equality, frozen-HEAD self-mirror) must keep passing.
- The **Micro-Arena** (`yarn test:ai-micro-arena`, #2306) plays sixty paired games on fifteen small symmetric boards
  against the same frozen tree in about two minutes, and prints a win rate, Scorecard v2 and an Explorer gentleness
  pair. Explicit-run only too.
- **Judge an AI change on paired seeds** (`yarn test:ai-paired <baseline-ref>`), never on one game per campaign: another
  seed moves the index more than most changes do. Only a `REAL` row supports a claim that the AI got better or worse.
  Explicit-run only, by the arena's config and isolation guard.
- Commands, roll-ups and how to read them: `docs/ai-campaign-diagnostics.md`.

### The known-gap ratchet

`tests/simulation/long-horizon/known-campaign-gaps.ts` is a **two-way ratchet**,
enforced by `campaign-artifact-ratchet.test.ts`, which `run-ai-long-horizon.sh` runs once every campaign has passed:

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

**Registry integrity is checked offline (#1454)** by `findRegistryIntegrityProblems`, run in the ordinary suite by
`tests/scripts/known-campaign-gap-registry.test.ts`: an owner closed in `known-gap-owners.json` needs a written
`ownerClosedRationale`; a missing or unused snapshot row, an entry without `accepted`, an occurrence without `civId` or
`maxRounds`, a `maxRounds` that can never bind, an unknown scenario, a malformed `#N`, an unexplained `why` and a
duplicate all fail. Refresh the snapshot with `./scripts/dev.sh known-gap-owners-refresh` after any `issue:` change
(`./scripts/dev.sh known-gap-owners` checks it live, and `run-ai-long-horizon.sh` runs that first).
`./scripts/pr-body.sh check` refuses a PR body that closes an issue the register still names as an owner.

A filtered run skips the ratchet. After running the matrix in pieces, evaluate it from the artifacts:

```sh
CAMPAIGN_RATCHET_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run --config vitest.long-horizon.config.ts tests/simulation/long-horizon/campaign-artifact-ratchet.test.ts
```

### Adding a scenario

Append a row to `LONG_HORIZON_SCENARIOS` (`campaign-scenarios.ts`), give it a file `matrix/<seed>.test.ts` (campaigns run
side by side only as separate files, #1934; `ai-long-horizon-isolation.test.ts` checks it), and add it to
`diagnostics.yml` and, by its time, to `SLOWEST_FIRST` in `scripts/run-campaign-games.mjs`. The matrix is already slow: add an expensive
scenario only with a coverage reason. Put the measured wall-clock in the row comment, size `SCENARIO_TIMEOUT_MS` off
the slowest row × 3 (#608), and keep `run-ai-long-horizon.sh`'s outer wrapper larger than it (#1125).

**Coverage floor and observer seats (#1866).** Every row has a `minRounds`, and the matrix fails a campaign that
ends before it (an AI victory, or solo defeat of the human seat): a scenario exists to cover a span of play, and one
that ends early stops covering it without any finding. When the AIs conquer an idle human seat, hand the seat to the
AI with `aiPlaysHumanSeats` (the seat is played like any AI civ, so solo defeat never fires) rather than lowering
`minRounds`; `lh-veteran-small` deliberately keeps an idle human seat so solo defeat stays exercised. A lower
`minRounds` needs a written reason in the row comment.

**Playing on after a win (#1934).** Every matrix campaign plays on past a Legacy or Science win (`playOnAfterVictory`;
`clearPlayOnVictory` records it in `termination.playedOnAfterVictory`) so a scenario keeps covering its span;
domination and solo defeat stay final. `withLivingObserverSeat` moves the chair off a conquered `currentPlayer`.

### Determinism

Every scenario must be reproducible from its seed and its deterministic artifact
byte-identical across two runs on the same commit — `campaign-continuity.test.ts`
asserts exactly that, plus save/reload continuity. The observer callback receives
**plain data only, never `GameState`**, so the analysis layer is structurally
unable to perturb the simulation and the artifact cannot pick up a live object
reference. Keep it that way: never pass `state` into `observe`.
