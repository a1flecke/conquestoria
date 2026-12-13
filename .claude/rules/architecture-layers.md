---
paths:
  - "src/**"
  - "architecture/**"
  - ".dependency-cruiser.mjs"
  - "scripts/architecture/**"
  - "tests/app/architecture/dependency-rules.test.ts"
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
- `architecture/dependency-known-violations.json` lists the violations that existed when the check landed. Entries are
  only ever removed: after fixing one, `./scripts/dev.sh architecture-prune` drops it. No command adds an entry; never
  regenerate the file with `depcruise --output-type baseline`. Until the #2056 G0 guard compares the file with the merge
  base, a grown baseline is caught only in review.
- `./scripts/dev.sh architecture` runs the check, and `tests/app/architecture/dependency-rules.test.ts` runs it inside
  `yarn test`. `./scripts/dev.sh verify-impact` says when it is required.
