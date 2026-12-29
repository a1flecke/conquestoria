# Why the game-systems rules exist

The background for `.claude/rules/game-systems.md` and the rules split out of it in #2005:
`save-compatibility.md`, `start-placement.md`, `system-module-maps.md`, `diplomacy-war.md`, `spawn-occupancy.md`,
`transport-cargo.md`, `civ-elimination.md`, `round-phases.md` and `service-worker.md`. The rule files are
authoritative and hold only what to do; this document records why, and the incidents that taught it. When this
document and a rule or the code disagree, the rule and the code win. Headings match the rule sections they explain.

## Deterministic Simulation RNG (#1021)

- **Why truncated ids are banned as seeds.** Every normal unit id starts with `unit-`, so `unit.id.charCodeAt(0)` is
  `117` for every unit in the game. A seed built from `turn` plus that character gave every unit the same roll; that
  shipped as #983.
- **Why the legacy baseline holds two kinds of entry.** Some entries in `.claude/rng-legacy-baseline.txt` are real debt
  for #982 to convert; others are already-correct code kept out of the source rule's way. The file header says which
  is which.
- **Why map generation is exempt.** `map-generator.ts` and `rivers.commands.ts` are seeded once from the campaign seed
  string, before `gameId` exists. Keying them to `gameId` would be circular, not stronger.
- **Why `gameId` goes into legacy espionage seeds (#1830).** Without it, two campaigns shared identical espionage rolls
  on the same turn.
- **Why the hash variants are never normalised (#1234).** The variants differ in start value, signedness and how the
  string is walked, so a seed from one is not a seed from another. Changing a variant in place moves every stream
  keyed on it.
- **`createPlaythroughId` is not simulation RNG.** Treating the per-playthrough save-slot id as simulation state was
  itself a fixed bug; the doc comment in `src/engine/setup/game-state.ts` tells the story.

## Deterministic Simulation Contract (#1004)

- **Why keyed streams are structurally required.** Clause 4 (domain-stream independence) cannot hold with a shared
  stream: draining randomness in one domain would shift every other domain's output.
- **Why the comparison helper rejects `Map`/`Set`/`Date`.** Those have no own enumerable keys, so a record walk reports
  two different values as equal. Simulation state must be plain and JSON-serializable anyway.
- **Why exclusions are not added to make a test green.** The helper strips only `playthroughId` (deliberately
  `Date.now()`-salted) and `saveSchemaVersion` (persistence metadata). A divergence on any other field has always been
  a real determinism or save-normalization bug.

## Save compatibility

### Game creation must produce load-canonical state

Auto-save fires on game creation, and `normalizeLoadedState` runs on both the save and the load side. So anything the
load path derives or defaults that `createNewGame` / `createHotSeatGame` does not is a field where the game plays
differently before its first reload than after it: the player experiences it as "my save changed my game". #1004
found three:

- **`saveSchemaVersion`** was unstamped, so a fresh game read as schema 0 and its first autosave replayed the whole
  historical migration chain over it (re-rolling late resources under a different RNG key, retiming in-flight
  research).
- **`regionKey`** was tagged only by the balanced and single-continent generators, so a `'procedural'` map (the
  default) had none until `normalizeLandmassKeys` added them on load. That silently disabled `colonial-charter`'s
  foreign-landmass founding bonus and the whole land-resurgence threat system for a never-reloaded session.
  `regionKey` also used to stop at the horizontal seam, splitting every seam-crossing landmass into two tags, so a
  home-continent city across the seam earned the foreign-landmass founding bonus. Schema 41 (`landmass-seam-tags`)
  re-tags older saves.
- **`opponentAI.pressureByCiv`** was left empty by `createEmptyOpponentAIState` and backfilled per living human on load.

Each is now set at creation. `#1098` (`nationalProjectChoices`) was a later instance of the same class.

### Save compatibility is three registries, not one pile (#1023)

Adding a default to `COMPATIBILITY_NORMALIZERS` instead of writing an ordered migration is cheaper and works, but it
hides the fact that a version step was never written. That is the failure #1023 exists to prevent, and why the
persisted-shape ratchet fails on an unversioned field. The unconditional pass order is the pre-#1023 tail order
verbatim because several passes read fields an earlier pass defaults: regrouping by registry would be a behaviour
change dressed as a refactor.

### Load-time territory recompute must match live attrition (#1092)

`preserveForeignHolders: true` has two callers with different intents:

- **`reason: 'founding'`** (`city-founding-system.ts`) means a brand-new city's claims never immediately steal
  already-claimed foreign land: a permanent balance rule against settling next to a neighbour to grab land.
- **`reason: 'load'`** (`save-manager.ts`) repairs a structurally impossible persisted state: some city's
  `ownedTiles`/`workedTiles` names a tile whose recorded `owner` disagrees with that city. Live play cannot produce
  this, because `recalculateTerritory` writes a tile's `owner` and the winning city's `ownedTiles` together.

Before #1092, `'load'` applied the same unconditional protection as founding. A border tile with nothing to repair,
whose ownership would legitimately flip under the live `'turn'` recompute (a stronger neighbour's claim overtaking a
weaker one through attrition), instead froze to its previous owner on every save/reload. It was reachable only once AI
civs had contested, closely packed borders; #1064's expansion fix made that common, which is how it was found.

Fixing #1092 (alongside #1065's separate `lastNotifiedStatusByCiv` fix) uncovered two unrelated, older save/reload
divergences: `nationalProjectChoices` (#1098) and `pirates.intelByCiv` (#1099).

### A pirate intel record can be valid with no observed headquarters (#1099)

`normalizePirateIntel` used to require `lastKnownHeadquarters` on every non-`'rumor'` entry and silently dropped the
entry otherwise. But `refreshPirateIntel` (`pirate-presentation.ts`) legitimately creates a `'sighted'` or `'tracked'`
entry with only `observedUnitIds` when a civ has seen a faction's ships but never its base, which is why the field is
optional.

It only ever showed up after a second save/reload. A fresh game has no such entry; a civ needs several turns of live
play to create one. #1099 was found with reloads at rounds 150 and 300: the entry was created around round 225, so only
the second reload round-tripped it through the buggy normalizer.

## Start placement

### Start quality: one definition for every placer (design 2026-11-25)

A player once started on a one-tile Arctic island. Each earlier fix (#1453 viability, #1692 fertility) patched one
placer, and the game had five; a food floor that counted coast (2 food) also rated water-ringed sites as fertile. Now
there is one definition and an outcome test that covers every placer.

The old real-world map generator saved shoreline land as `coast` and lost 40-70% of each map's land; the regenerated
maps keep land as land, follow real dry belts for deserts and use the game's own axial directions.

### Turn-1 homeland choice (#1837)

`homeland-panel-controller.test.ts` exists because the panel once left one seat's options on screen for the next seat
in hot seat. The panel now remembers the seat it was drawn for and closes when the viewer changes.

### Start placement: decisions that still hold (#1837)

The design behind the start sections was deleted once it shipped (git history has it). The reasons behind the
decisions the rule keeps:

- **No "re-roll my start" button.** It would regenerate the whole world (or break every start-relative placement),
  only swap one random start for another, and in hot seat change everyone's game.
- **A homeland alternate may be across the sea** (owner decision, 2026-11-27). An alternate on another landmass is a
  real choice, and it still passes the start floor, including room for a second city on its own land.

### Geographic map data is loaded on demand (#1456)

The three tables were static imports that put 1.24 MB of the 6.1 MB raw entry chunk on every player's start screen;
the measurement is in `docs/geo-data-startup-1456.md`. The loader uses `fetch` of a JSON asset, not `import()`, because
a failed dynamic import is remembered for the life of the page (Chromium 149: the retry fails while `fetch` of the
same URL returns 200), so "press Start again" could never work. A negative control confirmed an offline geographic
start fails when the JSON files are missing from the precache.

## Bilateral Diplomacy

### An overlord controls its vassals' war *and* peace (#1054)

A vassal is blocked from `declare_war`, `request_peace` and `setMinorCivWarState`, so it can never end a war itself.
Any path that ends an overlord's war without freeing its vassals strands them at war forever.

Clearing only each principal's own vassals left the two sides' vassals permanently at war with each other; that was
the #1054 review finding, and it is why peace clears the full bloc × bloc cross product. A pre-#1054 save whose
overlord already made peace while a vassal stayed stuck is not retroactively reconciled: the state is benign and
bilateral, it fits no save registry, and the writer bug it came from is fixed forward.

## Transport Cargo

### Two carriage models, kept separate on purpose (#1000)

Naval cargo uses a dual reference (`cargoUnitIds` on the hull, `transportId` on the rider) because about 80 map-scan
sites ask "is this unit an occupying map entity?" and exclude cargo with a cheap `!unit.transportId` check; capacity,
the cargo panel, combat rewards, the pirate prize and the lifecycle cascade read `cargoUnitIds` directly. A single
derived model would turn each of those checks into a scan of all units.

Aircraft use a single reference (`airBase`) because there is no equivalent hot path: air units are few, a derived
`getAirBaseRoster` scan is affordable, and a reciprocal list on the hull would be one more thing for `rebaseAircraft`
and carrier loss to keep in sync for no gain. Collapsing either model onto the other was evaluated and rejected on
these grounds (#1000 MR description).

| | Naval transport ↔ land cargo | Carrier / city ↔ based aircraft |
|---|---|---|
| Representation | `transport.cargoUnitIds: string[]` ⇔ `cargo.transportId: string` | `aircraft.airBase: AirBaseRef`; roster derived by `getAirBaseRoster` |
| "Is this a carrier" | `isNavalTransportUnit(unit)` (`transport.queries.ts`) | `UNIT_DEFINITIONS[type].carrierDeckCapacity != null` (#582) |
| Capacity | `getTransportCapacity` against summed `getUnitCargoSize` | `getAirBaseCapacity` (deck capacity, or the host city's buildings/projects) |
| Legal transitions | `loadUnitOntoTransport` / `unloadUnitFromTransport` / `syncTransportCargoPositions` | `baseNewAirUnit` / `rebaseAircraft` / `resolveAirBaseLoss` / `syncCarrierBasedAircraft` |

## Data-Driven Economy Upkeep (#1830)

A hardcoded allowlist of advanced unit and building ids let every new Era 4+ item fall back to the 1-gold default,
inverting maintenance costs relative to Era 2-3 items.
