---
paths:
  - "src/**"
  - "architecture/**"
  - ".dependency-cruiser.mjs"
  - "scripts/architecture/**"
  - "tests/app/architecture/dependency-rules.test.ts"
  - "tests/scripts/architecture-guard.test.ts"
  - ".github/workflows/architecture-guard.yml"
  - ".github/zizmor.yml"
---

# Architecture Layers (#2056)

The target five-layer architecture and its delivery plan are in GitHub issue #2056. This file describes what exists now.

## Layer check
- `architecture/layers.mjs` assigns every `src/` file, by its current path, to exactly one layer: kernel, domain, engine,
  application, adapters or root (`src/main.ts`). Every adapter file belongs to exactly one adapter group: ui, renderer,
  input, audio, storage, platform or devtools. A file that matches no pattern, or more than one, fails the check. Add a
  new file to the layer it belongs to, not to whichever pattern makes the check pass.
- `.dependency-cruiser.mjs` forbids every upward edge between layers (runtime and `import type` alike), every edge from
  one adapter group to another, and every runtime import cycle.
- `architecture/module-rules.mjs` holds the finer module rules (forbidden imports, acyclic groups, sole importers, closed
  leaves), each with a `why`; `architecture/module-rule-compiler.mjs` turns them into dependency-cruiser rules and
  fails a rule whose pattern, importer or allowance has gone stale. How to write one: `caller-discipline.md`.
- `architecture/dependency-known-violations.json` lists the violations that existed when the check landed. Entries are
  only ever removed: after fixing one, `./scripts/dev.sh architecture-prune` drops it. No command adds an entry; never
  regenerate the file with `depcruise --output-type baseline`; the guard below refuses a PR whose copy has an entry the
  base does not.
- `./scripts/dev.sh architecture` runs the check, and `tests/app/architecture/dependency-rules.test.ts` runs it inside
  `yarn test`. `./scripts/dev.sh verify-impact` says when it is required.

## Guard
- `.github/workflows/architecture-guard.yml` judges every PR to `main` with the base commit's copy of the checks
  (`pull_request_target`, a read-only token, no secrets). It installs the base toolchain, then
  `scripts/architecture/guard.mjs` imports only the PR's data into the base tree, and the base's `yarn architecture`
  runs on it. PR files are parsed, never executed, so editing a check, a config or a test in a PR does not change that
  PR's verdict.
- `architecture/guard-paths.txt` lists what the guard imports and protects. `data` paths are taken from the PR merge
  result (symbolic links refused). A `baseline` file is taken from the PR only if it has no entry the base lacks.
  `signed` paths may change only in commits signed by a key in the base's `architecture/allowed_signers`, which only the
  owner can add (#2056 G2). Merge commits in a PR are refused.
- The workflow is the authority only once the owner makes its check required with no bypass (#2056 G3). Until then a
  red guard is a review signal.
