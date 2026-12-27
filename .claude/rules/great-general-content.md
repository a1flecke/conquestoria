---
paths:
  - "src/**/*general*"
  - "src/adapters/ui/selected-unit-info*.ts"
  - "src/application/controllers/map-pending-intent.ts"
  - "src/adapters/audio/sfx-catalog.ts"
  - "tests/**/*general*"
  - "scripts/generate-general-command-sfx.sh"
  - "scripts/portrait-pixelate/**"
  - "public/images/generals/**"
  - "design/general-portraits/**"
---

# Great General Content Rules

How to add or edit **authored** Great General roster content (#886).

Two separate layers, do not merge them:

| Layer | File | Purpose |
|---|---|---|
| `descriptor` (one line) | `src/systems/great-general-definitions.ts` | Compact chooser / HUD surfaces. Keep it a single sentence. |
| `GeneralProfile` (rich) | `src/systems/great-general-profiles.ts` | Biography, facts, context, source notes. Rendered in one collapsed `<details>` in `selected-unit-info.ts` (`summary` + facts + `context` + `From: {loreWork}`; **`sources` never shown**). #887 Hall of Fame is a further planned consumer. Never rendered in a compact/always-visible panel. |

Do **not** move biography prose into `descriptor`, and do not delete the concise
`descriptor` when adding a profile.

Length bounds (enforced by `great-general-profiles.test.ts`): `summary` <= 340
chars, each `fact` <= 200 (one sentence, ends with `.`), `context` <= 320. No
`http(s)://` in any player-facing string. Every `summary` / `fact` / `context`
must be unique across the whole catalog — no copy-paste between Generals.

## Profiles are static, non-mechanical, save-free

- `GeneralProfile` lives only in `great-general-profiles.ts`. It is **not** a
  field on `GeneralDefinition` — that keeps it off `GeneratedGeneralIdentity`
  (#888), so generated officers structurally cannot carry one, and keeps it out
  of every save (`generatedGenerals` is the only persisted General data).
- Nothing in a profile may affect gameplay. No bonuses, traits, cooldowns, unit
  or civ modifiers keyed off profile content. Unique General mechanics are
  **#885's** scope and must stay independent of this data.
- Adding a profile requires **no** save migration and **no** `SAVE_VERSION` bump.
  If that ever stops being true, you are doing it wrong.

## Historical vs lore

Every authored entry is classified in `EXPECTED_KIND` in
`tests/systems/great-general-profiles.test.ts`. A new roster entry fails that test
until it is classified there **and** given a profile.

### `kind: 'historical'` — a real person

- Plain language a 7-to-43-year-old can follow; neutral tone (no hero-worship, demonising, nationalist framing,
  glorified atrocity or sanitised context); no gratuitous gore or body counts.
- 1 summary, 2–4 facts (one sentence each; the length bounds above), optional short `context`.
- **>= 2 authoritative sources** (national museum/archive, Britannica, scholarly or military-history institution,
  primary-source collection). Never blogs, SEO sites, listicles, fandom wikis, social media or AI-generated articles;
  Wikipedia is for orientation only, never a `sourceNote`.
- Verify every concrete claim against a source; drop a vivid claim you cannot support. Hedge disputed or legendary
  material in the text ("according to tradition…"). Avoid quotes; never an apocryphal one.

### `kind: 'lore'` — a fictional or legendary figure

- Established canon only; never invent sweeping new canon or fabricate citations. Set `loreWork`; `sources` is
  normally `[]` (a legend with real scholarship about it, like Ragnar Lothbrok, may cite that and stays `lore`).
- Never present lore as history; say where a book and a famous adaptation differ.
- Entries original to this game omit `loreWork`, keep `sources: []`, join `GAME_ORIGINAL_LORE_IDS`, and stay short
  and honest about being placeholders.

## Roster governance (from #544 §13, still in force)

- **No Nazi figures** (Germany uses Frederick the Great). **Genghis Khan is allowed.**
- A materially controversial *new* historical figure needs maintainer review. Report a problematic current entry
  separately; never silently remove or swap it.

## Rendering safety

Profile text is plain data. Any future surface that displays it must use
`textContent` / `createTextNode()` (never `innerHTML`), must not introduce a
markdown parser for General facts, and must not surface raw `sourceUrl`s as
player-facing copy — source notes are provenance for audit.

## Presentation identity: one resolver, original crest art (#889)

The look is a third layer: `getGeneralPresentation` / `getGeneralIdentityForUnit`
(`great-general-presentation.ts`, pure, never persisted) and the crest art (`general-portrait-glyphs.ts`,
`createGeneralPortrait`, `createElementNS` only). Tables and detail: `docs/rules-rationale/great-general-content.md`.

- **Every surface asks the one resolver** (chooser, selected-unit panel, command previews, Hall of Fame). Never read
  `portraitIcon` for display; it survives only as `fallbackIcon` and in saves.
- **A new authored General needs one `AUTHORED_CRESTS` row** (`great-general-presentation.test.ts` fails on a missing,
  stale or duplicate `(motif, shape, primary colour)`); a new motif is one `GENERAL_GLYPHS` entry. Generated officers
  (#888) never carry an authored crest.
- **Honesty:** crests are heraldry, never called portraits, likenesses or historical imagery.
- **Retirement** queues one `GeneralRetirementMomentItem` for the viewing owner through
  `CeremonyCoordinator.enqueueGeneralRetirement` (deduped, dropped on hot-seat handoff, no-op after victory).

### Ability moments (#889)

Presentation only: nothing here changes a mechanic, charge, cooldown or save.

- **What happened** is `describeGeneralAbilityMoment(kind, before, after, generalUnitId)`, derived from the markers the
  command wrote (`rallyProtectedThisRound`, `seizeGrantedBy`, `lastStandHold`, `City.breach`); a command that changed
  nothing is `null` and is never celebrated.
- **Human:** `general:command-used` is emitted **after** `session.commit`; only the viewing owner sees it; a hot-seat
  handoff drops the map effect. **AI (#1522):** `general:ai-command-used` on the AI round bus shows an effect only where
  the viewer can see the General's hex, filters affected hexes to visible ones, and shows no toast, name or text. An
  unseen, ineffective or refused command produces nothing.
- **Drawn** by `general-ability-effects.ts` (one distinct shape per ability plus a reduced-motion variant; the timeline
  owns time). `drawLastStandHoldMarkers` and `drawBreachedCityMarkers` are state-derived and show only what the viewer
  can see.
- **Heard** through `SfxDirector` + `GENERAL_COMMAND_SFX` under the same visibility and `canPresentTo` gating; cues are
  built by `scripts/generate-general-command-sfx.sh` and credited in `AUDIO-CREDITS.md`. Recruitment stays silent.
- **A new ability** adds a `GeneralAbilityKind`, its effect (distinct shape plus static variant) and a `touchedUnits`
  row; never a General-ID branch.

### Portrait images (#889)

One `great-general-portraits.ts` row per General, files in `public/images/generals/`; generated officers never get one.

- **Sources, only these:** a **public-domain** Wikimedia Commons painting or engraving, or an image generated from an
  original description that names no existing character or person (a type, with "no likeness intended"). Never
  CC BY-SA / NC / unknown-licence files, fan art or film stills. Drop a prompt that keeps failing rather than ship it.
- **Scan before use, ship only the re-encode:** `python3 -I scripts/portrait-pixelate/portrait_pixelate.py scan <file>`,
  then `build <spec>` (specs in `scripts/portrait-pixelate/specs/`, originals via `PORTRAIT_SOURCES_DIR`). Never commit
  the original; record its hash, URL, author, licence, scan result and any prompt in
  `design/general-portraits/<id>.provenance.json`.
- `great-general-portraits.test.ts` pins the file shape and size, the provenance hash, the licence wording and that no
  file exists without a row; a new authored General fails it until a portrait decision is made.
- **Honesty:** never claim a likeness. Open licence questions about generated images are recorded in the rationale doc;
  resolve them before a release.
