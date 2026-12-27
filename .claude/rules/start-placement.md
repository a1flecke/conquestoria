---
paths:
  - "src/systems/start-*.ts"
  - "src/systems/homeland-options.ts"
  - "src/engine/worldgen/map-generator.ts"
  - "src/systems/min-cost-assignment.ts"
  - "src/systems/geo-*.ts"
  - "src/systems/geo-data/**"
  - "src/systems/*-start-anchors.ts"
  - "src/engine/setup/game-state.ts"
  - "src/core/types/start-style.ts"
  - "src/core/types/homeland.ts"
  - "src/adapters/ui/homeland-panel.ts"
  - "src/adapters/ui/start-style-copy.ts"
  - "src/adapters/ui/setup-start-flight.ts"
  - "src/adapters/ui/campaign-setup.ts"
  - "src/adapters/ui/hotseat-setup.ts"
  - "src/application/controllers/homeland-panel-controller.ts"
  - "src/application/controllers/campaign-entry-controller.ts"
  - "scripts/generate-earth-maps.ts"
  - "scripts/version-sw-cache.mjs"
  - "tests/systems/start-*"
  - "tests/systems/homeland-*"
  - "tests/systems/geo-*"
  - "tests/systems/fair-start-top-up.test.ts"
  - "tests/engine/worldgen/map-generator.test.ts"
  - "tests/core/homeland-reservation.test.ts"
  - "tests/core/start-style-creation.test.ts"
  - "tests/helpers/geo-*"
---
# Start Placement Rules

Start quality, start style, the turn-1 homeland choice and geographic map data. The full explanations:
`docs/rules-rationale/start-placement.md`; the history: `docs/rules-rationale/game-systems.md` → "Start placement".

## Start quality: one definition for every placer (design 2026-11-25)

- **`start-quality.ts` is the one definition** (`createStartQualityIndex(map, { polarRows })`): a site is judged by its
  own land (water never counts as farmland). `START_FLOORS` has a `major` and a `city-state` row; a placed start never
  fails its row. Tune numbers in that table only, never per map.
- **`start-site-selection.ts` is the one selection** (distance is a hard constraint, the objective is the weakest
  start, the seed draws among near-best layouts). `findStartPositions`, `placeCivilizationStarts` and `placeMinorCivs`
  use it; **a new placer must too**.
- **No silent fallback:** generated maps throw `StartPlacementError` and retry up to `GENERATED_MAP_ATTEMPTS` derived
  seeds before `GameCreationError`; real-world maps return `insufficient-separated-sites`; a city-state with no livable
  site is skipped, never stranded.
- **Real-world capacity is measured** (`geo-start-capacity-data.ts`, regenerated with `UPDATE_GEO_START_CAPACITY=1` on
  `geo-start-capacity.test.ts`) and caps the civilization count. Re-measure after regenerating maps.
- **Real-world map data comes only from `scripts/generate-earth-maps.ts`** (`yarn generate-maps`); land is never
  `coast`, and every homeland snaps to livable land (`geo-map-terrain-quality.test.ts`).
- **True Start** places each civilization at its homeland moved to the nearest livable land; a homeland too close to an
  earlier one is placed by the shared selection. `KNOWN_START_VIOLATIONS` is empty and must stay empty.
- **Enforced by** `start-outcome-matrix.test.ts` (every script × size × mode, solo and hot seat; a two-way ratchet over
  `start-outcome-known-violations.ts`), `start-quality.test.ts`, `start-site-selection.test.ts` and the architecture
  rule on who imports the selection. `start-viability.ts` stays the in-game "is this start trapped" check.

## Start style: Fair / Varied / Wild (#1837, PR #1847)

- **One table, `START_STYLE_RULES` (`start-style.ts`)**: band, pick noise, `preferEven`, preference weight, top-up.
  The floor and distance rules are identical in every style; difficulty never changes placement.
- **Opt-in at the engine:** an absent `GameSettings.startStyle` resolves to `LEGACY_START_STYLE_RULES` (byte-identical
  placement). Solo setup sends Varied, hot seat review Fair; copy is in `start-style-copy.ts`.
- **Civilization preferences** (`startPreferences`, data only) change who gets which chosen start
  (`assignStartsByPreference`, one min-cost assignment), never which sites or the floor. True Start homelands are not
  reassigned.
- **Fair top-up** (`normaliseFairStarts`, own seeded stream) adds up to `FAIR_TOP_UP_MAX_PER_START` resources to starts
  below the median.
- Pinned by `start-style.test.ts`, `start-preferences.test.ts`, `fair-start-top-up.test.ts`,
  `start-style-creation.test.ts` and the style configs of the outcome matrix.

## Turn-1 homeland choice (#1837, PRs #1841 and #1842)

A human may be offered up to three homelands on turn 1, solo and hot seat. The AI never chooses.

- **Options are chosen and reserved at creation** (`selectHomelandOptions`, `reserveHomelands`), and every
  start-relative creation step sees all options, so any choice leaves a legal, fair world. One option means no choice.
- **A boxed-in human may trade starts** with an AI (`assignHomelandRoom`): the set of starts is unchanged, no spacing
  rule relaxes, and a trade is kept only if it strictly helps that human and costs no other human an option. Never
  under True Start.
- **Opt-in at the engine** (`GameSettings.homelandPicker`, absent reads as off); the setup screens default it on. The
  hot seat screen builds overrides only in `currentSettingsOverrides`.
- **The panel** (`homeland-panel.ts`, transient group) is offered once per seat from `showRequiredChoicesIfNeeded` only
  when no required choice is on screen, and closes when the viewer changes or the choice is no longer live.
- **The choice is derived, never a phase:** `getActiveHomelandChoice` is live only on turn 1, with no city, while the
  settler and warrior stand together on the selected option. Add no clearing code and no round phase.
- **One executor:** `confirmHomeland(state, civId, index)` re-checks, moves both units immutably, rebuilds visibility and
  returns a typed `ConfirmHomelandDenial` (`CONFIRM_HOMELAND_MESSAGES`). It touches no other seat.
- Descriptions (`describeHomelandSite`) read only the land within two hexes. Pinned by `homeland-options.test.ts`,
  `homeland-reservation.test.ts`, `homeland-choice.test.ts` and the matrix's `homeland:` configs.

## Start placement: decisions that still hold (#1837)

- **No "re-roll my start" button**; the homeland choice is the player's agency.
- **Out of scope:** retuning terrain yields, changing `canFoundCityAt` or the minimum city distance, and touching
  existing saves (placement runs only at creation).
- **Fair is not "identical":** every style keeps seeded variety, and none may relax the floor or distance rules.
- **A homeland alternate may be across the sea** (owner decision, 2026-11-27). Do not add a same-landmass rule.

## Geographic map data is loaded on demand (#1456)

- **One owner, `geo-map-data.ts`:** `loadGeoMapData(script)` is single-flight and clears a failed flight;
  `getLoadedGeoMapData` throws `GeoMapDataNotLoadedError` rather than substituting a map. Nothing else names the JSON
  files (`geo-map-data-boundary.test.ts`).
- **The loader `fetch`es a JSON asset; never turn it back into `import()`** (a failed dynamic import cannot be retried).
- **A caller that can create a geographic campaign awaits the load first** (`campaign-entry-controller.ts`, the dev
  scenario loader). Start anchors (`*-start-positions.ts`) stay eager.
- **Offline:** the build adds the three JSON files to the service worker precache and fails if one is missing.
- Tests creating a geographic game call `preloadGeoMapData()` (`tests/helpers/geo-map-data.ts`).
