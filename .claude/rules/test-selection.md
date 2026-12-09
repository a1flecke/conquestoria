---
paths:
  - "scripts/run-tests-by-local-tier.sh"
  - "scripts/ci-test-shards.json"
  - "scripts/allocate-ci-test-shards.mjs"
  - "scripts/run-ci-test-shard.mjs"
  - "scripts/verify-merge-gate.mjs"
  - ".github/workflows/deploy.yml"
  - "tests/scripts/ci-test-shard-*.test.ts"
  - "tests/scripts/local-test-tier-selection.test.ts"
---

# Test Selection Rules

Split out of `hooks-and-tooling.md` (#2005): the local test selections and the CI shard contract. Why: `docs/rules-rationale/hooks-and-tooling.md`.

## Local selections and CI shards (#608, #1075)

Local selection keeps push feedback practical; CI sharding keeps complete merge coverage. `scripts/run-tests-by-local-tier.sh` owns local selection; `scripts/ci-test-shards.json` is the checked-in CI contract. `tests/scripts/local-test-tier-selection.test.ts` and `tests/scripts/ci-test-shard-selection.test.ts` prove each is disjoint, exhaustive and current.

| Test kind | Location | Local selection | CI selection |
| --- | --- | --- | --- |
| Production unit, system, renderer, or UI test | Mirrored `tests/<domain>/` path | `regular` unless expensive | Exactly one balanced shard |
| Multi-city, multi-era, multi-seed, or long-running simulation | Mirrored domain path; use `tests/simulation/long-horizon/` only when intentionally explicit-run | `intensive-simulations` | Exactly one balanced shard when default-discovered |
| Browser test | `tests/e2e/` | Browser command | Existing browser job; never a Vitest shard |
| Tooling script | `tests/scripts/` | `regular` unless expensive | Exactly one balanced shard |
| Shell hook or workflow contract | `tests/hooks/` | `yarn test:hooks` plus a targeted check | Hooks job; a Vitest contract test also belongs in one shard |

- `yarn test:regular` excludes `SLOW_TEST_FILES`; `yarn test:intensive-simulations` runs only that list (or one
  root-relative focused file). `yarn test` stays complete. CI uses the `test:ci:shard-a`..`d` package scripts, never
  paths duplicated in workflow YAML; `test:manifest:*` scripts print the exact lists.
- **Adding, removing or renaming a default-discovered Vitest test:** place it by the table (with a headroom-sized
  timeout if expensive), then run `yarn test:profile:default`, `yarn test:ci-shards:allocate` (all four shard names) and
  `yarn vitest run tests/scripts/ci-test-shard-selection.test.ts`, and commit the regenerated `scripts/ci-test-shards.json`.
- Rebalancing: use CI reporter artifacts and the three-run measurement protocol. When one shard alone is critical,
  keep every other assignment byte-for-byte and divide only that shard (`--fixed-shard-manifest` / `--fixed-shards`);
  never split by file count, raise timeouts or weaken tests. For the #1075 B/D topology, A/C are fixed.
