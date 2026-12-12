# Type-Aware Source Rules Implementation Plan

**Goal:** Deliver the AST and type-aware enforcement requested in [#1980](https://github.com/a1flecke/conquestoria/issues/1980), with reliable editor feedback, CI enforcement, and regression coverage for known bypasses.

**Architecture:** Use ESLint flat configuration and typescript-eslint project service against the existing `tsconfig.json` and Yarn PnP installation. Keep graph boundaries in `tests/app/architecture/rules.ts`. Move source-pattern rules individually, proving each replacement before removing its old grep and regex test. Run all work inline in `codex/1980-eslint-plan`.

**References:** [Typed linting](https://typescript-eslint.io/getting-started/typed-linting/), [project-service troubleshooting](https://typescript-eslint.com/troubleshooting/typed-linting/). Typed linting has a real startup cost and only applies to files included in a TypeScript project.

## First delivery and remaining migration

The first delivery adds the typed lint backend, the exact finding ledger, and
the shared editor/CI entry point. It replaces the state-collection write,
unseeded RNG, and interpolated DOM grep checks and the AI production item-ID
source assertion. The legacy checks below still run, so behavior and path
exemptions remain covered during the migration.

| Remaining legacy check | Replacement to prove before removal |
|---|---|
| Positional city access and city/unit ownership counts | Member-access checks with the existing capital, roster maintenance, persistence, and turn-phase exceptions. |
| Research-progress writes, session state writes, and unpublished adoption | Typed assignment and call checks for the canonical owners. Include computed and aliased access. |
| Tactical and diplomatic caller discipline, unit removal, and Seize gates | Resolve restricted calls and writes through symbols. Preserve owner paths and reviewed exemption comments. Test the rest-destructure and filter/rebuild unit-removal forms. |
| Ordered end-turn presentation | Keep the existing order check until a structural test proves exactly one renderer push before replay and one HUD push after replay. |
| Legacy RNG constants, character hashing, and turn-keyed seed templates | Prove the same domain scope and per-site exemptions, then move the seed checks and ledger together. |
| Catalog imports, domination authority, victory liveness, sprite runtime restrictions | Move import graph edges to their architectural owner or `no-restricted-imports` and keep independent member-access checks for roster-based decisions. |
| Literal player ownership, raw color, dead return fields, bare buttons, sprite dimensions | Use syntax-aware checks and preserve the existing exceptions for sanitized markup, approved button styling, and responsive sprite sizing. |

The remaining TypeScript source-text tests require an inventory of their own.
Keep behavioral and graph tests and replace formatting assertions with tests of
the intended behavior or syntax. The double-assertion findings are tracked by
exact fingerprint. Source changes for their remediation remain owned by #2006.

## Acceptance and scope

- The hooks CI job and edit hook use the same rule definitions and the active worktree's configuration and Yarn PnP map. Errors name file, line, rule, and remediation.
- Every migrated rule has a passing valid fixture and a failing violation fixture. Aliased mutation and `['warhead'].includes(id)` bypasses fail through the real lint entry point.
- The existing source checks remain active until their replacements cover their semantics, exemptions, and callers. No count-based warning budget may conceal a newly introduced violation.
- Deliver in phases if needed. Each partial PR identifies the rules migrated, retains the remaining safeguards, and says which items are outstanding. The final phase removes the delivered plan per the documentation lifecycle rule.

## 1. Establish a reproducible baseline and command contract

**Files:** `package.json`, `yarn.lock`, `eslint.config.mjs`, `scripts/dev.sh`, `tests/hooks/dev-dispatcher.test.sh`, `tests/hooks/verification-config.test.sh`.

- [ ] Confirm current `origin/main`, existing rules, and the 13 double assertions listed by #2006. Inventory each grep pattern in both `scripts/check-src-rule-violations.sh` and `.claude/hooks/check-src-edit.sh`, its exemptions, and its current fixture. Record its intended AST rule and tests in the plan before replacing it.
- [x] Pin `eslint@10.17.0`, `typescript-eslint@8.75.0`, and `eslint-plugin-no-unsanitized@4.1.5`. Resolve and review the lockfile, then confirm immutable install.
- [x] Configure TypeScript and TSX source with project service rooted at the config location. Fixtures use real source paths to exercise project ownership and Yarn PnP from a linked worktree. Keep generated source included when it belongs to the TypeScript project.
- [x] Add a fixed `lint:src` command and `./scripts/dev.sh lint-src` task. An explicit source file runs the same command scoped to its validated real path. The dispatcher accepts no additional arguments.
- [x] Track pre-existing findings by rule, site fingerprint, relative path and occurrence count. Reject new and stale findings, a malformed or missing ledger, and lint errors without a rule. Test line moves, increases and replacements.

## 2. Add type-aware and security rules

**Files:** `eslint.config.mjs`, `tests/hooks/` fixtures and the selected baseline, plus the source files whose findings are corrected.

- [ ] Add fixtures first for `@typescript-eslint/switch-exhaustiveness-check`, `no-floating-promises`, `no-misused-promises`, `no-unnecessary-condition`, and `ban-ts-comment`. Exercise typed discriminated unions, intentionally handled promises, event handlers with explicit promise ownership, legitimate narrowing, and test-only negative TypeScript fixtures. Verify that every failing example fails for its named rule before enabling the rule in CI.
- [ ] Add a `no-restricted-syntax` selector for nested `TSAsExpression` with an inner `TSUnknownKeyword`. Test parenthesized, multiline, and ordinary single assertions. Resolve the 13 current sites through safe narrowing, explicit initialization types, a typed canvas test instrumentation seam, or a justified per-site exception tied to #2006. Preserve legacy saves, streaming fallback, and session initialization behavior. Cover each affected normal path with the existing mirrored domain tests.
- [ ] Enable the unsanitized DOM rule for production source. Test interpolated `innerHTML` and equivalent unsafe assignment, plus `textContent` and `createTextNode` as accepted alternatives. Keep existing input-reliability checks until semantically equivalent promise rules and fixtures prove them.
- [ ] Run the full source lint with deterministic machine-readable output. Fix or baseline each pre-existing finding using its stable fingerprint. Check that a new occurrence fails and that a removed occurrence requires tightening. Measure cold and cached single-file latency and full CI time, including first project-service startup.

## 3. Migrate source rules and prove bypasses

**Files:** `scripts/check-src-rule-violations.sh`, `.claude/hooks/check-src-edit.sh`, `eslint.config.mjs`, local ESLint rule modules if selectors cannot express the behavior, and existing `tests/hooks/` fixtures.

Use the same rule implementation in the edit hook and CI. These first migrations exercise distinct kinds of matching:

| Existing safeguard | Replacement and coverage |
|---|---|
| Direct writes to indexed game-state collections in both shell checkers | Report writes through a state reference and its local aliases. Test bracket access, shadowed names, immutable updates and sanctioned ownership paths. Keep the separate session-publication checks. |
| The source-text test for an item-ID branch in `tests/ai/ai-production.test.ts` | Scope the AST rule to production scoring. Cover comparison and array-membership forms. Keep the behavioral tests for item eligibility and scoring. |
| Interpolated `innerHTML` and `insertAdjacentHTML` in both shell checkers | Prove the DOM plugin reports both sinks and the currently forbidden template interpolation before deleting the paired checks. Keep the existing raw-color sanitizer check until coverage for that separate rule is proven. |
| Direct `Math.random()` calls in both shell checkers | Reject calls including computed property access and handle a shadowed local `Math`. Keep the separate legacy simulation RNG baseline. |

- [ ] Start with direct game-state mutation. Write a fixture for `const alias = state; alias.cities[id] = city`, its direct form, and a permitted write in the canonical state owner. Use type-aware symbol/data-flow logic if a syntax selector cannot prove the alias. Test aliasing, nested properties, shadowed identifiers, and the permitted owner before deleting either grep.
- [ ] Add a semantic fixture for the warhead check covering equality and `['warhead'].includes(id)`, plus an unrelated string and a permitted canonical catalog rule. Implement a targeted local rule if the standard selector cannot cover the shared semantics. Replace the corresponding source-text tests only after this fixture proves both bypass forms.
- [ ] Migrate the remaining inventory one rule at a time. For each rule, preserve allowed paths and rationale, run its red/green fixtures through both single-file and full-tree entry points, delete only its equivalent grep in both scripts, and remove only the redundant source-text test. Keep architecture import-direction checks in `tests/app/architecture/rules.ts`.
- [ ] Handle non-AST workflow checks, such as ordered replay and presentation effects, with the existing dedicated structural mechanism or a clearly owned cross-file check. Keep them until a replacement proves the same ordering and caller constraints. The final grep-script deletion requires an empty inventory and CI/hook call sites switched to lint.

## 4. Wire hooks and CI

**Files:** `.claude/hooks/check-src-edit.sh`, `.claude/settings.json`, `scripts/check-src-rule-violations.sh`, `.github/workflows/deploy.yml`, `tests/hooks/check-src-edit.test.sh` or the existing matching hook fixtures, `tests/hooks/verification-config.test.sh`.

- [x] Resolve hook targets against the payload's worktree and preserve the PostToolUse exit-2 contract for lint or infrastructure errors.
- [x] Test edits in a sibling worktree, paths with spaces, relative paths, files outside `src`, missing files, and both lint outcomes.
- [x] Run typed lint without ESLint's file cache in both entry points. A change to an imported type can change diagnostics on unchanged source.
- [x] Run full-tree lint in the hooks CI job after immutable install and test the workflow wiring. Keep the legacy sweep and `verify:impact` contract.

## 5. Verify and hand off

- [ ] Run the narrow ESLint rule fixtures and corresponding existing hook tests first, then `./scripts/dev.sh hooks`, changed-source rule checks and mirrored tests, `./scripts/dev.sh build`, and the evidence from `./scripts/dev.sh verify-impact`. If default-discovered Vitest files are added, follow the CI shard allocation rule before running the shard-selection test.
- [ ] Demonstrate both requested bypasses fail against the new linter and pass when rewritten safely. Show an unchanged baseline passing and a new violation failing, then remove the synthetic violations.
- [ ] Before a PR, inspect the committed and uncommitted diffs, run the required build and durable suite and confirm its status for the final tree. Record timing and any remaining migration inventory in the PR. Remove this plan and update the manifest when all phases of #1980 ship.
