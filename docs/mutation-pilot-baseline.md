# StrykerJS Mutation Testing Pilot Baseline (#1987)

## Yarn PnP Compatibility Findings

Running `@stryker-mutator/core` (`10.1.1`) + `@stryker-mutator/vitest-runner` under Yarn 4 PnP required five concrete settings, all captured in `stryker.config.mjs`, `vitest.mutation-pilot.config.ts`, and `scripts/run-mutation-pilot.sh`:

1. **Explicit plugin registration**: `plugins: ['@stryker-mutator/vitest-runner']` in `stryker.config.mjs` (PnP has no `node_modules/@stryker-mutator/*` directory to auto-scan).
2. **In-place instrumentation with clean-tree guard**: `inPlace: true` avoids copying the repo out of the PnP worktree; `scripts/run-mutation-pilot.sh` refuses to run on a dirty tracked tree and removes `stryker-setup-*.js` on exit.
3. **Protect executable scripts from backup/restore**: `ignorePatterns` excludes `.yarn/**` and `scripts/**` so Stryker's backup restore does not strip `+x` mode bits.
4. **Scoped Vitest config (`vitest.mutation-pilot.config.ts`)**: Points Stryker at the 19 mirrored unit test files for the six pilot modules (897 tests, ~27s dry run) instead of transitively pulling in heavy simulation suites.
5. **Skip static module-load mutants**: `ignoreStatic: true` avoids mutating top-level registry tables that fail at import time before tests run.

## Pilot Modules & Recorded Baseline

Run manually or weekly (never per push):

```bash
./scripts/run-with-mise.sh yarn test:mutation:pilot
# Or target one module:
./scripts/run-with-mise.sh yarn test:mutation:pilot --mutate src/kernel/hex-utils.ts
```

| Pilot module | Baseline total | Baseline covered | Killed | Survived | No-cov | Notes |
|---|---:|---:|---:|---:|---:|---|
| `src/engine/persistence/migrations/pipeline.ts` | 33.33% | 66.67% | 2 | 1 | 3 | Survivor is defensive `if (!entry) throw` invariant guard for malformed internal registry config. |
| `src/kernel/hex-utils.ts` | 91.67% | 92.77% | 77 | 6 | 1 | 5 survivors (`parseHexKey` incomplete key guard + width-1 wrapped map vertical neighbors) killed by new assertions in `tests/kernel/hex-utils.test.ts`. Remaining 1 (`map.tiles !== undefined`) is a defensive null guard. |
| `src/systems/city-interaction.ts` | — | — | — | — | — | Configured in `stryker.config.mjs`; run via `yarn test:mutation:pilot`. |
| `src/domain/units/movement-validation.queries.ts` | — | — | — | — | — | Configured in `stryker.config.mjs`; run via `yarn test:mutation:pilot`. |
| `src/domain/cities/city.turn.ts` | — | — | — | — | — | Configured in `stryker.config.mjs`; run via `yarn test:mutation:pilot`. |
| `src/systems/faction-relief.ts` | — | — | — | — | — | Configured in `stryker.config.mjs`; run via `yarn test:mutation:pilot`. |
