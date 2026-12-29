---
paths:
  - "src/**"
  - "architecture/**"
  - ".dependency-cruiser.mjs"
  - "scripts/architecture/**"
  - "scripts/lint/adapter-commands.mjs"
  - "tests/application/architecture/dependency-rules.test.ts"
  - "tests/application/architecture/context-rules.test.ts"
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
- `architecture/dependency-known-violations.json` held the violations that existed when the check landed. It is empty
  now (#2056), so any new upward or adapter-to-adapter import fails outright. Entries are
  only ever removed: after fixing one, `./scripts/dev.sh architecture-prune` drops it. No command adds an entry; never
  regenerate the file with `depcruise --output-type baseline`; the guard below refuses a PR whose copy has an entry the
  base does not.
- `./scripts/dev.sh architecture` runs the check, and `tests/application/architecture/dependency-rules.test.ts` runs it inside
  `yarn test`. `./scripts/dev.sh verify-impact` says when it is required.

## Domain contexts (#2056 Phase C)
- `architecture/context-map.json` says which bounded context each domain file belongs to. `contexts` is ordered lowest
  first and `dependsOn` names only lower contexts; `backlog` lists every import that points up the order, with a
  suggested `cut`. `src/core/` is the shared state for now. `./scripts/dev.sh architecture-contexts` compares the map
  with the source.
- Contexts move one at a time from `src/systems/` to `src/domain/<context>/` (`world`, `civs`, `research`, `networks` and `resources` have). Once a context has moved,
  `architecture/context-rules.mjs` enforces:
  - Other code imports it only through its `index.ts`. `src/core/types*` may import its `*.types.ts`. Tests may import
    the file they test.
  - It imports only the contexts in its `dependsOn`, wherever those still live.
  - Every file is named for its one role: `<name>.<role>.ts`, with role `types`, `catalog`, `queries`, `rules`,
    `commands`, `turn` or `view`. Types, catalogs, queries and views never import rules, commands or turn files.
- Export from `index.ts` only what other code uses; knip reports the rest.
- Display content (art choices, palettes, animation recipes, media, encyclopedia text) is not a game rule. It lives in
  `src/application/view-models/`, where every adapter can read it, as `view-models/wonders/` does. What a player is allowed
  to know stays in the domain as a `.view.ts` file.

## Adapters call no commands (#2056 B6)
- The source lint rule `conquestoria/adapter-commands` rejects an adapter that imports a domain or engine function
  returning a new game state (by type, so a new command is covered without a list). Call it from a `src/application` controller
  or view-model and hand the adapter the result. Reads stay direct. It has no baseline; do not add one.

## Guard
- `.github/workflows/architecture-guard.yml` judges every PR to `main` with the base commit's copy of the checks
  (`pull_request_target`, a read-only token, no secrets). It installs the base toolchain, then
  `scripts/architecture/guard.mjs` imports only the PR's data into the base tree, and the base's
  `yarn architecture --guard` runs on it. Guard mode reports rule shape, layer assignment and new violations only;
  rule hygiene (an allowance nothing uses, a pattern matching no file, a fixed violation still listed) is the PR's own
  CI, against its own rules, so removing an import never fails the guard. PR files are parsed, never executed, so editing a check, a config or a test in a PR does not change that
  PR's verdict.
- `architecture/guard-paths.txt` lists what the guard imports from the PR. `data` paths are taken from the PR merge
  result (symbolic links refused). A `baseline` file is taken from the PR only if it has no entry the base lacks.
  Everything else (the checks, `architecture/`, `.dependency-cruiser.mjs`, `tsconfig.json`, the workflow) always comes
  from the base, so a PR's edit to them takes effect only for later PRs, once merged; review such a diff with that in
  mind. Merge commits in a PR are refused. The owner chose no commit signing (#2056).
- **Changing an allowance** takes two PRs, each green: a rules-only PR lists the new importer or allowance as pending
  (`pendingImporters` on `only-imported-by`, `pendingAllowed` on `allowed-imports`: allowed, exempt from the unused
  check); the next PR moves the code, promotes it and drops the old one. A pending entry already in use fails the
  local check, so none outlives its second PR. The loosening is the rules-only diff: review it as one.
- The workflow is the authority only once the owner makes its check required with no bypass (#2056 G3). Until then a
  red guard is a review signal.
