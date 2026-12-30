---
paths:
  - "src/domain/cities/tech-*.ts"
  - "src/domain/economy/research-output.queries.ts"
  - "src/domain/production/buildings.catalog.ts"
  - "src/domain/production/trainable-units.catalog.ts"
  - "src/domain/production/legendary-wonders.*.ts"
  - "src/domain/production/*pacing*"
  - "src/domain/production/tech-unlocks*"
  - "tests/domain/production/*pacing*"
  - "src/domain/world/natural-wonders*"
  - "src/systems/national-project*"
  - "src/engine/ai/ai-tech-*.ts"
  - "src/engine/ai/ai-research.ts"
  - "src/engine/ai/ai-city-economy-turn.ts"
  - "scripts/report-research-pacing.ts"
  - "docs/tech-strategic-choice-audit.md"
  - "tests/systems/pacing-*"
  - "tests/systems/helpers/pacing-*"
  - "tests/systems/research-pacing*"
  - "tests/systems/tech-strategic*"
  - "tests/fixtures/research-pacing-characterization.json"
  - "src/domain/economy/trade-route-economy.queries.ts"
---

# Balance: Pacing and Technology Effects

Pacing regression gates for economy-affecting bonuses, and the rules for tech effects and research pacing.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

## Pacing Regression Prevention

- Any MR that adds or activates a new economy-affecting bonus (tech yield, building
  yield, wonder yield, national-project yield) MUST re-run
  `tests/application/pacing-audit.test.ts`'s full-catalog outlier gate before merging.
- If the change shifts a reference-economy era snapshot's output (see
  `tests/systems/pacing-reference-economy.test.ts`), the PR must include the updated
  snapshot numbers and a one-line justification, not just a passing test — this is the
  seam future MRs go through instead of silently drifting pacing the way MR4–6 did
  (see issue #481 for the incident this rule prevents).
- The reference-economy fixture has three views. `'bounded'` and `'maximal'` retain their legacy
  single-city, strictly-prior-era arrival convention: bounded admits only recently gated
  buildings, while maximal admits every eligible building (a completionist playstyle, not a
  corner case). `'representative'` is a diagnostic-only, mixed-age 1/3/5/7/9-city cohort that
  follows the live personal-era resolver and spends a bounded production share on neutral
  infrastructure. It reports aggregate and average outputs; it never supplies runtime AI,
  difficulty, UI, save, or player behavior.
- `RESEARCH_OUTPUT_BY_ERA` targets **`'maximal'`**, never bounded or representative: tuning
  against the lower bounded output would let a completionist empire blow through late-game tech
  far faster than the target window, which is exactly the "feels automatic" failure the pacing
  design doc warns about. The legacy and canonical representative snapshots are pinned by
  `tests/systems/pacing-reference-economy.test.ts`. Do not quietly change which profile
  `RESEARCH_OUTPUT_BY_ERA` targets without updating that file's comments and re-running the
  full outlier gate (era 10-12 tech costs will shift; that cascade is expected, not a sign
  something broke).
- Any representative route-selection, cohort, infrastructure-share, scoring-weight, or
  aggregation-scope change must update the canonical 60% snapshot with a concise justification,
  retain the 50/70% sensitivity invariants, and re-run the full-catalog outlier gate. Do not use
  a representative snapshot change to justify a pacing retune without explicit approval.
- That same test file also gates the era-over-era output growth ratio (currently capped at 3x)
  for both profiles. This is a guardrail against a repeat of the MR13 review finding: a bug in
  building-eligibility logic can silently produce runaway output that only becomes visible once
  it cascades into hundreds of tech-cost changes. If you touch `eligibleBuildingIds` or either
  profile's derivation, this test should be the first thing you check.

### Future-era research pacing checklist (#917)

Before adding an authored technology era, the change must add all of the following in the same
delivery:

- explicit tall, standard, and wide city-count plus infrastructure-share scenario data;
- deterministic aggregate-output pins, including the research-arrival feedback path;
- a complete all-era cost audit and continuity row from `yarn research:pacing-report`;
- useful-lifetime coverage based only on explicit `upgradesTo` edges, with a typed terminal or
  domain-transition reason for every deliberate exception; and
- migration analysis whenever an existing persisted `Tech.cost` changes. A new era alone needs
  no migration, but an old active technology whose cost changes must preserve its percentage
  progress through a new schema migration.

`requireResearchPacingScenario` must fail loudly for an authored era missing this data. Do not
borrow the final known era's profile for a cost recommendation, audit, or report.

## Tech Effects: Strategic Choice, AI Value and Hidden Couplings (#420)

`docs/tech-strategic-choice-audit.md` (generated, pinned by `tests/systems/tech-strategic-audit.test.ts`) is the
per-tech inventory. Working rules that came out of converting flat yields:

- **Replace a flat bonus with an amount-preserving conditional one.** A `+N per city` tech becomes `+N in cities
  with the building the tech is about` (or per such building, per population step, per route), sized so a city that
  made the choice earns what the flat bonus gave it. The science and production reference economy
  (`tests/systems/pacing-reference-economy.test.ts`) feeds `RESEARCH_OUTPUT_BY_ERA`, so a change that moves
  the maximal profile outside the era 10-13 tolerance is a pacing change and needs a decision, not a snapshot edit.
  No shipped tech pays an unconditional percentage any more: the production pair (`mass-production`,
  `parliamentary-reform`) became Factory- and forum/courthouse-conditioned in #1340, and the science pair (`rationalism`,
  `pragmatism`) became per-science-building and 12-building-city rows in #1341. A flat per-building row cannot follow a
  percentage's growth across eras 10-13, so size science replacements against the maximal profile's four-era curve,
  not one era. The `empirePercent` kind remains as vocabulary (tests use synthetic rows).
- **The AI sees a tech's own effect rows.** `evaluateAITechCapabilities` adds `getTechEconomicEffectValue`
  (yield and cost-discount rows, capped at 3) and `getTechCombatEffectValue` (combat rows, capped at 0.5). It is
  state-independent and reads only the public catalog. A new table row is valued automatically; effects owned by
  bespoke code are valued only through the unlocks that carry them.
- **Player-facing text is not an input to pacing (#1319).** A tech's research-pacing scope is its own `pacing`
  block or an entry in `src/domain/research/tech-pacing-scope.catalog.ts` (no default; a tech with neither throws).
  `tests/domain/production/research-pacing.queries.test.ts` pins every tech's band, scope, multiplier and recommended
  cost against `tests/fixtures/research-pacing-characterization.json` and proves rewording `name`/`unlocks` moves
  nothing. A new authored tech must be added to the scope table or given a `pacing` block, and choosing a scope is
  about what the tech is for (military = unit-centred, city = building-centred, empire = otherwise), not its copy.
- **A tech's text must be backed by a mechanic** (`content-description-honesty.md`): the audit lists the claims
  with no table effect and no code owner. `tests/systems/tech-strategic-validation.test.ts` also fails when a
  yield row's label quotes a number its tech text does not (the check that would have caught Arms Control's
  "+5 gold" text over a +2 row), when a condition names a building that does not exist, and when a repeated niche
  appears that is not in its reviewed list.
- **Open follow-ups from the #420 arc:** percentage techs pinned into the reference economy (#1311, done), repeated
  niches (#1315), bespoke-effect AI valuation (#1316), warfare ideas that need their own subsystem (#1317),
  Era 12-13 reference flats (#1318), explicit pacing scope instead of text inference (#1319), AI-round
  economy-call attribution (#1320).
