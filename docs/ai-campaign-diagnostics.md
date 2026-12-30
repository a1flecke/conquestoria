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

## Campaign wall-clock and local timing baselines (#1934, #2444)

Each `<seed>.timings.json` records disjoint, non-overlapping spans (kept strictly separate from the deterministic
`<seed>.json` campaign artifact, which carries no wall-clock, date, path, Node, CPU or host-pressure data):

- **Queue wait** (`queueWaitMs`): recorded separately from active execution time (`HVL_WAIT_LOG_FILE`).
- **Setup** (`worldgenMs`, `snapshotRestoreMs`, `fixtureSetupMs`): world generation or snapshot restore plus fixture
  preparation before round 0.
- **Game round** (`gameRoundDurationsMs`): partitioned into disjoint `majorAIDurationsMs` (`processNonHumanMajorRound`),
  `worldDurationsMs` (`processTurn`) and `otherGameDurationsMs` (improvements, postprocess and round orchestration).
  Nested spans (`majorAI` + `world` inside `gameRound`) are never summed on top of `gameRound`.
- **Fixture checks** (`fixtureChecksDurationsMs`): pre-round and post-round invariant assertions (`roundDurationsMs`
  remains `gameRound + fixtureChecks` for #1934 continuity).
- **Observer, save/reload and reporting** (`observerDurationsMs`, `saveReloadDurationsMs`, `postLoopChecksMs`,
  `reportingMs`): sampling (`stateBytesBeforeRound` serialization + `buildCampaignRoundSample` + `observe`),
  mid-run checkpoints and artifact writing. `inGameInstrumentationActive` flags runs where external spies (such as
  `captureAIUsage`) execute inside the game round timers rather than as a separate additive span.
- **Workload dimensions**: `seed`, optional `mapSeed`, `challenge`, `mapSize`, 1-based `roundRange`, and per-round
  `roundUnitCounts` and `roundCityCounts`.

Every median and tail estimate (`p95`, `max`) carries its `sampleCount`. Roll a saved matrix up with
`CAMPAIGN_TIMINGS_FROM_ARTIFACTS=1 ./scripts/run-with-mise.sh yarn vitest run --config vitest.long-horizon.config.ts tests/simulation/long-horizon/campaign-timings-summary.test.ts`,
which writes `.verification/ai-long-horizon/timings-summary.json`. Wall-clock is never asserted on in gameplay tests;
compare only runs on the same host with comparable load, Node version, worker config and cache state.

### Reproducible local measurement command (#2444)

Measure cold and warm baselines (at least three comparable runs each, admitted via `run-with-capacity-slot.sh` with
queue wait separated from active time and Vitest `transform` kept nested inside `import` so it is never double-counted):

```sh
# All targets in one run (or split single-seed with --merge / --append):
./scripts/measure-ai-timings.sh --target ai-fast --cache both --runs 3
./scripts/measure-ai-timings.sh --target playability --cache both --runs 3 --merge
./scripts/measure-ai-timings.sh --target single-seed --seed lh-explorer-small --cache cold --runs 3 --merge
./scripts/measure-ai-timings.sh --target single-seed --seed lh-explorer-small --cache warm --runs 3 --merge
```

Output is written to `.verification/ai-timing-baselines.json` (gitignored). Sample structure:

```json
{
  "sourceRevision": "45f19da77cd7f52c217802746182e85943cfc023",
  "nodeVersion": "v26.4.0",
  "host": { "platform": "linux", "arch": "x64", "cpuCount": 4, "loadAvg1m": 0.87, "loadAvg5m": 1.1 },
  "results": {
    "single-seed": {
      "cold": {
        "summary": {
          "sampleCount": 3,
          "workerConfig": "maxWorkers=1 (pool=threads, vitest.long-horizon.config.ts)",
          "cacheState": "cold",
          "queueWaitMs": { "sampleCount": 3, "median": 0, "p95": 0, "max": 0 },
          "processStartupMs": { "sampleCount": 3, "median": 2634.5, "p95": 2655.3, "max": 2655.3 },
          "vitestImportAndSetupWallMs": { "sampleCount": 3, "median": 6300, "p95": 6520, "max": 6520 },
          "activeTestsWallMs": { "sampleCount": 3, "median": 207900, "p95": 213170, "max": 213170 },
          "nestedTransformMs": { "sampleCount": 3, "median": 4950, "p95": 5130, "max": 5130 },
          "campaign": {
            "workload": { "seed": "lh-explorer-small", "roundRange": { "start": 1, "end": 300 }, "units": { "start": 8, "end": 111, "median": 89, "max": 117 }, "cities": { "start": 8, "end": 21, "median": 20, "max": 21 } },
            "worldgenMs": { "sampleCount": 3, "median": 85 },
            "majorAIMs": { "sampleCount": 3, "median": 135842.4 },
            "worldMs": { "sampleCount": 3, "median": 66555.6 },
            "otherGameMs": { "sampleCount": 3, "median": 1630.8 },
            "fixtureChecksMs": { "sampleCount": 3, "median": 2086.5 },
            "observerMs": { "sampleCount": 3, "median": 1706.1 },
            "reportingMs": { "sampleCount": 3, "median": 13.6 }
          }
        }
      }
    }
  }
}
```

### Local baseline (#2444, revision `45f19da77c`, Node `v26.4.0`, 4-core Linux x64, 15.6 GiB RAM, 5m load 1.10–1.75)

| Target | Cache | N | Worker config | Queue (med) | Startup (med) | Import/Setup (med; nested transform) | Tests (med) | Active Total (med / max) |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `ai-fast` | cold | 3 | 2×1 workers (`pool=threads`, `--no-isolate`, `--experimental.fsModuleCache`) | 0.00 s | 2.73 s | 3.72 s (1.26 s) | 10.98 s | 17.37 s / 17.96 s |
| `ai-fast` | warm | 3 | 2×1 workers (`pool=threads`, `--no-isolate`, `--experimental.fsModuleCache`) | 0.00 s | 2.69 s | 3.55 s (1.16 s) | 10.66 s | 16.87 s / 17.28 s |
| `playability` | cold | 3 | `maxWorkers=1` (`pool=threads`) | 0.00 s | 2.61 s | 7.20 s (4.86 s) | 6.41 s | 16.23 s / 16.53 s |
| `playability` | warm | 3 | `maxWorkers=1` (`pool=threads`) | 0.00 s | 2.57 s | 7.55 s (5.11 s) | 6.34 s | 16.67 s / 16.85 s |
| `single-seed` (`lh-explorer-small`, 300 r) | cold | 3 | `maxWorkers=1` (`pool=threads`, `vitest.long-horizon.config.ts`) | 0.00 s | 2.63 s | 6.30 s (4.95 s) | 207.90 s | 216.80 s / 222.10 s |
| `single-seed` (`lh-explorer-small`, 300 r) | warm | 3 | `maxWorkers=1` (`pool=threads`, `vitest.long-horizon.config.ts`) | 0.00 s | 2.68 s | 6.34 s (4.93 s) | 211.73 s | 221.12 s / 226.13 s |

Inside `lh-explorer-small` (`rounds 1..300`, units `8 → 111` [median `89`, max `117`, `N=300`], cities `8 → 21` [median `20`, max `21`, `N=300`], `inGameInstrumentationActive=true`), cold median disjoint campaign phases sum to `207.93 s`:
`worldgen` 85.0 ms, `snapshotRestore` 0 ms, `fixtureSetup` 0.2 ms, `majorAI` 135.84 s (65.3%), `world` 66.56 s (32.0%), `otherGame` 1.63 s (0.8%), `fixtureChecks` 2.09 s (1.0%), `observer` 1.71 s (0.8%), `saveReload` 0 ms, `postLoopChecks` 6.4 ms, `reporting` 13.6 ms.

### Comparative budgets (diagnostic only — never asserted in gameplay tests)

Targeted feedback and full workloads are budgeted separately (`AI_COMPARATIVE_TIMING_BUDGETS` in `tests/simulation/campaign-timings.ts`):

| Category | Target ID | Diagnostic target | Scope |
| --- | --- | ---: | --- |
| Targeted feedback | `ai-fast-warm` | ≤ 15 s | Warm Layer 1 invariants + Layer 2 MicroBoard puzzles |
| Targeted feedback | `ai-playability-warm` | ≤ 15 s | Warm focused AI playability regression (`tests/simulation/ai-playability.test.ts`) |
| Targeted feedback | `campaign-window-replay-warm` | ≤ 22 s | #2445 early/mid/late 3×5-round windows including startup, restore and checks (≥ 10× faster than full 300-round seed) |
| Full workload | `single-full-seed-300r` | ≤ 240 s | Uninterrupted 300-round single-seed campaign on 1 worker |
| Full workload | `ci-critical-path-5-shards` | ≤ 240 s | Median slowest shard over ≥ 3 successful `main` CI runs with all 5 shards |

### Early, middle and late campaign window replays (#2445)

To inspect AI decisions in populated mid- and late-game worlds without simulating the opening on every edit, capture
independent boundary snapshots once after rounds 45, 145 and 295 of an uninterrupted campaign and replay the three
5-round windows (`46–50`, `146–150`, `296–300`) independently or in any order:

```sh
# 1. Capture boundary snapshots once (generation cost is reported separately from replay time):
./scripts/run-ai-window-replay.sh --capture

# 2. Replay warm windows on the same revision (strict state/trace/ordered-event parity):
./scripts/run-ai-window-replay.sh

# 3. Compare modified AI/game code against a frozen compatible-schema baseline:
./scripts/run-ai-window-replay.sh --mode compare-changed-code

# 4. Run a subset or reversed order independently:
./scripts/run-ai-window-replay.sh --windows late,mid,early
```

Snapshot packs live under `.vite/campaign-windows/<seed>/` (gitignored) with `manifest.json` plus one `.v8` payload
per window (`early-after-45.v8`, `mid-after-145.v8`, `late-after-295.v8`). Each manifest records `sourceRevision`,
`fingerprint` (hashing `src/`, `tests/helpers/` corpus inputs, and simulation harness files), `saveSchemaVersion`,
`harnessVersion`, `v8Version`, full scenario settings, RNG state version, per-payload SHA-256 checksums, expected
per-round deterministic `stateDigest` / `tracesDigest` / `eventsDigest`, and separated `generation` cost.

- **`reproduce-baseline` (default)**: requires matching `sourceRevision`, `fingerprint`, `saveSchemaVersion`,
  `harnessVersion`, `v8Version`, and checksums, and asserts exact uninterrupted parity on `GameState`,
  `AIDecisionTrace[]`, and ordered `EventBus` events at every replayed round.
- **`compare-changed-code`**: still rejects corrupt payloads, checksum mismatches, and incompatible `saveSchemaVersion`
  / `harnessVersion` / `v8Version`, but permits `fingerprint` or `sourceRevision` drift so a developer can test changed
  AI logic against frozen populated states while printing a stale-baseline warning.
- **When a fresh full campaign is required**: regenerate with `--capture` (or run `yarn test:ai-long`) whenever a change
  alters map generation, start placement, save schema, economy/tech pacing, or earlier-round decisions whose cumulative
  effect would produce a different mid-/late-game world.
- **Partial evidence only**: every replay report marks `partialEvidence: true`, `satisfiesFullCampaignGate: false`, and
  `interveningRoundsVerified: false`. A window replay is an explicit local diagnostic only (isolated under
  `tests/simulation/long-horizon/` and `vitest.long-horizon.config.ts`) and can never satisfy a full campaign gate.

Measured on the same 4-core Linux x64 host (Node `v26.4.0`, `lh-explorer-small`, 1 worker, `N=3` warm runs, `queueWait=0 s`):

| Workload | Cache / Mode | N | Outer Wall (med / max) | Vitest Duration (med) | Startup / Import / Restore / Replay | Workload at round 300 |
| --- | --- | ---: | ---: | ---: | --- | --- |
| Full 300-round `lh-explorer-small` (#2444) | cold / warm | 3 | 216.80 s / 221.12 s | 214.17 s / 218.44 s | 2.63 s / 6.30 s / 0 ms / 207.90 s | 111–165 units, 21–23 cities |
| One-time pack capture (`--capture`) | miss (generation) | 1 | ~274 s | 271.60 s | generation `253.54 s`, then warm verify `10.79 s` | 165 units, 23 cities |
| **3×5-round window replay (`46–50`, `146–150`, `296–300`)** | **warm (`reproduce-baseline`)** | **3** | **16.02 s / 16.88 s** (`13.5×–13.8×` faster) | **13.46 s** | **2.56 s / 1.85 s (transform 1.02 s) / 55.2 ms / 11.12 s** | **165 units, 23 cities** (`MATCH`) |

### Reusing Vitest imports and rerunning affected AI probes locally (#2446)

Both `scripts/run-ai-fast-probes.sh` and `scripts/run-ai-playability-regressions.sh` now enable Vitest's worktree-local
`--experimental.fsModuleCache` (stored under this worktree's `.vite/vitest/`, never shared across worktrees). Full
`./scripts/dev.sh ai-fast` (`./scripts/run-ai-fast-probes.sh` with no arguments) and durable `yarn test:ai-playability`
retain their full `verify:impact` meaning unchanged.

For tight local iteration on a single puzzle or narrow `src/engine/ai/` module, two opt-in local modes avoid re-running
unaffected probes or re-starting Vitest on every edit:

```sh
# 1. Selective affected-probe rerun (auto-falls back to full ai-fast on shared/config/broad/ambiguous edits):
./scripts/run-ai-fast-probes.sh --affected
./scripts/run-ai-fast-probes.sh --affected --changed tests/engine/ai/puzzles/npc-actors.puzzles.test.ts
./scripts/run-ai-fast-probes.sh --affected --order reverse --list

# 2. Worktree-local warm worker (bounded TTL=120s max 300s, maxRuns=20, 1 worker, strict per-file invalidation):
./scripts/run-ai-fast-probes.sh --warm-serve --idle-ttl-ms 120000 --max-runs 20 &
./scripts/run-ai-fast-probes.sh --warm --changed tests/engine/ai/puzzles/npc-actors.puzzles.test.ts
./scripts/run-ai-fast-probes.sh --warm-status
./scripts/run-ai-fast-probes.sh --warm-stop
```

**Fallback, invalidation, and honesty rules**:
- **Automatic full `ai-fast` fallback**: edits to shared puzzle/test helpers (`puzzle-harness.ts`, `strategy-boards.ts`,
  `tests/helpers/**`, `tests/setup/**`), config/lockfiles (`vite.config.ts`, `tsconfig*.json`, `package.json`, `yarn.lock`),
  broad core/turn modules (`src/core/**`, `src/kernel/**`, `src/engine/turn/**`, `src/engine/setup/**`), deleted/renamed
  files, dynamic non-literal `import(...)`, or `> 4` affected probes automatically fall back to the full `ai-fast` check
  (and close any stale warm worker).
- **Never reuses a prior passing result**: every invocation runs Vitest fresh on the selected files, invalidates changed
  modules via SHA-256 content tracking + `vitest.invalidateFile`, and marks partial runs `partialSelection: true` /
  `satisfiesFullAiFastGate: false`. Always run full `./scripts/dev.sh ai-fast` and `yarn test:ai-playability` before
  committing or pushing when `verify:impact` requires them.
- **Host capacity & bounded lifecycle**: the warm worker is strictly worktree-local (`.verification/ai-fast-warm/`), runs
  with `maxWorkers: 1`, auto-closes on idle TTL or `maxRuns`, and shuts down automatically if a heavy verification job
  (`full-suite.running`, `ai-long.running`, `perf.running`) becomes active in the worktree.

Measured on the same 4-core Linux x64 host (Node `v26.4.0`, `queueWait = 0 s`, `N = 3` per warm setting):

| Workload | Cache / Mode | N | Selected Files / Cases | Active Wall Median / p95 | Breakdown (Startup / Import [transform] / Tests / Teardown) |
| --- | --- | ---: | --- | ---: | --- |
| `playability` (before #2446, no `fsModuleCache`) | warm | 3 | 1 file / 22 cases | 16.67 s / 16.85 s | 2.57 s / 7.55 s (5.11 s) / 6.34 s / — |
| **`playability` (with `--experimental.fsModuleCache`)** | **warm** | **3** | **1 file / 22 cases** | **12.37 s / 12.51 s** (`-25.8%`) | **2.70 s / 3.26 s (1.04 s) / 6.40 s / —** (genuine cold: 17.32 s) |
| Full `ai-fast` (2×1 parallel: invariants + puzzles) | warm | 3 | 10 files (7 inv + 3 puz) | 17.61 s / 17.65 s | 2.76 s / 3.69 s (1.28 s) / 11.02 s (puzzles 14.5–14.8 s, invariants 9.0–9.3 s) |
| Selective `--affected` (`npc-actors.puzzles.test.ts`) | warm | 3 | 1 file / 152 cases | 9.30 s / 9.44 s (`-47.2%` vs full) | 3.56 s / 2.79 s (0.98 s) / 2.50 s / — |
| **Worktree-local `--warm` (`npc-actors.puzzles.test.ts`)** | **warm worker** | **3** | **1 file / 152 cases** | **5.60 s / 5.82 s** (`-68.2%` vs full) | **one-time startup 1.29 s / worker run 4.65 s med (4.80 s p95) / teardown 1.6 ms** |

### World-pressure notification direct routing and pooled volume check (#2449)

`tests/systems/world-pressure-notification-volume.test.ts` contains two complementary suites that stay together in CI:

1. **Direct routing suite (`world-pressure notification direct routing (#2449)`)** — exercises the real presentation
   registrars (`registerFactionCrisisPresentation`, `registerDiplomacyPresentation`, `registerEspionagePresentation`)
   over a real `EventBus` and `NotificationSink` across all six world-pressure event classes (`crisis:started(ai)`,
   `crisis:resolved(ai)`, `crisis:foe-hunted-by-ally`, `crisis:aid-sent`, `diplomacy:opportunistic-war`,
   `espionage:sabotage-relief-discovered`), multi-viewer visibility/contact/elimination filtering, non-qualifying
   exclusions (`crisis:spread`, `crisis:escalated`, human actor's own crisis), disabled `aiPressureVisibility` settings,
   and strict failure on zero/suppressed, duplicate, or hidden-viewer deliveries.
2. **Retained 180-turn pooled volume check (`world pressure notification volume (#526 MR8)`)** — keeps the exact
   3-seed × 60-turn (`denominator = 180`) hot-seat simulation and `<= 3` ceiling intact in CI while logging the exact
   numerator, denominator, per-seed/per-event counts, and per-human-viewer routed counts (on the current baseline
   `fairness-seed-1..3`, `numerator = 0 / 180 = 0 <= 3` and `routedByHumanViewer = { player-1: 0, player-2: 0 }`, which
   is why the pooled check alone cannot catch notification routing regressions without the direct suite).

```sh
# Fast local iteration on direct world-pressure notification routing:
./scripts/run-with-mise.sh yarn vitest run tests/systems/world-pressure-notification-volume.test.ts \
  -t "world-pressure notification direct routing" --experimental.fsModuleCache --maxWorkers=1

# Full file (direct routing + retained 180-turn pooled volume check, as run in CI):
./scripts/dev.sh test tests/systems/world-pressure-notification-volume.test.ts
```

Measured on the same 4-core Linux x64 host (Node `v26.4.0`, `--experimental.fsModuleCache --maxWorkers=1`, `N = 3` warm runs):

| Scope | Cache | N | Outer Wall Median / p95 | Vitest Duration (med) | Breakdown (Startup / Import [transform] / Tests) |
| --- | --- | ---: | ---: | ---: | --- |
| 180-turn pooled volume check (`3 × 60` turns, `0 / 180` events) | warm | 3 | 21.19 s / 21.40 s | 18.59 s | 2.60 s / 2.08 s (1.12 s) / 16.00 s |
| **Focused direct routing suite (7 tests, all 6 event classes)** | **warm** | **3** | **5.05 s / 5.19 s** (`-76.2%`, `4.2×` faster) | **2.61 s** (`-86.0%`) | **2.44 s / 2.16 s (1.15 s) / 14 ms** (cold: 11.35 s / 8.82 s / 13 ms) |

### Incremental sight coverage and last-seen refresh after moves (#2450)

Merged via PR #2652 (`src/domain/visibility/sight.commands.ts`, `src/domain/visibility/last-seen.commands.ts`,
`src/domain/visibility/concealment.queries.ts`, and `executeValidatedUnitMove`):

- `updateVisibilityForUnitMove` + `carrySightCoverageSnapshot` reuse a `WeakMap<VisibilityMap, SightCoverageSnapshot>`
  of per-tile sight coverage counts and per-source footprints so only the moved unit's old and new footprints are
  recomputed, with full-recompute fallback whenever recon overlays or uncertain inputs are present.
- `refreshLastSeenPresentationsForUnitMove` reuses a `WeakMap<VisibilityMap, LastSeenMoveBaseline>` to rebuild only
  `from`, `to`, `newlyVisibleKeys`, and tiles holding concealment-sensitive foreign units (submarines, forest-guardians,
  habitat beasts, disguised idle spies) within detection range, keeping `executeValidatedUnitMove` shared identically by
  human players, AI, and standing orders.
- Opt-in move-time counters live behind `withVisionMoveDiagnostics` (`sightSourcesVisited`, `sightTilesVisited`,
  `lastSeenRecordsRebuilt`, hit/fallback counts), verified by differential move-by-move regressions in
  `tests/domain/visibility/last-seen.test.ts` plus unchanged golden digests (`tests/perf/aiRound-1069-equivalence.test.ts`)
  and `tests/app/simulation-determinism.test.ts`.

### CI test time (#1934, #2444)

CI test time is measured from CI's own shard evidence, never a local run. Download at least three successful `main`
runs with **all five shards** (`test-suite-shard-a`, `b`, `c`, `d`, `corpus`):

```sh
gh run download <id> -p 'test-suite-shard-*-evidence' -D <dir>/<id>
CI_TEST_TIMES_DIR=<dir> ./scripts/run-with-mise.sh yarn vitest run tests/scripts/ci-test-times.test.ts
```

It validates `>= 3` runs and all 5 shards (`validateCIRunsForComparison`) and writes `.verification/ci-test-times.json`:
the critical path (each run's slowest shard, median over runs), per-shard merged file wall time vs worker-summed file
time and startup/overhead (overlapping worker intervals merged via `mergeTimeIntervals`), per-directory totals
(`byDirectory`), and the retained historic regex classifier (`createAIRoundClassifier`) alongside its documented
limitations and code-aware audit (`createAIRoundAuditClassifier`). Reclassification alone changes zero total work and
zero critical-path time (`compareCITestTimeSummaries` flags `reclassificationOnly: true` and reports `0 s` saved).

Baseline over three successful `main` runs (`52545021702`, `52546252425`, `52549300067`, all 5 shards, `N=3`):
- **Critical path (slowest shard median)**: `238.9 s` (`249.0 s` shard-d, `238.9 s` shard-b, `174.3 s` shard-b).
- **Per-shard medians (elapsed / merged file wall / worker-summed files / startup+overhead)**:
  `shard-a` 146.2 s / 114.0 s / 234.3 s / 32.1 s; `shard-b` 174.3 s / 144.2 s / 295.3 s / 30.2 s;
  `shard-c` 192.7 s / 172.0 s / 366.1 s / 20.7 s; `shard-d` 238.6 s / 212.8 s / 483.3 s / 25.8 s;
  `shard-corpus` 37.7 s / 26.1 s / 26.1 s / 11.6 s.
- **All tests (summed per-file medians across 1,072 files)**: `1,404.3 s` — top directories: `tests/systems` 399.2 s
  (354 files), `tests/adapters` 171.2 s (254), `tests/application` 132.1 s (106), `tests/scripts` 119.7 s (36),
  `tests/engine/ai` 114.1 s (101), `tests/storage` 96.4 s (21), `tests/app` 73.5 s (3), `tests/engine` 58.9 s (33),
  `tests/simulation` 48.5 s (19).
- **Historic classifier**: `230` files, `670.0 s` (`47.7%`). Audit identifies `11` false positives (`40.9 s`) — led by
  `tests/domain/world/start-viability.queries.test.ts` (`21.2 s`, `setup-only-fixture-import`) and
  `tests/application/architecture-boundaries.test.ts` (`15.2 s`, `string-or-comment-only`) — leaving `219` strict files
  (`629.2 s`, `44.8%`). That `40.9 s` difference is classification-only and saves `0.0 s` of test execution.

Post-arc `#2443` comparison over three successful `main` runs after `#2444`–`#2450` landed (`52745199111`, `52746939007`,
`52755040918`, all 5 shards, `N=3`):
- **Critical path (slowest shard median)**: `245.2 s` (`245.2 s` shard-c, `213.2 s` shard-a, `246.3 s` shard-c; `+6.3 s`
  vs `238.9 s` baseline while absorbing a brand-new `179.4 s` 5-seed save/reload continuity gate in `tests/determinism`
  under `#2459`).
- **Per-shard medians (elapsed / merged file wall / worker-summed files / startup+overhead)**:
  `shard-a` 202.2 s / 193.0 s / 352.9 s / 9.4 s; `shard-b` 187.5 s / 166.8 s / 335.3 s / 20.7 s;
  `shard-c` 245.2 s / 218.4 s / 467.1 s / 26.8 s; `shard-d` 192.7 s / 175.0 s / 408.6 s / 17.7 s;
  `shard-corpus` 42.4 s / 30.5 s / 30.5 s / 11.9 s.
- **All tests (summed per-file medians across 1,075 files)**: `1,575.6 s` total (`1,396.2 s` excluding the new `179.4 s`
  `tests/determinism` gate vs `1,404.3 s` baseline — `-8.1 s` across `1,074` pre-existing files). Notable changes:
  `tests/app` `73.5 s → 67.1 s` (`-8.7%`), `tests/storage` `96.4 s → 70.0 s` (`-27.4%`), `tests/systems` `399.2 s → 377.7 s`
  (with domain moves into `tests/domain` `57.2 s`).
- **Historic classifier**: `234` files, `656.9 s` (`41.7%`, `-13.1 s` vs `670.0 s`); strict audit: `224` files,
  `594.8 s` (`37.8%`, `-34.4 s` vs `629.2 s`).
- **Work moved between suites**: `0` files removed from CI; every existing CI check (`world-pressure-notification-volume`,
  `simulation-determinism`, `minor-civ-league-longrun`, `turn-flow-handoff-model`, `aiRound-1069-equivalence`,
  `algorithmic-budgets`) remains in CI while `#2445` window replay and `#2446` `--affected`/`--warm` stay strictly
  opt-in local diagnostics.

## The round that failed (#2310)

`CONQUESTORIA_DUMP_FAILED_ROUND=1` in front of a campaign command keeps the round in which an invariant broke. The file is
`.verification/failed-rounds/<seed>-round-<n>.json`: the error, the state before and after the round, and every decision
the AI made in it with its reasons. Without the variable nothing is written. The state is large, so do not commit it.

## The arena (#1934)

The scorecard grades an AI against itself; the arena makes two AIs play each other. Each arena game is an
ordinary AI campaign (`runAICampaign`, every seat played by the AI) in which the round scheduler's planner and turn
executor are chosen per civilization (`majorRoundOptions`, used by nothing else): two civs play the current tree, two
play a frozen earlier tree. Every seed is played twice with the seats swapped. The winner of a game is the side with
more cities, then population, then completed techs; `currentWinRate` (wins plus half the draws) is the win rate. The
frozen tree is a whole `src/` extracted by `scripts/prepare-arena-baseline.sh <ref>` into `.verification/arena-baseline/`;
`vitest.arena.config.ts` resolves `@/` per tree, so frozen modules only load frozen modules and the two AIs share nothing
but the plain-data state.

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
