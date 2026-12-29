# Save compatibility

<!-- GENERATED FILE — do not edit by hand.
     Source: src/engine/persistence/migrations/{ordered,compatibility,repair}.ts
     Regenerate: UPDATE_SAVE_COMPAT_DOC=1 yarn vitest run tests/storage/save-migration-registries.test.ts
     Enforced by: tests/storage/save-migration-registries.test.ts -->

Current schema version: **44**

Save compatibility is three separate mechanisms (#1023). They are deliberately
not interchangeable: a normalizer silently standing in for a migration that was
never written is the failure this separation exists to prevent.

## 1. Ordered versioned migrations

**Admission criterion:** the persisted shape changed at schema N, and a save written
below N cannot be read correctly without this transformation.

Run exactly once, in ascending order, only for saves below the current version.
Never on an already-current save.

| Schema | Step | Why it needed a version bump |
|---:|---|---|
| 1 | `era-13-foundation` | Legacy saves had no stable gameId and used technology ids renamed at the era-13 boundary; every deterministic RNG stream keys off gameId. |
| 2 | `late-resources` | Late-era resource deposits did not exist when the save was written and must be placed reproducibly from its own gameId. |
| 3 | `autonomy-network` | The autonomy/network subsystem added required containers plus cyber-unit plans that readers cannot synthesize. |
| 4 | `legacy-based-aircraft` | Aircraft persisted without a valid air base must be re-homed or removed; leaving them strands units the movement system cannot resolve. |
| 5 | `dual-era-world-age` | World Age became a derived majority of per-civ personal eras, replacing the single persisted era field. |
| 6 | `autonomy-network-postures` | Posture fields were added to every autonomy civ state after the container itself shipped. |
| 7 | `circular-manufacturing-choices` | Circular Manufacturing choices had to be re-derived against actually-built projects; a stale choice grants a material the empire never earned. |
| 8 | `combat-notification-details` | Combat notifications gained structured detail; entries written before it render as half-populated log rows. |
| 9 | `coastal-hulls-off-ocean` | #751 made coastal-only hulls illegal on open ocean; a save with one has a unit no movement rule can legally move. |
| 10 | `retimed-cavalry` | Cavalry moved era; an already-queued one is grandfathered exactly once without making new early Cavalry legal. |
| 11 | `retimed-knight` | Knight moved era after the Cuirassier retime; same one-time grandfathering contract as Cavalry. |
| 12 | `legacy-main-fixups` | #787 absorbed eighteen fixups that previously ran only on the hot-seat campaign-entry path, so solo saves never received them. |
| 13 | `coastal-battery-counterfire-turns` | Per-city Coastal Battery counterfire markers were added; a malformed or absent marker corrupts counterfire timing. |
| 14 | `barbarian-camp-pressure` | The coarse per-camp pressure ledger was added and is read without a fallback by the threat-pressure system. |
| 15 | `crisis-force-container` | Crisis forces became persisted world actors; the container must exist before any crisis can be resolved on load. |
| 16 | `crisis-force-records` | The crisis-force record shape changed after the container shipped. |
| 17 | `stampede-container` | Beast Stampede state became persisted and target-scoped. |
| 18 | `rogue-elephant-host-container` | Rogue Elephant Host state became persisted and target-scoped. |
| 19 | `rogue-elephant-host-records` | The host and crisis-force record shapes changed after their containers shipped. |
| 20 | `strategic-strike-ledger` | #545 MR4 made strategicStrikesReceivedFrom a DiplomacyState field; retaliation classification reads it as an append-only history. |
| 21 | `legendary-wonder-military-facts` | Legendary-wonder military facts became persisted quest evidence rather than being recomputed from later state. |
| 22 | `legendary-wonder-tactical-effects` | Owner-scoped tactical effect state became persisted; without it a completed wonder silently grants nothing. |
| 23 | `generated-generals` | #888 made the fallback-generated officer registry authoritative for identity; without it a generated General is renamed by a later name-pool edit. |
| 24 | `research-costs-v24` | #917 retuned technology costs; in-flight research must keep its invested percentage rather than its absolute progress. |
| 25 | `federalism-fields` | Federal Autonomy added two optional Civilization fields. See the corruption-repair registry: this step is scrub-only and takes a number solely so the repair has a version boundary. |
| 26 | `city-bombardment-tallies` | City.bombardment added the per-turn cap tally. Like 25, scrub-only — the number exists to give the repair a version boundary. |
| 27 | `vassalage` | #910 made vassalage bilateral; a one-sided or dangling role silently breaks protection obligations and independence checks. |
| 28 | `minor-civ-leagues` | #496 added the regional-compact container. Additive persistent container only; formation stays a world-turn action. |
| 29 | `domination-intel` | #985 MR2 persists only earned Domination observations; older saves receive an empty ledger rather than omniscient historical backfill. |
| 30 | `mars-mission-architecture-cost` | #986 added a building that requires Mars Robotics Initiative, flipping mars-mission-architecture's automatic pacing band and its research-pacing-formula cost from 2150 to 2975; in-flight research on it must keep its invested percentage, same pattern as migration 24. |
| 31 | `governance-policy-fields` | #987 added two optional Civilization fields for governance policies. Like 25, scrub-only — the number exists to give the repair a version boundary. |
| 32 | `governor-assignment-fields` | #928 added two optional Civilization fields for governor assignments. Like 25/31, scrub-only — the number exists to give the repair a version boundary. |
| 33 | `commerce-permissions` | #1499 MR02 made foreign commerce require commercial permission; a save written before it holds foreign routes nobody granted, so each gets the one-time route-only transition allowance sized to its own committed journey. Recorded here so a reload never refreshes it. |
| 34 | `trade-route-settlement` | #1501 MR04 made route income a settlement paid only for a completed round of validated service; an existing route therefore needs a payable-round budget derived from its own committed journey and a starting progress round, after which the normal per-round rules apply. |
| 35 | `trade-route-persistence` | #1502 MR05 retired the finite trip counter: a route no longer expires, so a save written before it must not keep a dead tripsRemaining value on its units. |
| 36 | `material-reserves` | #1506 MR09 activated hard-material production: a save written before it has no reserve ledger, and its legacy-entitled active work must receive one bounded native seed plus finite imported assistance exactly once. The schema guard is what prevents a reload from granting again. |
| 37 | `retired-market-access` | #1516 MR19 retired the instant access market. A pre-containment save may still carry purchased access entries; schema 36 already funded any active work they entitled, so this step converts a live luxury entry into delivered service coverage at its recorded expiry, drops a strategic entry without fabricating stock, and clears the list so no runtime branch reads it again. |
| 38 | `minor-civ-founded-turn` | #497 records when each city-state came into being so graduation eligibility can read a survival age. A city-state in an older save has no founding record, so it is stamped once with the load turn: it starts ageing from the upgrade rather than being treated as ancient, which keeps a legacy campaign from graduating anyone the moment the system exists. |
| 39 | `spies-leave-foreign-cities` | A spy may no longer stand on a city its owner does not hold: it infiltrates from the adjacent tile, and movement blocks every foreign city, allied ones included, for a spy. An older save can hold a spy parked on a foreign city (idle, or lying low after a failed attempt), which locked the owner out of its own city and stacked with what it trained. Each is moved once to a legal tile next to that city, else home to its capital; one with nowhere legal to go is kept, never deleted. |
| 40 | `ships-on-sailable-water` | Pirates now follow the same hull rules as every ship (no coast-only hull on open ocean), and the units-on-enterable-terrain invariant checks every ship. Deep-sea flotillas used to be crewed with coast-only galleys and corsairs on open ocean, where they could never sail. Such a flotilla hull is refitted in place as the lightest ocean-going pirate hull; any other ship on terrain it cannot enter moves once to the nearest water it can sail within three (a pirate hull with none is refitted too). Land units are left to their own designed recovery (#447); nothing is deleted. |
| 41 | `landmass-seam-tags` | Landmass tagging now follows the horizontal seam, so a continent crossing the edge of a wrapping map is one landmass, not two. An older save keeps its split tags (the load path only tags untagged land), which counted a city founded across the seam on the home continent as a foreign-landmass settlement and split threat pressure. The map is re-tagged once; records keyed by an old tag move to its new tag, keeping the later turn where two merge; a flat or already-correct map is unchanged. |
| 42 | `retimed-era-nine-units` | Mechanized Infantry and Mobile AA moved to era 10 technologies; an already-queued one is grandfathered exactly once without making new early ones legal. |
| 43 | `command-sequence` | #2455 (M1.1) introduces a required monotonic commandSequence counter for same-turn save ordering and mid-turn checkpoints; older saves without it upcast once to 0. |
| 44 | `rng-state` | #2456 (M1.2) introduces a versioned rngState contract describing stateless keyed streams and exact checkpoint-resumable stream state; older saves without it upcast once to version 1 with empty resumable streams. |

## 2. Compatibility normalization

**Admission criterion:** a safe default or an idempotent shape conversion for an
optional/additive field, where a save that predates the field is legal at every
schema version and every reader already tolerates its absence.

Run unconditionally on every load.

| Pass | Why old saves need no migration | Also schema step |
|---|---|---:|
| `autonomy-network-postures` | Posture fields are optional on every autonomy civ state and default to the centralized stance; a save without them is legal at any version. | 6 |
| `circular-manufacturing-choices` | The choice map is optional and re-derived from actually-built national projects, so an absent or stale map is always recoverable without a version step. | 7 |
| `crisis-archetypes` | A crisis archetype is derived data, re-read from the flavor definition every load; the persisted value is a cache, never the source of truth. | — |
| `religion-defaults` | #591 MR4: religions/cityFaith are absent on every save predating religion, and every reader uses `?? {}`. Purely additive. | — |
| `city-faith-conversion-progress` | #592 MR5: converts a legacy single-slot conversionProgress into the per-religion map. Idempotent — a ledger already in the new shape is returned untouched — so no version boundary is needed. | — |
| `barbarian-camp-pressure` | The pressure ledger is coarse, camp-owned, and fully re-derivable; an absent entry means "no observation yet", which is a legal state at any version. | 14 |
| `retimed-biplane-queues` | #678 retimed the Biplane. Grandfathers an already-queued legacy Biplane onto its legal fighter successor exactly once; idempotent, and it never makes a newly-illegal item legal, so no version boundary is needed. | — |

## 3. Corruption repair / defensive sanitation

**Admission criterion:** drops or repairs structurally impossible data that the game
itself never writes — a hand-edited, truncated, or externally-produced file.

Run unconditionally on every load. **A repair that actually fires on a save the game
wrote is a bug in the writer, not a reason to keep the repair.**

| Pass | What malformed input it defends against | Also schema step |
|---|---|---:|
| `missing-game-identity` | A save claiming a schema version but carrying no gameId is externally malformed — every deterministic RNG stream keys off gameId, so a missing one must be re-derived stably rather than left undefined. | 1 |
| `legacy-tech-grace` | Scrubs stale hard-resource retime-grace data down to the units that still legitimately hold it; a hand-edited grace list would otherwise keep an illegal unit buildable forever. | — |
| `generated-generals` | Drops structurally malformed generated-officer records (id/key mismatch, missing required fields) so a corrupt file cannot crash identity resolution or resurrect a garbage officer. | 23 |
| `general-career-ledger` | Drops malformed career events (not an object, missing/NaN turn, unknown type) without fabricating history for a General that has none. | — |
| `legendary-wonder-military-facts` | Drops persisted quest-evidence facts that fail structural validation, so a hand-edited file cannot satisfy a legendary-wonder quest step it never earned. | 21 |
| `legendary-wonder-tactical-effects` | Scrubs granted combat roles that are not real roles, so a corrupt file cannot hand a civ a tactical grant the wonder never confers. | 22 |
| `coastal-battery-counterfire-turns` | Removes non-integer per-city counterfire markers, which would otherwise corrupt counterfire-timing arithmetic. | 13 |
| `improvement-values` | Clamps unknown improvement ids to "none" and caps build timers at their definition maximum, so a hand-edited tile cannot complete an improvement that does not exist. | — |
| `bilateral-war` | Repairs one-sided, self-referential and duplicated MAJOR-civ war entries; a one-sided war silently drives war-weariness unrest, AI war-pressure and peace availability off a phantom (#995). | — |
| `cargo-reciprocity` | Repairs transport/cargo and carrier-aircraft links the load/unload/rebase helpers never break: a dangling or one-sided transportId, an over-capacity or wrong-owner manifest, a transport listed as cargo, and a based aircraft whose air base is gone (removed, like the game does on air-base loss) (#1000). | — |
| `vassalage` | Repairs one-sided, self-referential, duplicated and dangling vassalage roles; an impossible role silently breaks protection obligations and independence checks. | 27 |
| `tribute-contracts` | Drops standalone tribute contracts without valid terms, with an out-of-range payment or term, duplicated, or recorded on only one civ; a phantom contract would charge gold or block a demand. No payment or consent is created on load. | — |
| `spy-missions` | Recalls spies with incomplete active missions and clears leftover mission payloads on inactive spies, so a malformed save cannot leave an agent stuck or award an unearned result. | — |
| `domination-intel` | Drops malformed earned-Domination records from a current-version external save without reconstructing unearned history. | 29 |

## Dual registrations

A pass may be both a numbered step and an unconditional one, but only with a stated
reason — an undeclared dual registration is how a normalizer starts substituting for
a migration. Enforced by function identity, not by id.

| Pass | Schema step | Why it also runs unconditionally |
|---|---:|---|
| `autonomy-network-postures` | 6 | Schema 6 introduced the fields. It stays unconditional because a civ added mid-game (breakaway, rebellion statehood) is created without them and would otherwise never receive them. |
| `circular-manufacturing-choices` | 7 | Schema 7 first filtered the map. It stays unconditional because a project razed or captured after the save was written invalidates a choice the numbered step already accepted. |
| `barbarian-camp-pressure` | 14 | Schema 14 introduced the ledger. It stays unconditional because camps spawn continuously during play and a camp created after the save has no entry. |
| `missing-game-identity` | 1 | Schema 1 gives an unversioned save its gameId. The guarded pass here only fires for a save that claims version >= 1 yet has no gameId — a shape the game never writes. |
| `generated-generals` | 23 | Schema 23 defaults the registry for saves predating #888. The unconditional pass is the scrub half, which applies to any file regardless of version. |
| `legendary-wonder-military-facts` | 21 | Schema 21 introduced the facts list. The unconditional pass is the validation half — quest evidence is exactly the thing worth editing a save file to forge. |
| `legendary-wonder-tactical-effects` | 22 | Schema 22 introduced the effect state. The unconditional pass is the validation half, for the same forgery reason as the military facts above. |
| `coastal-battery-counterfire-turns` | 13 | Schema 13 introduced the markers. The unconditional pass is the malformed-value scrub. |
| `vassalage` | 27 | Schema 27 made vassalage bilateral. The unconditional pass is the impossible-shape repair, which must apply to any file regardless of version. |
| `domination-intel` | 29 | Schema 29 initializes the ledger for old saves, while this unconditional guard repairs a missing field that current writers never emit. |

## Unconditional pass order

The legacy tail order, preserved verbatim by #1023 — several passes read fields an
earlier pass defaults, so regrouping by registry would be a behaviour change dressed
as a refactor.

1. `missing-game-identity` (repair)
2. `autonomy-network-postures` (compatibility)
3. `circular-manufacturing-choices` (compatibility)
4. `legacy-tech-grace` (repair)
5. `crisis-archetypes` (compatibility)
6. `religion-defaults` (compatibility)
7. `generated-generals` (repair)
8. `general-career-ledger` (repair)
9. `vassalage` (repair)
10. `tribute-contracts` (repair)
11. `domination-intel` (repair)
12. `bilateral-war` (repair)
13. `cargo-reciprocity` (repair)
14. `city-faith-conversion-progress` (compatibility)
15. `retimed-biplane-queues` (compatibility)
16. `coastal-battery-counterfire-turns` (repair)
17. `improvement-values` (repair)
18. `barbarian-camp-pressure` (compatibility)
19. `legendary-wonder-military-facts` (repair)
20. `legendary-wonder-tactical-effects` (repair)
21. `spy-missions` (repair)
