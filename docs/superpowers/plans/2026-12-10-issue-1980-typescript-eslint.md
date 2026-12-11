# Type-Aware Source Rules Implementation Plan

**Goal:** Deliver the AST and type-aware enforcement requested in [#1980](https://github.com/a1flecke/conquestoria/issues/1980), with reliable editor feedback, CI enforcement, and regression coverage for known bypasses.

**Architecture:** Use ESLint flat configuration and typescript-eslint project service against the existing `tsconfig.json` and Yarn PnP installation. Keep graph boundaries in `tests/app/architecture/rules.ts`. Move source-pattern rules individually, proving each replacement before removing its old grep and regex test. Run all work inline in `codex/1980-eslint-plan`.

**References:** [Typed linting](https://typescript-eslint.io/getting-started/typed-linting/), [project-service troubleshooting](https://typescript-eslint.com/troubleshooting/typed-linting/). Typed linting has a real startup cost and only applies to files included in a TypeScript project.

## Acceptance and scope

- The hooks CI job and edit hook use the same rule definitions and the active worktree's configuration and Yarn PnP map. Errors name file, line, rule, and remediation.
- Every migrated rule has a passing valid fixture and a failing violation fixture. Aliased mutation and `['warhead'].includes(id)` bypasses fail through the real lint entry point.
- The existing source checks remain active until their replacements cover their semantics, exemptions, and callers. No count-based warning budget may conceal a newly introduced violation.
- Deliver in phases if needed. Each partial PR identifies the rules migrated, retains the remaining safeguards, and says which items are outstanding. The final phase removes the delivered plan per the documentation lifecycle rule.

## 1. Establish a reproducible baseline and command contract

**Files:** `package.json`, `yarn.lock`, `eslint.config.mjs`, `scripts/dev.sh`, `tests/hooks/dev-dispatcher.test.sh`, `tests/hooks/verification-config.test.sh`.

- [ ] Confirm current `origin/main`, existing rules, and the 13 double assertions listed by #2006. Inventory each grep pattern in both `scripts/check-src-rule-violations.sh` and `.claude/hooks/check-src-edit.sh`, its exemptions, and its current fixture. Record its intended AST rule and tests in the plan before replacing it.
- [ ] Choose mutually compatible versions of `eslint`, `@eslint/js`, `typescript-eslint`, and `eslint-plugin-no-unsanitized` that support the pinned Node and TypeScript versions. Review `package.json` and `yarn.lock` changes before installation, as required by repository policy. Run installation through the repository wrapper. Ensure `yarn install --immutable` succeeds in a fresh worktree.
- [ ] Configure `src/**/*.ts` and `src/**/*.tsx` with `parserOptions.projectService: true` and `tsconfigRootDir` derived from the config file. Restrict typed lint to files in `tsconfig.json`; give fixture/config files a separate syntax-only configuration. Exclude generated `*-map-data.ts`, `dist/`, and generated verification output. Prove imports and project ownership resolve using Yarn PnP from a linked worktree.
- [ ] Add a fixed `lint:src` package script and a fixed `./scripts/dev.sh lint-src` task, with a dispatcher usage entry and a row in `tests/hooks/dev-dispatcher.test.sh`. Provide a separate fixed single-file entry point for the edit hook, validating that its target resolves inside the active worktree's `src/`. Never expose an arbitrary executable or command passthrough through the dispatcher.
- [ ] Record exact pre-existing findings by stable rule ID, relative file path, and normalized source fingerprint in a checked-in baseline. A comparator must fail for a new fingerprint, a raised count, an unknown rule, a duplicate, a stale entry, or a missing baseline. Tighten the baseline when a finding is removed. Test moving a line without changing its finding, introducing a second finding in the same file, and replacing an old finding with a new one at the same line. Document how reviewed exceptions are justified and retired.

## 2. Add type-aware and security rules

**Files:** `eslint.config.mjs`, `tests/hooks/` fixtures and the selected baseline, plus the source files whose findings are corrected.

- [ ] Add fixtures first for `@typescript-eslint/switch-exhaustiveness-check`, `no-floating-promises`, `no-misused-promises`, `no-unnecessary-condition`, and `ban-ts-comment`. Exercise typed discriminated unions, intentionally handled promises, event handlers with explicit promise ownership, legitimate narrowing, and test-only negative TypeScript fixtures. Verify that every failing example fails for its named rule before enabling the rule in CI.
- [ ] Add a `no-restricted-syntax` selector for nested `TSAsExpression` with an inner `TSUnknownKeyword`. Test parenthesized, multiline, and ordinary single assertions. Resolve the 13 current sites through safe narrowing, explicit initialization types, a typed canvas test instrumentation seam, or a justified per-site exception tied to #2006. Preserve legacy saves, streaming fallback, and session initialization behavior. Cover each affected normal path with the existing mirrored domain tests.
- [ ] Enable the unsanitized DOM rule for production source. Test interpolated `innerHTML` and equivalent unsafe assignment, plus `textContent` and `createTextNode` as accepted alternatives. Keep existing input-reliability checks until semantically equivalent promise rules and fixtures prove them.
- [ ] Run the full source lint with deterministic machine-readable output. Fix or baseline each pre-existing finding using its stable fingerprint. Check that a new occurrence fails and that a removed occurrence requires tightening. Measure cold and cached single-file latency and full CI time, including first project-service startup.

## 3. Migrate source rules and prove bypasses

**Files:** `scripts/check-src-rule-violations.sh`, `.claude/hooks/check-src-edit.sh`, `eslint.config.mjs`, local ESLint rule modules if selectors cannot express the behavior, and existing `tests/hooks/` fixtures.

- [ ] Start with direct game-state mutation. Write a fixture for `const alias = state; alias.cities[id] = city`, its direct form, and a permitted write in the canonical state owner. Use type-aware symbol/data-flow logic if a syntax selector cannot prove the alias. Test aliasing, nested properties, shadowed identifiers, and the permitted owner before deleting either grep.
- [ ] Add a semantic fixture for the warhead check covering equality and `['warhead'].includes(id)`, plus an unrelated string and a permitted canonical catalog rule. Implement a targeted local rule if the standard selector cannot cover the shared semantics. Replace the corresponding source-text tests only after this fixture proves both bypass forms.
- [ ] Migrate the remaining inventory one rule at a time. For each rule, preserve allowed paths and rationale, run its red/green fixtures through both single-file and full-tree entry points, delete only its equivalent grep in both scripts, and remove only the redundant source-text test. Keep architecture import-direction checks in `tests/app/architecture/rules.ts`.
- [ ] Handle non-AST workflow checks, such as ordered replay and presentation effects, with the existing dedicated structural mechanism or a clearly owned cross-file check. Keep them until a replacement proves the same ordering and caller constraints. The final grep-script deletion requires an empty inventory and CI/hook call sites switched to lint.

## 4. Wire hooks and CI

**Files:** `.claude/hooks/check-src-edit.sh`, `.claude/settings.json`, `scripts/check-src-rule-violations.sh`, `.github/workflows/deploy.yml`, `tests/hooks/check-src-edit.test.sh` or the existing matching hook fixtures, `tests/hooks/verification-config.test.sh`.

- [ ] Extract the edited file path from hook JSON exactly once, resolve it against the tool call's worktree, and invoke that worktree's fixed lint entry point with caching. Preserve the PostToolUse exit-2 feedback contract and actionable stderr. A missing PnP map, invalid path, parser error, or failed linter must produce clear feedback rather than a silent pass.
- [ ] Test an edited file in a sibling worktree, a path with spaces, a non-source file, a missing file, a passing source file, and a lint violation. Ensure configuration and cache paths stay worktree-local. Verify that normal production changes do not alter another worktree's lint cache.
- [ ] In the hooks CI job, run the same full-tree lint after immutable dependency installation. Add a workflow wiring regression and retain the old source sweep until its last non-migrated rule is replaced. Keep `verify:impact` as the executable authority for required evidence.

## 5. Verify and hand off

- [ ] Run the narrow ESLint rule fixtures and corresponding existing hook tests first, then `./scripts/dev.sh hooks`, changed-source rule checks and mirrored tests, `./scripts/dev.sh build`, and the evidence from `./scripts/dev.sh verify-impact`. If default-discovered Vitest files are added, follow the CI shard allocation rule before running the shard-selection test.
- [ ] Demonstrate both requested bypasses fail against the new linter and pass when rewritten safely. Show an unchanged baseline passing and a new violation failing, then remove the synthetic violations.
- [ ] Before a PR, inspect the committed and uncommitted diffs, run the required build and durable suite and confirm its status for the final tree. Record timing and any remaining migration inventory in the PR. Remove this plan and update the manifest when all phases of #1980 ship.
