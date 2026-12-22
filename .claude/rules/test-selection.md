---
paths:
  - "scripts/run-tests-by-local-tier.sh"
  - "scripts/ci-test-shards.json"
  - "scripts/allocate-ci-test-shards.mjs"
  - "scripts/run-ci-test-shard.mjs"
  - "scripts/verify-merge-gate.mjs"
  - "scripts/data/verification-impact.json"
  - "scripts/test-budget.mjs"
  - "scripts/collect-test-budget-ledger.mjs"
  - "scripts/vitest-test-budget-reporter.mjs"
  - "scripts/data/test-budget-ledger.json"
  - "tests/setup/**"
  - "tests/helpers/sim-timeout.ts"
  - "tests/helpers/heavy-sim-scan.ts"
  - "tests/scripts/test-budget-ledger.test.ts"
  - "tests/scripts/heavy-sim-timeouts.test.ts"
  - ".github/workflows/deploy.yml"
  - "tests/scripts/ci-test-shard-*.test.ts"
  - "tests/scripts/local-test-tier-selection.test.ts"
---

# Test Selection Rules

Split out of `hooks-and-tooling.md` (#2005): the local test selections and the CI shard contract. Why: `docs/rules-rationale/hooks-and-tooling.md`.

## Local selections and CI shards (#608, #1075)

An edit expands to at most ten importer files within 15 estimated seconds. A local publication may expand to 35
within 45 estimated seconds for a clean change consisting only of modified/added TypeScript files with regular,
CI-covered mirrors (`.test.ts` or `.test.tsx`) and/or non-Vitest paths (`docs/**`, root `*.md`, `.claude/hooks/**`,
`.claude/rules/**`, `.claude/settings.json`, `.agents/**`, `tests/hooks/**`, `mise.toml`; when only non-Vitest paths
changed, it narrows to `tests/smoke.test.ts`). Changed tests and mirrors stay selected. Before narrowing,
`scripts/verification-shards.mjs` checks that timings and required shard assignments agree. Every candidate, including
deferred importers and slow tests, needs exactly one assignment. Uncertain coverage falls back to regular. CI also
checks live discovery.
The protected merge gate runs four balanced shards, the dedicated campaign shard and both hook shards. Use `yarn verify:impact` for local
obligations. Manual verification diagnostics in GitHub Actions run campaign and performance suites on demand.
Hosted performance measurements are diagnostic and do not replace calibrated local evidence.

Local selection keeps push feedback practical; CI sharding keeps complete merge coverage. `scripts/run-tests-by-local-tier.sh` owns local selection; `scripts/ci-test-shards.json` is the checked-in CI contract. `tests/scripts/local-test-tier-selection.test.ts` and `tests/scripts/ci-test-shard-selection.test.ts` prove each is disjoint, exhaustive and current.

| Test kind | Location | Local selection | CI selection |
| --- | --- | --- | --- |
| Production unit, system, renderer, or UI test | Mirrored `tests/<domain>/` path | `regular` unless expensive | Exactly one balanced shard |
| Multi-city, multi-era, multi-seed, or long-running simulation | Mirrored domain path; use `tests/simulation/long-horizon/` only when intentionally explicit-run | `intensive-simulations` | Exactly one balanced shard when default-discovered |
| Browser test | `tests/e2e/` | Browser command | Existing browser job; never a Vitest shard |
| Tooling script | `tests/scripts/` | `regular` unless expensive | Exactly one balanced shard |
| Shell hook or workflow contract | `tests/hooks/` | `yarn test:hooks` plus a targeted check | Hooks job; a Vitest contract test also belongs in one shard |

- `yarn test:regular` excludes `SLOW_TEST_FILES`; `yarn test:intensive-simulations` runs only that list (or one
  root-relative focused file). `yarn test` stays complete. CI uses the `test:ci:shard-a`..`d` and `test:ci:shard-corpus` package scripts, never
  paths duplicated in workflow YAML; `test:manifest:*` scripts print the exact lists.
- **The regular selection has a cost ceiling (#2110):** no regular file over 30 s and at most 1,100 s in all, read from
  the CI profile by `local-test-tier-selection.test.ts`. A file over it goes to `SLOW_TEST_FILES` or gets cheaper.
- **Adding, removing or renaming a default-discovered Vitest test:** place it by the table (with a headroom-sized
  timeout if expensive), then run `yarn test:profile:default`, `yarn test:ci-shards:allocate` (four balanced shards plus the dedicated corpus shard) and
  `yarn vitest run tests/scripts/ci-test-shard-selection.test.ts`, and commit the regenerated `scripts/ci-test-shards.json`
  **and** `scripts/data/test-budget-ledger.json` (one command writes both, stamped with one commit). **Never edit
  either by hand**, not even to add one file: the ledger records a digest of the allocation's timings and
  `test-budget-ledger.test.ts` fails a hand-edited one. A typed-in entry hides a test from the budget guard; that is
  how a 7 s test on the 5 s default broke shard D on main (#1993).
- Rebalancing: use CI reporter artifacts and the three-run measurement protocol. When one shard alone is critical,
  keep every other assignment byte-for-byte and divide only that shard (`--fixed-shard-manifest` / `--fixed-shards`);
  never split by file count, raise timeouts or weaken tests. For the #1075 B/D topology, A/C are fixed.

## CI-only jobs and the push gate's scope (#2126)
- `ciOnly` in `scripts/data/verification-impact.json` lists the jobs the local push gate never runs: the
  intensive simulations, `web-smoke`, `security-analysis`, `pirate-audio-reproducibility` and `tauri-macos-build`.
  Each entry records its measured local cost, the local check that still covers it, and its CI failure record.
  `merge-gate` requires every one, so a miss costs a CI round trip, never an unverified merge; `verify:impact`
  still decides what a change needs locally. One exception: when GitHub finds no macOS machine for
  `tauri-macos-build` (no runner, no step run), the gate passes with a warning, and the desktop app is checked on a Mac
  with `yarn tauri:build:mac-app` and `yarn tauri:check:mac-artifacts`. A build that started and failed still blocks.
- `tests/scripts/verification-impact.test.ts` traces the push gate's route and fails a CI-only job that the route
  runs, one that `merge-gate` does not need or reject on failure, and a slow file outside exactly one CI shard.
  Moving a job to CI-only adds an entry; running one locally again removes it.
- The push gate keeps the regular selection (narrowed by #2148 where it can) and the production build, and runs the
  hook suite only when `verify:impact` requires it. Why, with the measurements: the rationale's same heading.

## Heavy tests need a measured, headroom-sized timeout (#608, #2085)
- A test that does real work (simulates turns, cities, eras or seeds, builds games or maps, scans the source tree,
  renders a catalogue, spawns a tool) never relies on Vitest's 5 s default: shared hosts and CI shards run it several
  times slower. Give it `simTimeout(soloWorstCaseMs)` (`tests/helpers/sim-timeout.ts`) with a comment citing the
  measurement. Never raise the global default.
- **Heavy is decided by measurement, not by shape.** `yarn test:ci-shards:allocate` writes every test the profile
  measured above 5 s ÷ 3 into `scripts/data/test-budget-ledger.json` and fails, naming the fix, for any whose declared
  budget is below 3x its profiled time (`scripts/test-budget.mjs`). `tests/setup/test-budget-guard.ts` (every file, via
  `vite.config.ts`) fails a listed test whose declared timeout, read from Vitest, is too small or which no longer
  exists. It never measures time, so it cannot flake; `tests/scripts/test-budget-ledger.test.ts` pins the ledger to the
  shard profile's commit.
- Prefer making a heavy test cheaper over a bigger budget: build shared expensive inputs (a parsed repository, a DOM)
  once per file, inside a test rather than a `beforeAll` (hooks are outside the ledger). The scan in
  `tests/scripts/heavy-sim-timeouts.test.ts` (15+ simulated turns on the default) stays as the write-time net.
