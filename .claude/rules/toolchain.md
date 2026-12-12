---
paths:
  - "scripts/run-with-mise.sh"
  - "scripts/build-run-macos-app.sh"
  - "scripts/check-yarn-version-parity.mjs"
  - "package.json"
  - "mise.toml"
  - ".yarnrc.yml"
  - "vite.config.ts"
  - "tests/hooks/run-with-mise-worktree.test.sh"
  - "tests/hooks/build-run-macos-app.test.sh"
  - "tests/hooks/yarn-version-parity.test.sh"
  - "tests/hooks/yarn-install-clean.test.sh"
  - "tests/hooks/yarn-supply-chain.test.sh"
  - "tests/hooks/toolchain-pins.test.sh"
  - ".github/workflows/*.yml"
---

# Toolchain Rules

Split out of `hooks-and-tooling.md` (#2005): the worktree command runner, Yarn version parity, peer dependencies and caches. Why: `docs/rules-rationale/hooks-and-tooling.md`.

## Worktree command-runner contract
- `scripts/run-with-mise.sh` runs everything from the active worktree: its `package.json`, PnP map, scripts, configs,
  sources, hooks and outputs. Never borrow another checkout's `.pnp.cjs` or wrapper; `yarn install` runs here too. Yarn's
  download cache may be shared.
- Never duplicate a package script in the wrapper; put multi-step behaviour in one project script. Keep focused test
  filters root-relative. Cover adapter changes in `tests/hooks/run-with-mise-worktree.test.sh`.
- `mise run macos:run` (`scripts/build-run-macos-app.sh`) runs `yarn install --immutable` then `tauri:build:mac-app`
  through the wrapper; a failed install aborts the build. Pinned by `tests/hooks/build-run-macos-app.test.sh`.

## Yarn version parity (#1460)
- `package.json` `packageManager`, `mise.toml` `[tools] yarn` and `.yarnrc.yml` `yarnPath`
  (`.yarn/releases/yarn-<version>.cjs`) name the same version. Bump all three together, refresh the artifact, and
  reinstall once so the lockfile's `__metadata.version` matches. `scripts/check-yarn-version-parity.mjs`
  (`./scripts/dev.sh yarn-parity`, also in CI's hooks job and `tests/hooks/yarn-version-parity.test.sh`) enforces it.

## Node version parity (#1983)
- `mise.toml`'s `[tools] node` is the one Node version: every `node-version:` in `.github/workflows/*.yml` names it, so
  CI verifies on the Node agents use locally. Bump them together; `tests/hooks/toolchain-pins.test.sh` (hooks job)
  fails otherwise.

## Peer dependency requirements
- Under Yarn PnP the requester provides a peer; for a root dependency that is the root `package.json`. Declare such a
  peer in `devDependencies` pinned to the exact version the requesting toolchain already installed (for example
  `playwright-core` alongside `@playwright/test`), and move the pin when that toolchain is bumped.
- `tests/hooks/yarn-install-clean.test.sh` runs `yarn install --immutable` and fails on any `YN0002`/`YN0086`.

## Dependency supply chain (#1984)
- `.yarnrc.yml`: `npmMinimalAgeGate: 3d` (a newer version is "quarantined", YN0016), `enableScripts: false` (no
  third-party install script runs) and `approvedGitRepositories: []` (no git dependency). Do not loosen them to get a
  package in: wait for the version to age, or pick an older one.
- A package that truly needs its install script gets `dependenciesMeta.<name>.built: true` in `package.json`, with
  the reason in the PR. None does today; esbuild's postinstall only validates its binary (the YN0004 line).
- `tests/hooks/yarn-supply-chain.test.sh` pins all three.

## Vitest cache config
- Vite and Vitest caches stay in this worktree's ignored `.vite/` directory (separate test and non-test
  subdirectories). Never point a worktree at another worktree's cache.
