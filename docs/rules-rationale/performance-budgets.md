# Performance budgets: how each optimisation works

Moved out of `.claude/rules/performance-budgets.md` (#2005); the rule keeps one instruction and the pinning test per
item. A snapshot: code and tests are authoritative.

## Whole-state `structuredClone` discipline (#1830)

Never call `structuredClone(state)` on hot paths that either already own a dedicated working clone (`runCompletedRound` keeps the input `state` as `beforeRound` and clones once for `working`; `processMajorCivStrategicTurnInPlace` already owns its per-civ clone) or only mutate one narrow slice (e.g. `applySatelliteSurveillance` / `applyMassSurveillanceReveal` shallow-copy only `civilizations[viewerCivId].visibility.tiles`). Pinned by `tests/systems/fog-of-war.test.ts` and `tests/perf/algorithmic-budgets.test.ts`.

**A round's phases own its working copy (#1934).** `runCompletedRound` copies the caller's state once and hands that
copy to its phases, so the campaign round (`runCampaignRound`) passes `{ ownsInput: true }` to the improvement turn,
the AI round (`processNonHumanMajorRound`, which then skips its execution copy but keeps the planning snapshot: plans
may hold its objects) and the world turn (`processTurn`, whose prelude then works on its input). Called on their own
they still copy, so every other caller is unchanged. Pass it only from a step whose input nobody else reads afterwards;
`tests/app/controllers/turn-round-replay.test.ts` fails if any other production file passes it. Before adding
`ownsInput` to another step, check that it never reads its input after the copy, or copy only what it reads: the
city-states' turn (`processMinorCivTurn`) works on the world turn's own state (`round-phases/minor-civs.ts`, the second
file that test allows) and copies only each civilization's diplomacy, which `applyVassalageWarConsequences` compares
with the result. `tests/systems/minor-civ-turn-owns-input.test.ts` plays it both ways, including a vassal joining its
overlord's new war. A test loop that never reads a round's input again may pass `ownsInput` too (from its second round
when the first input is a fixture the caller reuses).

**A quest transition copies only its quest records (#1934).** Progress, a reward, the next chain step and the four
turn reconciliations (`quest-objective-system.ts`, `quest-chain-system.ts`) start from
`withWritableQuestRecords(state, majorCivId, minorCivId)` (`src/systems/quest-objective-system.ts`), which copies the state
shell, `idCounters`, the major civ and the city-state's quest records and relationships, and nothing else. A write
outside those (a reward unit) replaces the container it changes (`units`, `civ.units`). A new write in a quest
transition either goes into one of those copies or replaces its own container. `quest-chain-system.test.ts` runs every
transition on a frozen input with a `structuredClone` spy, so a write to the input or a whole-state copy fails.

**An event never carries a `GameState` (#1934).** A round's events are buffered with a `structuredClone` of each
payload (`GameEventBuffer.emit`) and delivered after the round's state is adopted, so a payload holding the state paid
a whole-state clone per event and the listener read a stale copy anyway. The minor-civ events carried one and cost
13.3 s of clones across six long campaigns (5.6 s in veteran-large to round 120). A listener reads `getState()`, the
state the session holds when the event is delivered, and delivery (`deliver`, #551) queues the hot-seat entry; a
listener never queues one itself. `tests/core/game-event-buffer.test.ts` fails to compile if any `GameEvents` payload
gains a field that can hold a `GameState`.

## The idle-queue pass scores each state once (#1934)

`fillEmptyAIQueues` (`src/ai/ai-production.ts`) ranks every idle city against one state and then fills them in that
order. Two results are reused, both exact because nothing in the pass writes to a state in place (each enqueue
returns a new one): the research baseline, which depends only on the state, is computed once per state object for all
cities (`ResearchBaselineMemo`), and a city filled while the state is still the ranked one takes its ranking choice
instead of being scored again (the residual demands change only after an enqueue, which also replaces the state). A
change that makes candidate scoring read something other than the state and the residual demands must drop the
ranking reuse. Pinned by `tests/ai/ai-production.test.ts` (a frozen state, three idle cities, three baselines where
there were six).

## Full-map walks reuse one key list per round (#1934)

A walk over every tile (`for…in`, `Object.values`/`Object.entries` of `state.map.tiles`) inside a round goes through
`mapTileKeys(tiles)` (`src/systems/map-tile-keys.ts`): `for (const key of mapTileKeys(tiles)) { const tile = tiles[key]!; … }`.
`runCompletedRound` opens the cache (`withMapTileKeyCache`), and so does `processTurn` for a world turn called on its own,
so every walk of the same tile record in that round shares one key array, about five times cheaper than enumerating
6,400 keys again; the order is `for…in` order. Outside a round nothing is saved, because tests add map keys in place. Production code never adds or deletes a tile key during a
round (keys are fixed at map generation); a change that does must not run inside the cache. Pinned by
`tests/systems/map-tile-keys.test.ts`. A walk that looks a tile up by its coordinate (a visibility map) takes
`mapTileCoordKeys(tiles)` beside it: `coordKey(index, key, tile)` is `hexKey(tile.coord ?? parseHexKey(key))`, saved for
the round and checked against the tile's `q`/`r` on every use, so a replaced tile is keyed afresh.

## A city's projection settles only that city (#1934)

`projectCityOutput` (every yield projection, research and gold estimate) no longer builds the state
`assignCityFocus` / `normalizeWorkedTilesForCity` would return: `projectWorkedCity` picks the city's tiles the same way
and settles them with `normalizeWorkClaimsForCity`, which reads only the claims on that city's own tiles. A change to how
`normalizeCityWorkClaims` resolves a contested tile must change `normalizeWorkClaimsForCity` too; both are pinned against
a verbatim copy of the old whole-state pass (`city-work-claims-normalization.test.ts`) and against the whole-state path
(`city-work-projection.test.ts`).

## Operational routing remembers what a state shows each civilization (#1934)

`OperationalRouting` (`src/ai/ai-operational-routing.ts`) already kept one known map per state; it now also keeps, per
state object, the hexes a civilization's land units must route around (`blocked`, keyed by owner and spy-or-not, with
the sorted list its route keys use) and what that civilization perceives (`perception`: the fog-filtered state and its
occupancy count). A unit's own side never blocks it, so the answer depends only on the owner and whether the unit is a
spy. Both are exact for the same reason `maps` is: a state is never written in place, so a state object asked twice
gives the same answer. A routing object lives for one civilization's strategic turn, one seize, or one call. A change
that lets the answer depend on the unit itself (its position, its type beyond spy) must widen the key.

## A movement range asks Zone of Control from one index (#1934)

`getMovementRangeDetails` used to call `getZoneOfControlAt` for every tile it reached, and each call walked every unit in
the game. `createZoneOfControlProbe(state, mover)` (`zone-of-control-system.ts`) collects the hostile, ZoC-eligible,
same-domain units' hexes once per range and answers each tile from its neighbours. A change to what radiates ZoC changes
both; `zone-of-control-system.test.ts` pins the probe against `getZoneOfControlAt` on every tile of a mixed fixture.

## An attack scan indexes the tiles once (#1934)

`getAttackTargets` asks `canUnitAttackTarget`'s rules about every tile in range. It now groups the units and cities by
tile once per call (`indexedLookup`) and gives the same rules that index; a single `canUnitAttackTarget` call still scans
(`scanningLookup`). Both answer the same questions in the same order (units in `state.units` order, the first non-own
city in `state.cities` order), so the chosen defender is unchanged. `attack-targeting.test.ts` pins `getAttackTargets`
against `canUnitAttackTarget` on every tile of a dense fixture.

## A move's last-seen refresh visits only what it revealed (#1934)

After every move (`executeValidatedUnitMove`) and every `updateAndRefreshVisibility`, the last-seen refresh used to walk
all 6,400 map tiles to find the visible ones. `updateVisibility` now returns `visibleKeys` (the keys it marked
`'visible'`; it downgrades every earlier one to `'fog'`, so these are all of them), and
`refreshLastSeenPresentationsForCiv(state, civId, update)` visits only those while the state still holds that exact
visibility object and each key names its own tile (a tile's coordinate is the key it is stored under; nothing rewrites
it). Newly remembered tiles are added in map key order, as the walk adds them. Without the update, or when either check
fails, it walks the map as before. An in-place write to the visibility's tiles between the update and the refresh
would make `visibleKeys` stale, so pass the update only straight from `updateVisibility`.
`last-seen-presentation.test.ts` pins the result against the walk, key order included.

## A civilization's perception indexes its remembered resources (#1934)

`buildMajorCivPerception` merged each visible resource tile into the remembered ones with a `findIndex` over every
remembered resource, building a `hexKey` per comparison. It now keeps each entry's position key and the first index of
each key, so a visible tile replaces the same entry the scan found, and the final sort compares those saved keys. The
round scheduler only needs the cities a civilization knows of, so it calls `buildMajorCivKnownCities`, the same
collection the full perception uses. `ai-perception.test.ts` pins the resources against a verbatim copy of the old
scan and the known cities against the full perception.

