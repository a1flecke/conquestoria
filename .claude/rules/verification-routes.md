---
paths:
  - "scripts/data/verification-routes.json"
  - "scripts/check-verification-routes.mjs"
  - "scripts/run-with-capacity-slot.sh"
  - "scripts/run-playwright.sh"
  - "scripts/run-perf-report.sh"
  - "scripts/run-*.sh"
  - "scripts/*.mjs"
  - ".claude/hooks/*.sh"
  - ".githooks/*"
  - "tests/hooks/verification-routes.test.sh"
  - "package.json"
---

# Verification Routes: Every Way to Start Tests Is Admitted (#2085)

Why: `docs/rules-rationale/hooks-and-tooling.md` → "Verification routes: no unadmitted way to load the host (#2085)".

## Every entry point that starts Vitest or a browser is listed
- A route is a `package.json` script that runs `vitest` or `playwright test`, or a file under `scripts/`,
  `.claude/hooks/` or `.githooks/` whose code does (`vitest run|list`, `playwright test`, `chromium|firefox|webkit.launch(`).
  Each one has an entry in `scripts/data/verification-routes.json`: its `admission`, a `reason`, and for `nested` the
  `via` route that runs it. A new, renamed or removed route updates the manifest in the same change.
- `tests/hooks/verification-routes.test.sh` runs `scripts/check-verification-routes.mjs` (read-only) and fails an
  unlisted route, a stale entry, an admission outside the closed set and a claim whose evidence is missing.

## The admissions, and what proves each
- `lease` — waits for a capacity slot: `hvl_acquire_budget_slot`, `scripts/run-with-capacity-slot.sh` or
  `run-under-host-lease.sh` in its code (a comment does not count). The default for anything suite-sized, a browser or a
  timing measurement.
- `budget` — a measured time budget and a worker cap (`VITEST_MAX_WORKERS`): the edit-time check.
- `nested` — runs only as a step of `via`, which is itself admitted and runs it.
- `ci-only` — a `.github/workflows` file runs it or the package script that runs it.
- `listing` (`vitest list`), `focused` (paths a person names, watch mode), `bounded` (a fixed small set of files, one
  worker) and `diagnostic` (a capture or benchmark script run by hand) carry their size in `reason`; a reviewer judges it.
- There is no "unadmitted". A heavyweight entry point that is not a suite of its own runs through
  `scripts/run-with-capacity-slot.sh <label> -- <command>`: a slot (none on CI), a registered run, never the publication
  mutex.
