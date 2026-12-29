---
paths:
  - "src/domain/production/*wonder*"
  - "src/systems/*wonder*"
  - "src/domain/world/natural-wonders*"
  - "src/systems/wonder-codex/**"
  - "src/systems/wonder-spectacle/**"
  - "src/domain/cities/territory*.ts"
  - "src/domain/cities/city-work.queries.ts"
  - "src/systems/city-capture-system.ts"
  - "src/systems/city-siege-system.ts"
  - "src/systems/city-removal-records.ts"
  - "src/systems/breakaway-system.ts"
  - "src/adapters/ui/*wonder*"
  - "src/adapters/renderer/wonders/**"
  - "tests/**/*wonder*"
  - "tests/systems/wonder-codex/**"
  - "tests/domain/cities/territory.commands.test.ts"
  - "tests/domain/cities/city-work.commands.test.ts"
  - "tests/systems/city-capture-system.test.ts"
  - "docs/wonder-codex-source-ledger.md"
  - "docs/asset-rights-ledger.md"
  - "scripts/codex-image/**"
  - "design/wonder-codex-images/**"
---
# Wonder Content Rules

Legendary- and natural-wonder correctness rules from MR10 (#469). Each is enforced by a generic test that loops over
the *current* roster, so a new wonder is checked automatically. The examples and history behind each:
`docs/rules-rationale/wonder-content.md`.

## Legendary Wonder Gating

- **No `requiredTechs` entry may be from a later era than the wonder's `era`:** availability is tech-gated only
  (`getEligibleLegendaryWonders`), so a later tech makes the wonder unbuildable in its own era. Look up each tech's era
  in `tech-definitions-eras*.ts`. Enforced by `legendary-wonders.catalog.test.ts`.

## Display Name Collisions

- **A wonder's name must not match a building, tech or trainable unit** (`BUILDINGS`, `tech-definitions-eras*.ts`,
  `TRAINABLE_UNITS`). A tech sharing its building's name is a deliberate, unflagged convention. Enforced by
  `natural-wonders.catalog.test.ts`.

## research_count Quest Steps

- **Baselines are automatic:** `createLegendaryWonderProject` snapshots the matching-tech count when questing starts,
  and `getResearchCountProgress` subtracts it, so no wiring is needed. Phrase an explicit description as "Complete N
  **more** X technologies"; `getDefaultQuestStepDescription` does not add "more" for you.

## Natural Wonder Terrain

- **A natural wonder's terrain must be claimable and workable.** `canClaimTile` and `isWorkableTerrain` exclude
  `ocean` except where `tile.wonder != null`; a terrain that gains a similar blanket exclusion needs the same exception.
  For a terrain no existing wonder uses, run the claim and work tests in `territory.commands.test.ts` and
  `city-work.commands.test.ts` first.

## A Wonder Follows Its City (#1755)

- **`completedLegendaryWonders[id].ownerId` is the current holder**, and every effect reads it so. The record is the
  Hall-of-Fame entry and is never deleted, except below.
- **Every path that changes a city's owner calls `handOverCity`** (`city-handover.ts`), which moves the wonders
  (`transferLegendaryWondersForCity`), brings the new owner's spies home (#1934) and takes a one-per-empire project the
  new owner has elsewhere out of the city's queue (#2308): capture, breakaway reconquest and secession, loyalty flip,
  spy incitement, treaty cession. Only `city-handover.ts` imports the wonder transfer
  (`city-handover.test.ts`), so a new path cannot move the wonders and skip the rest ("a wonder follows its city",
  `city-capture-system.test.ts`).
- **A destroyed host city takes its wonder with it** (`removeDestroyedCity`): the record is removed, so the
  wonder can be built again.

## Codex Source Ledger Sync

- **`docs/wonder-codex-source-ledger.md` is a hand-maintained mirror of `wonder-codex/sources.ts`.** A new codex entry
  needs a "Per-Entry Ledger Requirement" row, and a new fact source a "Baseline Source Inventory" row, in the existing
  row shape, with ids, URLs and paths verbatim (`wonder-codex/sources.test.ts` matches literal substrings). Treat it as
  the 7th file beside the six presentation registries.

## Recommended-List Ranking Is Era-Ascending Within A State Tier (by design)

- **`getLegendaryWonderPresentationForCity` sorts by `visibleState` tier, then `era` ascending, then name** before
  `wonder-panel.ts` takes the top 3. A new low-era wonder may legitimately push a higher-era one out of "recommended".
  Do not change the sort; neutralise the new wonder in the test fixture (`tests/adapters/ui/wonder-panel.test.ts` or any
  bounded top-N assertion).

## Codex Images: one pipeline, generated art, no shared stand-ins (#609)

- **New or replaced codex art goes through `scripts/codex-image/codex_image.py`, never by hand:** `scan` (the same
  security checks as the General portrait tool), `preview` (the desktop and phone crops; keep the subject out of the
  top and bottom ~15%), `build` (a fresh size-capped JPEG without metadata, plus
  `design/wonder-codex-images/<id>.provenance.json`). The prompt names no logo or brand and has no text; the original
  is never committed.
- **Register it:** a `WONDER_CODEX_IMAGE_SOURCES` entry (`generatedImage(...)`), the entry's `imageSourceId`, and the
  ledger rows. A video's `fallbackImageSourceId` must still resolve. Record the art in `docs/asset-rights-ledger.md`.
- **Two wonders share an image only deliberately**, with the decision written down; the five groups listed in #609
  must not.

## Adding a New Wonder — Checklist

- [ ] `requiredTechs`: every tech's era ≤ the wonder's own `era`.
- [ ] Display name: zero hits across buildings, techs and trainable units.
- [ ] `research_count` steps: "Complete N more X".
- [ ] Natural wonders on a new terrain: run the claim/work tests first.
- [ ] Codex content: update `docs/wonder-codex-source-ledger.md` in the same change ("Codex Source Ledger Sync").
- [ ] Check `tests/adapters/ui/wonder-panel.test.ts` for top-N assumptions your wonder displaces ("Recommended-List Ranking").
- [ ] Run `yarn test`.
