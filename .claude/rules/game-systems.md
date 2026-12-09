---
paths:
  - "src/systems/**"
  - "src/core/**"
  - "src/ai/**"
  - "src/storage/**"
---

# Game Systems Rules

## Deterministic Simulation RNG (#1021)
- NEVER use `Math.random()` in simulation code — the only exception is `src/audio/sfx.ts`, which is UI/audio randomness, not simulation state.
- NEVER hand-roll a new LCG (`s = s * <constant> % 2147483647`, or any similar recurrence) or seed one from `turn` plus a `charCodeAt(0)`/`charCodeAt(N)` truncation of an id. Every normal unit id in this codebase starts with `unit-`, so `unit.id.charCodeAt(0)` is `117` for **every** unit in the game — that exact collision is what shipped as #983.
- **Use `createSimulationRng(state, key)`** (`src/systems/simulation-rng.ts`) for any new deterministic simulation draw. It reads `state.gameId` and `state.turn` itself — a caller never supplies either — and takes a `SimulationDomainKey`: `{ domain: string, actorId?, targetId?, eventId?, ordinal? }`, requiring at least one of `actorId`/`targetId`/`eventId`/`ordinal` (a bare `{ domain }` is a compile error). Use **full entity ids** (`unit.id`, `civId`, `mc.id`) — never a substring or character code of one. Add an explicit `ordinal` whenever the same domain can draw more than once for the same actor/target/event in a single turn; otherwise those draws alias onto the same stream.
- A source rule (`scripts/check-src-rule-violations.sh`, mirrored in `.claude/hooks/check-src-edit.sh`) rejects any **new** hand-written LCG constant (`16807`, `48271`, `1664525`, `104729`, `92821`, `99991`, `73937`, `65599`, `7919`, `31337`), literal-index `charCodeAt(N)`, or turn-keyed `createRng(\`...${state.turn}...\`)` template seed omitting `gameId` (#1830) under `src/systems`, `src/ai`, `src/core`. Pre-#1021 occurrences are tracked by exact `path:line` in `.claude/rng-legacy-baseline.txt` (see that file's header for what a baseline entry does and does not mean — some are genuine debt for #982 to convert, some are already-correct code kept out of the rule's way); the two exceptions to the rule entirely are `src/systems/map-generator.ts` and `src/systems/river-system.ts` (map generation, seeded once from the campaign seed string before `gameId` exists — keying it to `gameId` would be circular, not stronger) plus `src/systems/seeded-lcg.ts`, `src/systems/simulation-rng.ts` and `src/systems/deterministic-hash.ts` themselves (the canonical implementations).
- Whenever a simulation caller passes a seed string into a legacy helper (`attemptInfiltration`, `attemptSweep`, `processInterrogation`, `processSpyTurn`, `createSpyFromUnit`), include `${state.gameId ?? 'legacy'}` alongside `state.turn` so two campaigns never share identical rolls on the same turn (#1830).
- **Deterministic string hashing comes from one place: `src/systems/deterministic-hash.ts` (#1234).** It is import-free and holds one function per exact historical variant (`rolling31Signed`, `rolling31UnsignedByCodePoint`, `fnv1a32`/`fnv1a32Raw`, `fnv1a32CodePointLead`/`…Raw`, `lehmerFoldByCodePoint`, `djb2XorUnsigned`); the variants differ in start value, signedness and how the string is walked, so a seed from one is not a seed from another. Never hand-roll another copy, never "normalise" one variant onto another, and never change one in place — that moves every stream keyed on it. `tests/systems/deterministic-hash.test.ts` pins each variant against a verbatim copy of its old loop plus literal goldens, lists every site that delegates, and fails on a new hash loop (a character read plus hash arithmetic) outside the leaf; `src/storage/migrations/steps/**` is frozen history and excluded. The leaf is exempt from the LCG/`charCodeAt` source rule below because it is the canonical implementation.
- Distinct from simulation RNG, and never conflated with it: **`createPlaythroughId`** (`src/core/game-state.ts`) is deliberately `Date.now()`-salted per-playthrough identity (save-slot bookkeeping), not simulation state — conflating the two was itself a fixed bug (see that file's doc comment). **Audio/UI randomness** (`src/audio/sfx.ts`) is out of simulation determinism entirely.
- Combat, AI decisions, and map generation must all be reproducible from a seed. Two campaigns created with the same explicit seed must reach the same `gameId` and produce identical outcomes for every converted stream; two different seeds must diverge.

## Deterministic Simulation Contract (#1004)

"Deterministic" in this codebase means four things, each with a permanent regression in the intensive-simulations local selection (`tests/app/simulation-determinism.test.ts`, plus `determinism-guard.test.ts` and `simulation-rng*.test.ts`):

1. **Same seed + same commands ⇒ equivalent whole state.** Two games from one seed driven through the same command sequence land in the same simulation state; two different seeds diverge meaningfully.
2. **Save/reload continuity.** Run N rounds → save → load → continue M rounds ⇒ the same state as an uninterrupted N+M run. Loading a save mid-game must not move the trajectory.
3. **Deterministic AI.** Given the same seed and state, the AI makes the same decision (same `traces`) and reaches the same resulting state — in-process and across a save/reload boundary (`opponentAI` is persisted and must reconstruct identically).
4. **Domain-stream independence.** Adding or draining randomness in one `createSimulationRng` domain must not shift any other domain's output. This is why keyed streams (above) are structurally required, not merely tidy.

- **Compare simulation states only through the canonical helper** `assertSimulationEquivalent` / `firstSimulationDivergence` (`tests/helpers/deterministic-state.ts`). It strips exactly `playthroughId` (deliberately `Date.now()`-salted) and `saveSchemaVersion` (persistence metadata) and deep-compares everything else, reporting the first divergent path. Do **not** hand-roll a `JSON.stringify(a) === JSON.stringify(b)` comparison with its own ad-hoc field carve-out, and do **not** add an exclusion to that helper to make a test green — a divergence on any other field is a real determinism or save-normalization bug to investigate. It rejects `Map`/`Set`/`Date` outright rather than comparing them: those have no own enumerable keys, so a record walk would report two different values as equal, and simulation state must be plain and JSON-serializable anyway.
- Heavy whole-simulation determinism tests belong in `SLOW_TEST_FILES` (`scripts/run-tests-by-local-tier.sh`) with a headroom-sized timeout, never in the regular local push gate; assign them to exactly one CI shard as well.

### Game creation must produce load-canonical state

Auto-save fires on game creation, and `normalizeLoadedState` runs on both the save and the load side. So anything the load path derives or defaults that `createNewGame` / `createHotSeatGame` does **not** is a field where **the game plays differently before its first reload than after it** — a bug the player experiences as "my save changed my game". #1004 found three:

- **`saveSchemaVersion`** was unstamped, so a fresh game read as schema 0 and its first autosave replayed the entire historical migration chain over it (re-rolling late resources under a different RNG key, retiming in-flight research). Both creation functions now stamp `CURRENT_SAVE_SCHEMA_VERSION` (`src/storage/save-schema-version.ts`).
- **`regionKey`** was only tagged by the balanced/single-continent generators, so a `'procedural'` map (the default) had none until `normalizeLandmassKeys` added them on load — which silently disabled `colonial-charter`'s foreign-landmass founding bonus and the entire land-resurgence threat system for a never-reloaded session. Now tagged at creation.
- **`regionKey` follows the horizontal seam.** `tagLandmassRegions` floods across the wrap, so one landmass is one tag; comparing two tiles' `regionKey` is a valid "same landmass?" check. It used to stop at the edge, splitting every seam-crossing landmass into two tags (a home-continent city across the seam earned the foreign-landmass founding bonus); schema 41 (`landmass-seam-tags`) re-tags older saves and moves records keyed by an old tag.
- **`opponentAI.pressureByCiv`** was left empty by `createEmptyOpponentAIState` and backfilled per living human on load. Now normalized at creation.

**Rule:** when you add a field that a load-path normalizer derives or defaults, set it at creation too — or prove in a test that leaving it absent is behaviourally identical. `tests/storage/new-game-completeness.test.ts` holds the ratchet (the exact set of fields load still adds to a fresh game) plus the per-field default contract; a new entry there needs a written justification. Note that `normalizeLandmassKeys` only re-tags when a key is **missing**, so a creation-time tag that is wrong is never repaired — tag only from data that cannot change afterwards (terrain is immutable after generation).

### Save schema version and the migration registry move together

`CURRENT_SAVE_SCHEMA_VERSION` lives in the dependency-free leaf module `src/storage/save-schema-version.ts` (so `src/core/game-state.ts` can stamp it without importing the migration graph) and is re-exported from `save-migrations.ts`. Adding `SAVE_MIGRATIONS[N]` **must** bump it in the same change: otherwise `migrateSaveToCurrent` never runs the new migration *and* every new game is stamped below it. `tests/storage/save-migrations.test.ts` → "save migration registry integrity (#1004)" enforces the coupling, no-gap coverage of `1..CURRENT`, and that both modules export the same value.

### A persistent `GameState` shape change needs a migration or a proof it does not (#1006)

"Persistent `GameState` shape" = any field that is serialized into a save (everything on `GameState` except the few deliberately-transient bits). Adding, removing, renaming, retyping, or changing the required/optional-ness of one is a **save-compatibility change**, and every one of them must ship with **one of**:

1. **An ordered migration + a migration test.** A numbered `SAVE_MIGRATIONS[N]` entry (bump `CURRENT_SAVE_SCHEMA_VERSION`, per the section above) *plus* a well-formed matrix case in `tests/storage/fixtures/save-compat/manifest.ts` for source version `N-1`, and — if the migration only exists to scrub hand-edited corruption — a `malformed-repair` case too. `tests/storage/save-compat-coverage.test.ts` (regular local selection) fails if the version bump lands without the manifest entry.
2. **A written proof + test that the change is safely additive.** The field is optional, every reader already tolerates its absence (`?? default` / optional chaining), and a test demonstrates a save that predates the field loads and processes a turn unchanged. `tests/storage/new-game-completeness.test.ts` (the load-canonicalisation ratchet) and the matrix's own "strip the field for pre-CURRENT source versions" coverage are where that lives — extend them rather than asserting it ad hoc in a comment.

### Save compatibility is three registries, not one pile (#1023)

`src/storage/save-migrations.ts` is **composition only**. The mechanisms live in `src/storage/migrations/`, each with a written admission criterion, and each entry states its own reason:

| Registry | Admission criterion | When it runs |
|---|---|---|
| `ordered.ts` → `ORDERED_MIGRATIONS` | The persisted shape changed at schema N, and a save below N cannot be read correctly without this transformation. | Once each, in ascending order, only for saves below current. |
| `compatibility.ts` → `COMPATIBILITY_NORMALIZERS` | A safe default or idempotent shape conversion for an optional/additive field that is legal to be absent at every version, and every reader tolerates its absence. | Unconditionally, every load. |
| `repair.ts` → `CORRUPTION_REPAIRS` | Drops or repairs structurally impossible data the game itself never writes — hand-edited, truncated, externally-produced. | Unconditionally, every load. |

- **Do not let these substitute for one another.** Adding a default to `COMPATIBILITY_NORMALIZERS` instead of writing an ordered migration is cheaper, works, and hides the fact that a version step was never written — that is the exact failure #1023 exists to prevent. `tests/storage/save-persisted-shape-ratchet.test.ts` fails when a persisted field appears with no version bump and no written exemption.
- **A corruption repair that fires on a save the game wrote is a bug in the writer**, not a reason to keep the repair.
- A pass may be in two registries, but only with `alsoOrderedMigration: { version, why }`. `save-migration-registries.test.ts` detects undeclared dual registration by **function identity**, not by id.
- The unconditional pass order lives in `migrations/pipeline.ts` and is the pre-#1023 tail order **verbatim** — several passes read fields an earlier pass defaults, so regrouping by registry would be a behaviour change dressed as a refactor. Add a new pass to the order deliberately.
- `docs/save-compatibility.md` is **generated** from the registries (`UPDATE_SAVE_COMPAT_DOC=1 yarn vitest run tests/storage/save-migration-registries.test.ts`) and test-enforced, so the list cannot drift from the code. Never hand-edit it.
- Behaviour changes to this seam are gated by `tests/storage/save-migration-equivalence.test.ts` — per-top-level-key golden digests of `migrateSaveToCurrent` for every compatibility-matrix fixture. A refactor must never need `UPDATE_MIGRATION_GOLDEN=1`; a deliberate change must justify every moved digest in the PR.

The full `migrate → normalize → run a few rounds → save → reload → shared invariant validators` sweep across every representable version is `tests/storage/save-compat-matrix.test.ts` (intensive-simulations local selection). The shared validators it asserts (`tests/helpers/save-state-invariants.ts`: bilateral war, city + unit rosters, cargo reciprocity, eliminated-civ entities) are the minimal structural contract a migrated save must still satisfy; the dedicated invariant issues (#995 / #997 / #1000 / #1001) own making each exhaustive. Do **not** assert `migrated.saveSchemaVersion === CURRENT` and stop — that proves the migration *ran*, not that the result is playable.

### Load-time territory recompute must match live attrition (#1092)

`normalizeLoadedState` calls `recalculateTerritory` (`city-territory-system.ts`) with
`reason: 'load'`, and every load-path caller must produce the **same** tile ownership a
continuous, never-reloaded run would have at that exact point — otherwise save/reload
stops being simulation-equivalent (clause 2 of the Deterministic Simulation Contract
above), specifically for territory.

- `preserveForeignHolders: true` has two genuinely different callers with two genuinely
  different intents, and they must never share one unconditional boolean again:
  - **`reason: 'founding'`** (`city-founding-system.ts`) means "a brand-new city's claims
    must never immediately steal already-claimed foreign land" — a permanent game-balance
    rule (prevents a settle-next-to-your-neighbor land grab). This is unconditional and
    correct as-is; do not touch it.
  - **`reason: 'load'`** (`save-manager.ts`) exists to repair a **structurally impossible**
    persisted state a hand-edited or otherwise malformed save can contain — some city's
    `ownedTiles`/`workedTiles` names a tile whose recorded `owner` disagrees with that
    city (live play can never produce this: `recalculateTerritory` always writes a tile's
    `owner` and the winning city's `ownedTiles` together, atomically, from the same
    resolution pass).
- Before #1092, `reason: 'load'` applied the exact same unconditional protection as
  founding — so a border tile with **no** contradiction to repair, whose ownership would
  legitimately flip under the live `'turn'` recompute (a stronger neighbor's claim finally
  overtaking a weaker one through ordinary attrition), instead froze to its previous owner
  on every save/reload. Only reachable once AI civs have contested, closely-packed
  borders — #1064's expansion fix made that common for the first time, which is how this
  was found.
- The fix: `recalculateTerritory` computes `findContradictedForeignHolderTiles` (which
  cities' `ownedTiles`/`workedTiles` actually disagree with the map) **only** when
  `reason === 'load'`, and narrows `preserveForeignHolders` to exactly those tiles for
  that call. A tile with no contradiction falls through to the same strongest-claim
  comparison (with `preserveCurrentHolderOnTie`'s hysteresis) the live `'turn'` path uses.
  `founding`/`capture`/`raze`/`turn` are completely untouched by this narrowing.
- `tests/systems/city-territory-system.test.ts`'s `#1092` describe block pins both halves:
  an uncontradicted overlap flips identically under `reason: 'load'` and `reason: 'turn'`;
  a genuinely contradicted tile still gets repaired. Do not "fix" a future load-time
  territory bug by widening `preserveForeignHolders` back to unconditional — that
  reintroduces this exact divergence.
- Fixing #1092 (alongside #1065's separate `lastNotifiedStatusByCiv` fix) uncovered two
  further, unrelated, pre-existing save/reload divergences masked underneath it:
  `nationalProjectChoices` (#1098, fixed — see "Game creation must produce load-canonical
  state" above) and `pirates.intelByCiv` (#1099, fixed — see below). Neither was
  territory-related.

### A pirate intel record can be valid with no observed headquarters (#1099)

`normalizePirateIntel` (`save-manager.ts`) used to require `lastKnownHeadquarters` on
every non-`'rumor'` `PirateFactionIntel` entry, silently dropping the whole entry
(`continue`) otherwise. That assumption was wrong: `refreshPirateIntel`
(`pirate-presentation.ts`) legitimately creates a `'sighted'` (or `'tracked') entry with
**only** `observedUnitIds` and no `lastKnownHeadquarters` whenever a civ has seen a
faction's ships but never its actual headquarters/base — `PirateFactionIntel.
lastKnownHeadquarters` is optional for exactly this reason.

- **Why this only ever showed up after a *second* save/reload.** The drop happens at
  load time, and a fresh game has no such entry yet — a civ needs several turns of live
  play to ever create one (`discoveredRound`/`lastUpdatedRound` well after game start).
  So the very first save/reload of a long campaign never encounters this shape; the
  entry only exists — and only gets silently dropped — starting from whichever reload
  happens *after* it was first created live. #1099 was found via a scenario with reloads
  at rounds 150 and 300: the entry was created live around round 225 (after the first
  reload), so only the second reload (round 300) ever round-tripped it through the buggy
  normalizer.
- The fix: an entry is now dropped only when it has **neither** a valid `headquarters`
  **nor** a non-empty `observedUnitIds` (`'rumor'` keeps its existing `approximateRegion`
  requirement, unaffected). `tests/storage/save-manager.test.ts`'s
  "preserves a ship-only pirate sighting ... (#1099)" test pins this exact shape across
  two consecutive save/reload cycles.
- Do not reintroduce an unconditional `lastKnownHeadquarters` requirement for a
  `'sighted'`/`'tracked'` entry — that is exactly this bug. Any future validation added
  to `normalizePirateIntel` must accept every shape `refreshPirateIntel` can actually
  produce, not just the shape that happens to appear in whatever fixture wrote the check.

## Start quality: one definition for every placer (design 2026-11-25)

A player once started on a one-tile Arctic island. Each earlier fix (#1453 viability, #1692 fertility) patched one
placer, and the game had five; a food floor that counted coast (2 food) also rated water-ringed sites as fertile.
Now there is one definition, and an outcome test that covers every placer.

- **`src/systems/start-quality.ts` is the one definition** (`createStartQualityIndex(map, { polarRows })`). It judges
  a site from its own LAND (water never counts as farmland): land within 2, best-six land food and production,
  frozen share, room for a second city on the same landmass, and, on real-world maps, the polar latitude band
  (`geo-latitude.ts`, shared with the map generator). `START_FLOORS` has a `major` and a `city-state` row; a placed
  start never fails its row. Tune numbers in that table only, never per map.
- **`src/systems/start-site-selection.ts` is the one selection.** Distance is a hard constraint
  (`MIN_MAJOR_CIV_START_DISTANCE` between free-placed starts), the objective is the weakest start's score, and the
  seed draws among near-best layouts, so different seeds give different good starts. `findStartPositions`
  (procedural, balanced, single-continent), `placeCivilizationStarts` (real-world Anywhere placement and True Start
  fallbacks) and `placeMinorCivs` (city-state floor) consume them. A new placer must too.
- **No silent fallback.** Generated maps throw `StartPlacementError`, and `generateMapWithStarts` tries up to
  `GENERATED_MAP_ATTEMPTS` maps from seeds derived from the campaign seed (`<seed>~map<n>`; attempt 0 is the seed
  itself) before the setup screens show `GameCreationError`. Real-world maps return `insufficient-separated-sites`.
  A city-state with no livable site is skipped, never stranded.
- **Real-world capacity is measured, not assumed.** `geo-start-capacity-data.ts` (generated by
  `UPDATE_GEO_START_CAPACITY=1` on `tests/systems/geo-start-capacity.test.ts`) records how many separated, livable
  starts each map holds; the setup screens (and game creation, `resolveStartPlacementMode`) cap the civilization count
  in Anywhere placement and use True Start only where two (hot seat: three) do not fit. Since the map regeneration
  below every real-world map fits its full player count, so that path is a tested safety net
  (`tests/helpers/geo-start-capacity-override.ts`).
- **Real-world map data** comes only from `scripts/generate-earth-maps.ts` (`yarn generate-maps`, Natural Earth 110m
  outlines cached under `scripts/data/`, git-ignored). Land is never `coast` (coast is water next to land; the old
  generator saved shoreline land as coast and lost 40-70% of each map's land), deserts follow real dry belts, the
  neighbour check uses the game's axial directions, and every homeland (all 29 Earth civilizations, fantasy ones
  included) snaps to workable land within three tiles. `tests/systems/geo-map-terrain-quality.test.ts` pins land share,
  coast/ocean correctness, rainforest and homelands. After regenerating, re-measure capacity.
- **True Start ("Homelands (True Start)" in setup; "Anywhere" is the other mode)** starts each civilization at its
  historical homeland *moved to the nearest livable land*: `scripts/generate-earth-maps.ts` snaps every homeland to the
  nearest tile that is a legal city site, has two workable neighbours, and passes the major start minimum
  (`start-quality.ts`), within 8 tiles, one civilization per tile. So Britain and Japan, a handful of tiles at map
  resolution, and polar Scandinavia move to the nearest land a civilization can grow from; a homeland with no
  livable tile in reach is left out (logged) and placed by the shared selection. Homelands may still crowd each
  other; at placement time a homeland closer than `MIN_CITY_CENTER_DISTANCE` to an earlier one is treated as missing
  and placed by the shared selection. `KNOWN_START_VIOLATIONS` is empty and must stay empty.
- **Enforced by** `tests/systems/start-outcome-matrix.test.ts` (every script x size x mode, solo and hot seat, a
  two-way ratchet over `start-outcome-known-violations.ts`: a new violation fails, a fixed one must be deleted),
  `start-quality.test.ts`, `start-site-selection.test.ts`, and the architecture rule limiting who imports the
  selection. `start-viability.ts` remains the in-game "is this start trapped" definition; for placement it is a
  building block of the floor, and its sea-route clause no longer makes a start acceptable.

## Start style: Fair / Varied / Wild (#1837, PR #1847)

- **One table, `START_STYLE_RULES` (`src/systems/start-style.ts`).** Per style: the selection band (Fair 5%, Varied 15%,
  Wild any legal layout), the greedy pick noise (Wild explores more layouts), `preferEven` (Fair draws only from the
  most even qualifying layouts, `START_SELECTION.evenShare`), the preference weight and whether weak starts are topped
  up. The start floor and distance rules are identical in every style; difficulty never changes placement.
- **Opt-in at the engine, chosen in setup**: `GameSettings.startStyle` is absent on every older save and on
  `createNewGame`/`createHotSeatGame` without the override, which resolves to `LEGACY_START_STYLE_RULES` (pinned equal
  to `START_SELECTION`): byte-identical placement, so no fixture moved. The solo setup sends Varied
  (`data-start-style`), the hot seat review screen Fair (`data-start-style-option`, through `currentSettingsOverrides`).
  Copy: `src/ui/start-style-copy.ts`.
- **Civilization preferences** (`CivDefinition.startPreferences`, data only) change which civilization gets which chosen
  start, never which sites are chosen and never the floor. `assignStartsByPreference` (`start-preferences.ts`) solves
  one min-cost assignment (`min-cost-assignment.ts`): on generated maps each moved civilization costs `1 / weight`
  points, on real-world Anywhere placement the homeland distance is the other term. Tolerant tags only cancel the
  frozen/desert penalty every other civilization pays. True Start homelands are not reassigned.
- **Fair top-up**: `normaliseFairStarts` (`map-generator.ts`, own seeded stream, after the resource guarantee) gives every
  start or reserved homeland option scoring below the median placed start up to `FAIR_TOP_UP_MAX_PER_START` food or
  production resources within two hexes (`FAIR_TOP_UP_RESOURCE_IDS`, read from the resource data).
- Pinned by `start-style.test.ts`, `start-preferences.test.ts`, `fair-start-top-up.test.ts`,
  `tests/core/start-style-creation.test.ts` (Fair < Varied < Wild in start spread; preferences reach the assignment)
  and the style configs of `start-outcome-matrix.test.ts`.

## Turn-1 homeland choice (#1837, PRs #1841 and #1842)

A human may be offered up to three homelands on turn 1 (the placed start plus up to two alternates), solo and hot seat. The AI never chooses.

- **Options are chosen and reserved at creation**, not at choice time. `selectHomelandOptions` (`homeland-options.ts`) uses the shared selection and the major start floor; an alternate is 6-16 hexes from its own start, at least `MIN_MAJOR_CIV_START_DISTANCE` from every other civilization's start and from every other human's options, and 5+ from its sibling. `reserveHomelands` (`game-state.ts`) then feeds every start-relative creation step (guaranteed resources, wonders, late resources, villages, lairs, camps, city-states) the full set of options, so any choice leaves a legal, fair world. Fewer than three options is normal; one option means no choice.
- **A boxed-in human trades starts for room.** On New World a placed start can sit between the sea and a neighbour exactly a start distance away, leaving no alternate although other starts have room. `assignHomelandRoom` (`homeland-options.ts`, called by `reserveHomelands`) then swaps that human with the AI civilization whose start gives it the most options. The set of starts is unchanged and no spacing rule relaxes, so only who stands where changes; a trade is kept only if it strictly helps that human and costs no other human an option. Never under True Start (homelands belong to their civilizations). Pinned by `homeland-options.test.ts`, the New World cases in `homeland-reservation.test.ts` and the `new-world` homeland configs of `start-outcome-matrix.test.ts`.
- **Opt-in at the engine, on in the setup screens**: `GameSettings.homelandPicker` (`'on'`; absent reads as off), so `createNewGame`/`createHotSeatGame` without the override are byte-identical to before and no pinned fixture moved. The solo setup ("Homeland Choice" card, `data-homeland-picker`) and the hot seat review screen (`data-homeland-option`) default to **On** and send it; the hot seat screen builds its overrides in one place (`currentSettingsOverrides`), so no card can drop another's choice.
- **The panel** (`src/ui/homeland-panel.ts`, registry id `homeland`, transient group so a hot-seat handoff closes it) is opened by `homeland-panel-controller.ts`. It is offered once per seat, from `showRequiredChoicesIfNeeded` only when no required choice is on screen (so it never competes with the research pick), and opened again through the registry. A pick calls `confirmHomeland` through the session and recentres the camera on it; the map itself is the preview. The panel remembers the seat it was drawn for and closes on any publication where the viewer changed or the choice is no longer live, so one seat's options are never left up for another (pinned in `homeland-panel-controller.test.ts`, which found exactly that bug).
- **The choice is derived, never a phase.** `getActiveHomelandChoice` (`start-placement-system.ts`) is live only on turn 1, while the civilization has no city, and while its settler and warrior stand together on `options[selected]`. A stale `Civilization.homelandChoice` in a save is therefore inert; no clearing code or new round phase exists (the phase order is pinned).
- **One executor.** `confirmHomeland(state, civId, index)` re-runs the active check, validates the index and that the tile is a legal spawn tile, moves both units immutably, rebuilds the civilization's visibility as if the game had started there, and returns a typed `ConfirmHomelandDenial` (`not-active` | `bad-index` | `occupied`) with copy in `CONFIRM_HOMELAND_MESSAGES`. It touches no other seat.
- Pinned by `tests/systems/homeland-options.test.ts`, `tests/core/homeland-reservation.test.ts`, `tests/systems/homeland-choice.test.ts` and the `homeland:` configs of `start-outcome-matrix.test.ts`. Descriptions (`describeHomelandSite`) read only the land within two hexes, i.e. what a settler sees.

## Start placement: decisions that still hold (#1837)

The design behind the three sections above was deleted once it shipped (git history has it). These calls outlive it:

- **No "re-roll my start" button.** It would regenerate the whole world (or break every start-relative placement), only
  swap one random start for another, and in hot seat change everyone's game. Player agency is the turn-1 homeland
  choice instead.
- **Out of scope by design:** rebalancing terrain yields (the start model simply never counts water as farmland),
  changing `canFoundCityAt` or the minimum city distance, and touching existing saves (placement runs only at creation,
  so no migration). The AI never chooses a homeland; it keeps the placer's pick.
- **Fair is not "identical".** Every style keeps seeded variety (Fair narrows the spread, it never copies one layout),
  and no style may relax the floor or the distance rules. If the floor cannot be met, the typed failure or map retry
  fires; there is never a silent fallback to an invalid start.
- **A homeland alternate may be across the sea** (owner decision, 2026-11-27). `selectHomelandOptions` deliberately has
  no same-landmass check: an alternate 6-16 hexes away on another landmass is a real choice, and it still passes the
  start floor, including room for a second city on its own land. Do not add a same-landmass rule.

## Geographic map data is loaded on demand (#1456)

The Earth / Old World / New World tile and river tables are `src/systems/geo-data/{earth,old-world,new-world}-map.json`
(~490 KB each), not TypeScript. They were three static imports that put 1.24 MB of the 6.1 MB raw entry chunk on every
player's start screen. The measurement behind the change: `docs/geo-data-startup-1456.md`.

- **One owner: `src/systems/geo-map-data.ts`.** `loadGeoMapData(script)` is single-flight per script and clears a failed
  flight; `getLoadedGeoMapData(script)` is what the synchronous constructors (`createNewGame`, `createHotSeatGame`) read and
  it throws a typed `GeoMapDataNotLoadedError` rather than substituting another map. Nothing else names the JSON files
  (`tests/systems/geo-map-data-boundary.test.ts`).
- **Why `fetch` of a JSON asset and not `import()`:** a failed dynamic import is remembered for the life of the page
  (Chromium 149: the retry fails while `fetch` of the same URL returns 200), so "press Start again" could never work.
  Do not turn the loader back into an `import()`.
- **A caller that can create a geographic campaign awaits the load first** — `campaign-entry-controller.ts`
  (`startAfterGeoMapData`, single-flight at the owner) and the dev scenario loader. A map that needs no load starts
  synchronously, exactly as before. The setup screens show the busy/error state (`setup-start-flight.ts`) and report the
  selected map (`onMapScriptChosen`) so the controller can prefetch it while the player is still choosing.
- **Start anchors stay eager**: `*-start-positions.ts` are small and read synchronously by placement and the advisor.
- **Offline:** the build (`scripts/version-sw-cache.mjs`) adds the three hashed JSON files to the service worker's precache
  and fails the build if one is missing; a negative control confirmed an offline geographic start fails without it.
- **Tests** that create a geographic game call `preloadGeoMapData()` (`tests/helpers/geo-map-data.ts`, reads from disk);
  `readGeoMapDataFromDisk` serves tests that build maps at collection time.
- **Regenerating** (`yarn generate-maps`) writes the JSON plus the start-positions modules.

## State Mutations Must Match Events
- If you emit an event (e.g., `city:unit-trained`), the state mutation (creating the unit, adding to arrays) MUST happen in the same block
- Events are notifications for UI/logging — they do NOT trigger state changes

## Bilateral Diplomacy

### Diplomacy module map (#1011)

`diplomacy-system.ts` is the **integration layer and public command surface**, not the implementation. Domain logic lives in `src/systems/diplomacy-*.ts`, layered downward only (pinned by `tests/app/architecture-boundaries.test.ts` → "#1011"):

| Module | Owns |
|---|---|
| `diplomacy-queries` | Read-only, types-only seam: `getRelationship`, `isAtWar`, `hasTreatyBetween`, `hasAllianceTreaty`. **Anything that merely asks "what agreements/war exist?" (movement, supply, combat, economy, AI) imports this, never the integration layer.** What an agreement *permits* is decided by each consuming domain, not here. |
| `diplomacy-state` | `createDiplomacyState`, `modifyRelationship`, drift/decay, `recordSpyCaught`, `withDiplomacy` |
| `diplomacy-treachery` / `-leagues` / `-embargoes` / `-requests` | betrayal reputation; defensive leagues; embargoes; the pending-request queue |
| `diplomacy-treaties` | `signTreaty` (single side), `breakTreaty`, `tickTreaties`, `commitTreatyAgreement` (the bilateral commit) |
| `diplomacy-vassal-rules` | vassalage constants, eligibility, pure transitions, `hasActiveVassalage` / `getActiveVassalIds` |
| `diplomacy-war` | `declareMajorWar` / `makeMajorPeace`, war-history hooks (`addWarPair`), war-bloc propagation |
| `diplomacy-vassalage` | GameState-level vassalage commands + per-turn tick (depends on war, never the reverse) |
| `diplomacy-actions` | `getAvailableActions` projection |

The barrel exports only cross-domain commands. A new module must be added to the `ALLOWED` layering table in that test; a new read that other domains need belongs in `diplomacy-queries`.

### Faction module map (#1246)

`faction-system.ts` is the **turn orchestration** (`processFactionTurn`, the unrest state machine, rebel spawn) and nothing else; one round-phase (`instability`) imports it. Callers import the module that owns what they need — there is no compatibility barrel. Layered downward only (pinned by the `faction-*` rules in `tests/app/architecture/rules.ts`, #1241):

| Module | Owns |
|---|---|
| `faction-unrest-model` | The import-light leaf: row/relief/context types, thresholds (`UNREST_TRIGGER_PRESSURE`, revolt/breakaway/conquest durations), `canGarrisonCity`, `getUnrestYieldMultiplier`, `isCityProductionLocked`. Imports no faction module and nothing from economy/city/religion — `religion-loyalty-system` reads `canGarrisonCity` from here, which is what removed the old `faction-system` ↔ `religion-loyalty-system` cycle. |
| `faction-federalism` | Federal Autonomy constants, the toggle lock, `setFederalismStance`, remittance loss. A leaf. |
| `faction-relief` | The #919/#927 administration ladder: every relief amount and `UNREST_RELIEF_SOURCES` / `getUnrestReliefRows` (the table the AI production and research valuations read). |
| `faction-pressure` | `getUnrestPressureBreakdown` / `computeUnrestPressure`, contagion, building happiness. Pure queries. |
| `faction-commands` | Appease / Concede costs and commands. Self-contained. |

A new unrest source or relief rung goes in `faction-relief` (register it per `balance-unrest-and-governance.md`'s Unrest Relief Inventory); a new pressure row in `faction-pressure`; a new instant action in `faction-commands`. Do not re-export any of them from `faction-system.ts`.

### Trade module map (#1249)

`trade-system.ts` no longer exists — there is no barrel; import the module that owns what you need (layering pinned by the `trade-*` / `resource-catalog` rules in `tests/app/architecture/rules.ts`, exports by `tests/systems/trade-modules.test.ts`):

| Module | Owns |
|---|---|
| `resource-definitions` | The resource catalog **and** its derived lookups (`BASE_PRICES`, `RESOURCE_ICONS`, `RESOURCE_TECH`). Imports no system module; renderers and panels read resource facts here. |
| `marketplace-system` | `createMarketplaceState`, pricing, monopoly, supply/demand updates, the fashion cycle. Knows nothing about routes. |
| `trade-route-economy` | What a route is worth and how many a city may hold: per-trip gold, tech/network bonus, capacity, trip bonus, `processTradeRouteIncome`. Pure queries. |
| `trade-route-lifecycle` | How a route ends and stays valid: `removeRouteById`, `removeRouteForUnit`, `scrubStaleForeignRoutes`, `scrubEmbargoedRoutes` (all return a new state; none mutates its input) and `getRouteDiplomacy`, the one diplomacy read both establishment and the scrub consult. |
| `trade-caravan-system` | Turning a caravan into a route: `resolveFromCity`, `canEstablishRoute`, `establishRoute`. The only module that composes the three above. |

A new route rule goes in the module for its question; a new resource lookup derived from the catalog goes in `resource-definitions`. Do not re-create a trade barrel.

## Domination authority

- `domination-sovereignty.ts` and `victory-system.ts` are authoritative world
  queries. UI and AI code must consume observer-safe presentation/knowledge
  DTOs or doctrine instead; they must not import either module directly.
- `victory-system.ts` must use canonical sovereignty facts and must never
  infer survival from civilization `cities` or `units` rosters. The adapter
  owns only the final formula and completed-round resolution.

### Catalog/runtime dependency boundary

`city-building-catalog.ts` / `city-unit-catalog.ts` own the static building and
trainable-unit catalogs. They must
not import any espionage runtime module (`espionage-system.ts` and the
`espionage-*` domain modules it is split across, #1009): the espionage runtime
may gain Domination, visibility, or mission dependencies that return to city
production before those catalogs initialize. Shared static facts belong in a
dependency-light leaf instead. The spy classifier is `spy-unit-types.ts`; both city
production and espionage import it there. `scripts/check-src-rule-violations.sh` and
the `check-src-edit.sh` hook enforce this boundary.

### Major-war state is bilateral by construction (#995)

- **Never hand-roll both sides.** Major↔major war/peace goes through the bilateral
  transitions in `diplomacy-war.ts` (re-exported from the `diplomacy-system.ts` barrel): `declareMajorWar(state, a, b, bus?)` and
  `makeMajorPeace(state, a, b, bus?)` (each writes/clears BOTH `atWarWith` arrays
  and dedupes on insert; `makeMajorPeace` also reconciles vassals — see #1054
  below). The single-side `declareWar()` / `makePeace()` are
  module-internal building blocks — `scripts/check-src-rule-violations.sh` (mirrored
  in `.claude/hooks/check-src-edit.sh`) blocks a new caller of them outside
  `diplomacy-war.ts` (and the `diplomacy-system.ts` barrel does not re-export them; #1011 pins the import list in `architecture-boundaries.test.ts`). The minor-civ war paths (`minor-civ-actions.ts`,
  `minor-civ-coalition-system.ts`) are the only sanctioned external callers and
  update both sides themselves; `addWarPair` already handles a minor-civ defender.
- **Test-time validator:** `assertBilateralWar(state)` (`tests/helpers/save-state-invariants.ts`)
  — for every ordered pair of majors `A.atWarWith ∋ B ⟺ B.atWarWith ∋ A`, no
  duplicates, no self-war, no dangling major id. Runs in the AI-playability
  fixture and the save-compat matrix; call it at the end of any test that drives
  diplomacy transitions.
- **Malformed persisted state:** `normalizeBilateralWar` (a `CORRUPTION_REPAIRS`
  entry, `src/storage/migrations/steps/bilateral-war.ts`) scrubs one-sided /
  duplicated / self / dangling-major war entries on every load. It is a repair,
  not a migration — no `SAVE_VERSION` bump — and must stay a no-op on any save the
  game itself wrote.

### An overlord controls its vassals' war *and* peace (#1054)

A vassal is blocked from `declare_war`, `request_peace` **and**
`setMinorCivWarState` — its overlord's foreign policy is its own, and it can
never end a war itself. So **every path that ends a war on an overlord's behalf
must free that overlord's vassals from the same war, or they are stranded
forever.** `getActiveVassalIds(state, overlordId)` (`diplomacy-vassal-rules.ts`) is the
single definition of "who this civ's peace speaks for"; the vassalage graph is a
depth-1 star (`getVassalageEligibility` refuses a vassal-of-a-vassal), so it is
never recursive.

- **join:** `applyVassalageWarConsequences` drags each active vassal into every
  war its overlord holds (`addWarPair`, no treachery). When both sides hold
  vassals this builds the **full bloc × bloc cross product** — overlord↔overlord,
  overlord↔vassal, *and* vassal↔vassal.
- **exit (major↔major):** `makeMajorPeace(state, a, b, bus?)` clears that same
  cross product — `warBlocMembers(a) × warBlocMembers(b)` — not just the
  principal pair. Clearing only each principal's own vassals leaves the two
  sides' vassals permanently at war with each other; that was the #1054 review
  finding, and it is what the cross product exists to prevent.
- **exit (major↔minor):** `setMinorCivWarState(..., atWar: false)` frees the
  major's active vassals from the same city-state war. Its `atWar: true` branch
  runs `applyVassalageWarConsequences`, so vassals *are* dragged into city-state
  wars — the peace branch has to undo it symmetrically.
- Bloc-wide peace, **no persisted provenance**: an inherited *or* a
  pre-existing-independent vassal war with the other peace party ends when the
  overlord makes peace with them. A vassal war with a **third** party the
  overlord is not making peace with is untouched (reconciliation is scoped to the
  peace pair). Every freed vassal gets `diplomacy:vassal-auto-peace` naming its
  own overlord (recipient-safe via `routeVassalAutoPeace`, which never resolves a
  discovery-gated city-state name).
- A **released / independent** ex-vassal keeps its inherited wars — that is not a
  stranding, because `vassalage.overlord` is `null` and it can immediately make
  its own peace. Pinned by a regression so it is not "fixed" into a bloc rule.
- The exit is **event-triggered on the peace transition**, not a per-turn
  invariant sweep. A pre-#1054 save whose overlord already made peace while a
  vassal stayed stuck is not retroactively reconciled (benign, bilateral, and
  not admissible to any save registry — the writer bug it came from is fixed
  forward). No save-shape change, no migration.
- **Adding a new way to end a war?** Free the overlord's vassals from it in the
  same transition, or it is a new stranding.

### `atWarWith` also carries minor-civ war ids

- `diplomacy.atWarWith` on a **major** civ also holds **minor-civ (city-state)** war ids: `setMinorCivWarState` and minor-civ coalitions (`activateCoalitionWar`) call `declareWar` with an `mc-…` target. Barbarians / pirates / rebels never belong there. So any surface that means "how many **major** wars / **empires** am I at war with" — war-weariness unrest, the "at war with N empires" guidance, the hot-seat handoff enemy list, AI war-count scoring — MUST read `majorCivWarOpponentIds(atWarWith)` (`src/core/owner-kind.ts`), never raw `atWarWith.length` / `[...atWarWith]` (#1041). A concrete `atWarWith.includes(specificId)` pair check is fine as-is: a minor-civ war is still a real war with *that* city-state. `assertBilateralWar` and `normalizeBilateralWar` both scope their reciprocity/roster checks to `classifyOwner === 'major'` ids for the same reason.

## AI Combat
- AI must check `isAtWar(civDiplomacy, targetOwner)` before attacking non-barbarian units
- Barbarians are always valid targets without a war check

## Unit Types
- Every `UnitType` in `types.ts` must have a corresponding entry in `TRAINABLE_UNITS`
- Gate advanced units behind `techRequired` field matching actual tech IDs from `tech-definitions.ts`
- **Exception — beast units:** `UnitType` values prefixed `beast_` are legendary-beast units spawned exclusively by `beast-system.ts`. They are intentionally NOT in `TRAINABLE_UNITS`, have `productionCost: 0`, and are owned by the `'beasts'` owner constant. Do not add them to city production, AI training, or tech `unlocksUnits`.

## Production Bonuses
- Civ-specific production bonuses are applied **inside** `getProductionCostForItem` (`src/systems/city-production-cost.ts` calls `applyProductionBonus` itself), fed by `bonusEffect` on the canonical `ProductionCostContext`. There is nothing for a caller to remember to call: price an item through `buildProductionCostContext` and the bonus is in the number (see "Production Cost Context" in `.claude/rules/balance-production.md`).
- The bonus itself comes from `getCivDefinition(civ.civType).bonusEffect`.

## Immutable Turn Processing
- Systems that process a turn (faction, minor-civ, diplomacy, wonder tick, etc.) MUST return a new `GameState`; never mutate `state.cities[id] = ...`, `state.units[id] = ...`, `state.civilizations[id] = ...`, or nested fields on those objects.
- Use spread-copy: `{ ...state, cities: { ...state.cities, [id]: { ...city, field: newValue } } }`.
- If you need to chain updates, thread a `let nextState = state;` through the loop and reassign; do not reach into the input state.
- Helpers that spawn entities (rebels, free units, barbarians) must return the new `units` map; never write through `state.units[...] = ...`.
- **The order of `processTurn`'s phases is a contract, not an implementation detail (#1239).** Territory is recalculated after cities produce, espionage reads the visibility the per-civ loop just refreshed, the economy settles last because every earlier phase credits gold to it. `tests/core/round-phase-order.test.ts` pins (1) the sequence of system seams `processTurn` enters (a `vi.spyOn` call-through on functions it already imports; only its own entries count, not a seam's internals), including civ visiting order and the order of one civ's own steps, (2) the emitted event sequence, and (3) per-top-level-key digests of the state after three consecutive turns, on the #1007 crowded fixture plus wounded units, standing unit orders, a pending hoard choice and an interrogation so every seam runs. The order literals are never regenerated; if one must change, change it in the PR that changes the behaviour and say why. The digests regenerate only for an intentional behaviour change (`UPDATE_1239_REFERENCE=1`), never to make a refactor pass. `ROUND_PHASES` (`src/core/round-phases/index.ts`) is the only place the order is written (#1240): `processTurn` is a reduce over it, each phase is one module named for its id (the per-civ phase is a folder of named steps), a phase reads what it needs from the state and from the `RoundPhaseContext` only for a value that genuinely crosses phases (each with one writer, listed in `round-phases/types.ts`), no phase imports another, and only the prelude makes the whole-state clone. `tests/core/round-phases-structure.test.ts` pins that shape. A new phase is one module, one `RoundPhaseId`, one `ROUND_PHASES` entry and the order literals in the #1239 test.

## Diplomacy Lifecycle
- When a new civ is introduced mid-game (breakaway, rebellion statehood), every existing civ's `diplomacy.relationships` must get an entry for the new civ id, and the new civ's `relationships` must get an entry for every existing civ id.
- When a civ is removed (reabsorbed, eliminated), every other civ's `diplomacy.relationships` AND `diplomacy.atWarWith` AND active treaties involving that id must be scrubbed in the same operation. Dangling ids cause silent lookup failures downstream.

### Elimination must be complete across every subsystem (#1001)

Once `civ.isEliminated`, that civ retains **no live owned entity and no active
obligation anywhere in `GameState`** — not just diplomacy. `eliminateCivilization`
(`src/systems/civilization-elimination-system.ts`) is the single teardown, and
its coverage is now enumerated:

- **`tests/helpers/eliminated-civ-areas.ts`** — `ELIMINATED_CIV_AREAS` is a
  `Record<keyof GameState, {kind: 'teardown' | 'historical' | 'structural'}>`, so
  **adding a persisted `GameState` field is a compile error until it is
  classified** as one the dead civ must be scrubbed from, an intentional
  historical record, or structurally civ-free. `eliminated-civ-invariant.test.ts`
  re-checks that against a live state's keys and plants a reference in every
  `teardown` area so a future refactor that stops scrubbing one is caught.
- **`assertEliminatedCivHasNoLiveEntities`** (in `SAVE_STATE_INVARIANTS`, run by
  the save-compat matrix and the AI-playability fixture per round) walks every
  `teardown` area. Call it after any test that eliminates a civ.
- **Historical records are kept, never deleted** — `discoveredWonders` /
  `wonderDiscoverers` (first-discovery credit), `completedLegendaryWonders`
  (Hall of Fame), `legendaryWonderHistory`, `generatedGenerals` (career ledger),
  a founded `religions` entry, `hotSeat` seat config, an inert
  `notificationLog`. They are classified `historical` and asserted to *survive*.
- **Per-turn / per-load systems that iterate `Object.keys(state.civilizations)`
  must skip `isEliminated` civs** — a dead civ must not be re-seeded a pirate
  intel ledger (`pirate-system.ts`), a fresh city-state relationship on a
  mid-game minor-civ spawn (`minor-civ-system.ts`), etc. The one tolerated
  exception is the empty `createEmptyAutonomyCivState()` shell the load-time
  `autonomy-network` normalizer gives every civ (inert; the invariant checks for
  an *active plan*, not the key).
- **Not this issue's job:** deciding *when* elimination fires (that is the
  cityless-civ / liveness path). This is only whether it is *complete*.

## No Dead Return Fields
- If a function's return type declares a field, populate it with real data.
- Do not return a placeholder (`0`, `null`, `''`) with a `// computed elsewhere` comment. Either compute it, or remove the field from the return type.

## Spawn Occupancy
- Any code that adds a unit to the map outside city production (rebel spawns, quest rewards, espionage consequences, returning spies, world-actor spawns) asks `src/systems/unit-spawn-placement.ts` (`isLegalSpawnTile` / `filterLegalSpawnTiles` / `findLegalSpawnTile`, or `findSpyReturnTile`). A tile is legal when it exists, the unit type can enter its terrain (the movement step-cost model: no land unit on water, no coast-only hull on ocean), no camp/enclave/foreign city blocks that owner (`getBlockingMapEntityKeysForOwner`), and no other owner's map unit is on it. `stacking: 'empty-only'` also refuses the owner's own units (rebel bands spread out); `'same-owner'` allows friendly stacking as movement and production do. With no legal tile, spawn nothing — never stack with another owner, never place on impassable terrain. Pinned by the regressions in `espionage-arms-smuggling.test.ts`, `faction-system.test.ts`, `quest-chain-system.test.ts`, `crisis-hunt.test.ts`, `stampede-system.test.ts`, `rogue-elephant-host-system.test.ts`, `panel-actions-controller.test.ts`, `selection-controller.test.ts` and `ai-espionage.test.ts`. Two structural guards back it: the `units-on-enterable-terrain` save invariant (`isUnitOnEnterableTerrain`; every ship on water it can sail, a hull only in a genuinely coastal own port, and a land unit on water only while it has an adjacent land escape as the recoverable #447 state), and the "unit placement" block in `architecture-boundaries.test.ts`, which lists every module that calls `createUnit` with the reason its tile is legal, so a new spawn path fails until it is reviewed.
- City-generated **map-occupying** units use `findCityUnitSpawnTile` (#1724): the city centre is preferred, its six neighbours are the stable fallback, and the centre is allowed for a hull in its own port via `isUnitOnEnterableTerrain`. `completeUnitProduction`, `spawnGeneralForCiv` and the allied `free_unit` bonus all call it. Air units are based, not placed, and skip it. When it returns `null`, create nothing and return an explicit outcome: production reports `no-legal-city-spawn-tile` without consuming an id, the General choice is resolved/forfeited under the existing no-capital anti-soft-lock contract (no progress/history credit), and the allied gift is skipped for that cadence rather than stacked or duplicated.
- **A unit that changes owner where it stands is placed too (#1698).** An in-place handover (`withNewOwner`: camp evolution, city-state conquest or graduation, breakaway secession and reabsorption, combat capture) can leave a unit that never moved on a tile it may not hold: a raider on another camp handed to a city-state, a loyal spy stacked with a unit that seceded, an ally's unit inside a city that rejoined someone else. `isUnitStranded` (`unit-spawn-placement.ts`) is the one test (a blocker for the owner, or another owner's unit on the tile; terrain is `isUnitOnEnterableTerrain`'s question) and `settleStrandedUnits` / `findStrandedUnitExit` the one exit rule (nearest legal tile within 3, else the owner's capital; nothing is deleted), shared with city capture's `moveForeignOccupantsOut`. A transfer that touches many units runs `settleStrandedUnits` over every unit that changed hands and every unit left in the transferred city or territory. The "unit placement" block in `architecture-boundaries.test.ts` lists every `withNewOwner` caller with its reason, so a new handover fails until it is reviewed.

## Movement Validation
- Unit movement execution must validate the destination in the shared movement system before mutating state. UI highlights are advisory and cannot be the only blocker.
- Movement failures should return a structured reason/message so UI, AI, and automation callers can avoid animating or treating the move as successful.
- Transported cargo is not an occupying map unit and must not contribute visibility, unmoved-unit prompts, or order-selection prompts while aboard.
- The movement subsystem: `unit-movement-validation.ts` owns `validateUnitMove` / `resolveUnitMoveIntent` (the omniscient legality+cost check — the #1025 contract), `unit-movement-system.ts` owns `executeValidatedUnitMove` / `executeUnitMove` and re-exports the validation API, and both sit on `unit-movement-cost.ts`, `unit-movement-legality.ts`, `unit-pathfinding.ts` and `unit-movement-queries.ts` (#1010). `getMovementBlockerReason` (in `unit-movement-explainer.ts`, imported directly by `src/input`, **not** via the `unit-system` barrel — that would cycle) is the viewer-scoped projection of the resolver: resolve, then redact, never a second legality implementation. The rest of the unit domain lives in `unit-definitions.ts` (static catalog), `unit-descriptions.ts` (player-facing copy), `unit-lifecycle.ts` (`createUnit`, `resetUnitTurn`), `unit-healing.ts`, `unit-order-state.ts`, and `unit-low-level-move.ts` (the GUARDED position movers). `unit-system.ts` is a deprecated, shrink-only facade that nothing imports (#1010): import the owning module. See `.claude/rules/movement-actions.md`.

## Transport Cargo
- Load/unload rules, cargo capacity, cargo position sync, and transport destruction cascades must live in shared system helpers, not in UI-only branches.
- Loading and unloading consume the land unit/cargo action state, not the ship action state.
- If a transport is removed by combat or another actor-agnostic lifecycle path, all cargo must be removed from `state.units` and owner unit rosters in the same mutation. This is not a convention a caller keeps: `removeUnits` (`unit-removal-system.ts`, #1198) computes the cargo/air-wing closure itself, and is the only way a unit leaves `GameState`.

### Two carriage models, kept separate on purpose (#1000)

There are **two** unrelated "unit A carries unit B" systems. They are shaped
differently, and #1000 deliberately did **not** unify them.

| | Naval transport ↔ land cargo | Carrier / city ↔ based aircraft |
|---|---|---|
| Representation | **Dual reference**: `transport.cargoUnitIds: string[]` on the hull ⇔ `cargo.transportId: string` on the rider | **Single reference**: `aircraft.airBase: AirBaseRef` only; the roster is *derived* by `getAirBaseRoster` scanning every unit for a matching `airBase` |
| "Is this a carrier" | `isNavalTransportUnit(unit)` (`transport-system.ts`) — naval domain + `cargoCapacity` defined. The one definition, shared by the load/unload helpers, the `assertCargoReciprocity` invariant, and the `normalizeCargoReciprocity` repair | `UNIT_DEFINITIONS[type].carrierDeckCapacity != null` (any carrier-family hull, #582) |
| Capacity | `getTransportCapacity` (`cargoCapacity`), used against `getUnitCargoSize` sums | `getAirBaseCapacity` — `carrierDeckCapacity` for a carrier; the host city's buildings/projects for a city base |
| Legal transitions | `loadUnitOntoTransport` / `unloadUnitFromTransport` (+ `syncTransportCargoPositions` on hull move) | `baseNewAirUnit` / `rebaseAircraft` / `resolveAirBaseLoss` (+ `syncCarrierBasedAircraft` on hull move) |

**Why dual for naval cargo:** ~80 map-scan sites ask "is this unit an occupying
map entity?" and must exclude cargo with a cheap `!unit.transportId` check;
capacity, the cargo UI panel, combat rewards, the pirate prize and the
lifecycle cascade all read `cargoUnitIds` directly. A single derived model would
turn every one of those ~80 checks into a scan of all units. **Why single for
aircraft:** there is no equivalent hot path — air units are few, and a derived
`getAirBaseRoster` scan is affordable; a reciprocal list on the hull would be
one more thing for `rebaseAircraft` / carrier-loss to keep in sync for no
performance gain. Collapsing either onto the other was evaluated and rejected on
these grounds — see the #1000 MR description for the full write-up.

### The reciprocity contract both must satisfy

- **`assertCargoReciprocity` + `assertAirBaseIntegrity`** (`tests/helpers/save-state-invariants.ts`, both in `SAVE_STATE_INVARIANTS`) are the shared structural validators — run by the save-compat matrix, the AI-playability fixture, and `assertSaveStateInvariants`. Call them at the end of any test that loads/unloads cargo, moves a loaded hull, or rebases/destroys a carrier.
- Naval: `cargoUnitIds[i]` ⇔ `transportId`, both endpoints live, same owner, cargo is a land unit that is not itself a transport, one unit aboard at most one ship, total `getUnitCargoSize` ≤ capacity, and **cargo sits on the hull's tile** (it is not an occupying map unit — it tracks the hull).
- Air: the `airBase` host resolves (live city, or live carrier-capable hull), shares the aircraft's owner, the aircraft sits on the host's tile, and the derived roster never exceeds `getAirBaseCapacity`.
- **`normalizeCargoReciprocity`** (`src/storage/migrations/steps/cargo-reciprocity.ts`, a `CORRUPTION_REPAIRS` entry — no version bump) scrubs hand-edited saves the helpers never write: a dangling/one-sided/duplicated `transportId` or manifest entry, an over-capacity or wrong-owner manifest, a transport listed as cargo, position drift. A trimmed **land** rider becomes a free unit at its tile (always valid). A based **aircraft** whose base is gone is **removed** (units + owner roster) — matching `resolveAirBaseLoss` ("cannot evacuate ⇒ destroyed"); a grounded based-aircraft is a state the game has no other way to produce, so it is not left lying around.
- **Adding a third way a unit can carry another** (a land mech-carrier, a submarine pen, …)? Pick dual-reference only if a hot path needs the back-pointer; add its rules to the matching `assert*`/`normalize*`; never fold it into `resolveUnitMoveIntent` (carriage is not a walk).

## Data-Driven Economy Upkeep (#1830)
- Never gate late-era unit or building upkeep purely on a hardcoded allowlist (`advancedUnitTypes` / `advancedBuildingIds`) — new Era 4+ units and buildings silently fall back to `default` (1 gold/turn) and invert maintenance costs relative to Era 2–3 items.
- `getBuildingUpkeep()` and `getUnitUpkeep()` in `src/systems/economy-system.ts` derive advanced upkeep from catalog unlock era (`TECH_TREE` era >= `ECONOMY_RULES.advancedMinEra`) and combat production cost (`>= advancedCombatUnitCostThreshold`) in addition to the explicit Era 2–3 overrides and `isSpyUnitType()`. Keep upkeep classification data-driven and covered by the catalog sweep in `tests/systems/economy-system.test.ts`.

## Service Worker Caching Invariants (#1830)
- `public/sw.js` must intercept only same-origin `GET` requests over `http:`/`https:` — never `POST`, cross-origin, or browser-extension URLs.
- Only cache full, cacheable responses (`response.status === 200` and `basic` response type) — NEVER call `cache.put()` on `206 Partial Content` (audio/media range requests throw `TypeError`), opaque, or error responses.
- Wrap `self.clients.claim()` inside `activate`'s `event.waitUntil(...)`, wrap background cache writes/revalidation in `event.waitUntil(...)`, and catch `cache.put()` rejections so quota errors never reject the returned response. Pinned in `tests/platform/service-worker.test.ts`.
