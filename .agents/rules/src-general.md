---
trigger: glob
globs: "**/src/**, **/public/sw.js, **/scripts/version-sw-cache.mjs"
description: "Canonical Conquestoria source-code rules for any edit under src/, plus the service worker."
---

Before editing files under `src/`, read the applicable canonical rules:
- `.claude/rules/end-to-end-wiring.md` — every computed gameplay value must be wired to live UI/rendering.
- `.claude/rules/caller-discipline.md` — prefer structural invariants over "caller must remember" contracts.
- `.claude/rules/spec-fidelity.md` — preserve spec conjunctions, gating, and visible-UI contracts.
- `.claude/rules/architecture-layers.md` — which layer each file is in and which imports the dependency-cruiser check forbids.
- `.claude/rules/immutable-state.md` — game state is an immutable value: write only on an owned `Draft` (`draftOf`), never cast to `Draft`, keep new domain fields `readonly`.
- `.claude/rules/strict-index.md` — the `noUncheckedIndexedAccess` ratchet: handle a lookup that can miss, never `!`/`as` on it.
- `.claude/rules/incremental-mr-completion.md` — avoid dead-end UX and follow partial-MR conventions when slicing work.

Before editing `public/sw.js` or `scripts/version-sw-cache.mjs`, read `.claude/rules/service-worker.md` (caching invariants).

After editing `src/`, run `./scripts/dev.sh verify-impact` to see all required verification (including `scripts/check-src-rule-violations.sh` and mirrored tests).
