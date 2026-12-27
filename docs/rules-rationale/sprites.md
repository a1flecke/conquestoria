# Sprites: the long forms

Moved out of `.claude/rules/sprites.md` (#2005); the rule keeps the instructions. A snapshot: code, tests,
`docs/sprite-design-system.md` and the pipeline READMEs are authoritative. One claim below was already stale when it
moved: `tests/adapters/renderer/terrain/terrain-tiles.test.ts` does exist.

## The rule as it was

See `docs/sprite-design-system.md` for the full asset inventory, placeholder list, material palette, animation class reference, and GitHub raw URLs for Claude Design prompts.

---

## Extension Recipe — Unit or Building Sprite

1. Use the `generate-sprite-prompt` skill to produce a Claude Design prompt, or write the SVG yourself following the contracts in `docs/sprite-design-system.md`.
2. Copy the new `FooSprite` export function into `units.tsx` or `buildings.tsx`.
3. Signature must be:
   - Unit: `export function FooSprite({ palette, svgOnly = false }: UnitSpriteProps): string`
   - Building: `export function FooSprite({ palette, svgOnly = false }: BuildingSpriteProps): string`
4. Faction color must flow through `palette.*` only — no hardcoded hex colors for civ identity.
5. Add one line to `UNIT_SPRITE_CATALOG` (wrapped in `withMotion`) or `BUILDING_SPRITE_CATALOG` in `sprite-catalog.ts`.
6. Done — loader, renderers, and catalog tests pick it up automatically.

## Extension Recipe — Terrain Tiles (new TerrainType or first-time tile set)

1. Use the `generate-sprite-prompt` skill (Part B) to produce a prompt, or write SVGs yourself.
2. Each terrain type needs **4 SVG string variants** in `src/adapters/renderer/terrain/terrain-tiles.ts`.
3. SVG format: `viewBox="0 0 128 111"`, internal `<clipPath id="hex">` with polygon `"64,0 128,27.75 128,83.25 64,111 0,83.25 0,27.75"`, all visible content in `<g clip-path="url(#hex)">`.
4. Variation index: `Math.abs(q * 7 + r * 13) % 4` — same tile always renders same variant.
5. Add the terrain type to `TERRAIN_TILES` in `terrain-tiles.ts` and verify `getTerrainTile` covers it.
6. Register a fallback color in `TERRAIN_COLORS` in `hex-renderer.ts` (used while tiles are loading or if tile is missing).
7. `preloadTerrainTiles()` must be called once during game init alongside `initSprites()`; both live in `warmCampaignAssets` (`src/adapters/renderer/campaign-asset-warmup.ts`), which `startGame()` calls through its injected `warmMapAssets` (#2056 B4).

## Extension Recipe — Improvement Marker

1. Create `src/adapters/renderer/improvements/<name>-marker.ts` exporting a `const FOO_IMPROVEMENT_SVG: string`.
2. SVG format: `viewBox="0 0 48 48"`, no palette, no animation, `stroke-linecap="round"` throughout.
3. Replace the emoji entry in `IMPROVEMENT_ICONS` in `hex-renderer.ts` with an image-draw call using the new SVG (follow the `resource_outpost` pattern once it's implemented).

## Extension Recipe — Rail Segment (edge sprite, not a tile marker)

The rail segment (`src/adapters/renderer/improvements/rail-segment-marker.ts`) is the one visual asset in
this codebase that doesn't cleanly fit Unit/Building, Terrain Tile, or Improvement Marker. It is
closest to an Improvement Marker but differs in three ways — document any future edge-sprite the
same way:

1. **`viewBox 0 0 48 48`, no palette, no animation** — same as a standard Improvement Marker.
2. **Drawn per road *segment*, not per tile.** `hex-renderer.ts`'s `drawRailSegment` rotates and
   stretches the image along the line between two hex centers (`ctx.translate` to the segment
   midpoint, `ctx.rotate` by `Math.atan2(dy, dx)`, then `ctx.drawImage` sized to the segment
   length) — it is never drawn centered on a single hex the way `resource_outpost` is.
3. **Both-endpoints-required gate.** The sprite only renders when *both* tiles bounding the edge
   resolve `hasRail: true` (see `resolveTileHasRail` in `road-network.ts`); a segment with only
   one qualifying endpoint falls back to the plain road line — there is no half-rail asset. Any
   future edge sprite with a similar gated-pair condition should follow this same fallback
   pattern rather than rendering a degraded/partial variant.

---

## PNG Spritesheet Units (run beside the SVG sprites)

A unit may be drawn from a **painted PNG** instead of serialized SVG. Both renderers coexist: a unit is PNG exactly when it
has a row in `PNG_UNIT_SPRITES` (`src/adapters/renderer/sprites/png/png-sprite-catalog.ts`); every other unit keeps its SVG sprite.
Migrating a unit is one catalog row plus its generated manifest; migrating it back is deleting the row.

- **Pipeline:** every shipped PNG unit is a strip unit (see "Strip units" below): `scripts/sprite-puppet/strips.py` builds and exports
  `public/images/units/<id>/{sheet,mask}.png` plus `src/adapters/renderer/sprites/png/generated/<id>.manifest.ts`. Recipe and limits:
  `scripts/sprite-puppet/STRIPS.md`. The original one-image puppet rigs were retired in #1627; `puppet.py` stays only as the
  animation library `strips.py` imports. Never hand-edit a generated manifest or sheet.
- **Civ colour is runtime, not baked.** The sheet keeps the tinted region as a grey ramp and `mask.png` says how much of each pixel
  takes the owner's colour. The DOM overlay tints with a CSS mask + `mix-blend-mode: multiply`
  (`src/assets/png-sprite-animations.css`); the Canvas layer bakes the same result (`png-sprite-canvas.ts`). So a PNG unit works for
  any civ colour; the source image's faction-coloured cloth must be saturated red and nothing else red.
- **Same overlay contract as SVG sprites:** root `.cq-sprite-wrap.cq-png`, state via `data-state`, phase via `--phase`. The PNG player
  is deliberately **not** `.cq-v2`, so SVG animation selectors can never touch it. `getUnitSpriteV2` is the single dispatch point.
- **The SVG sprite stays.** A PNG unit keeps its `UNIT_SPRITE_CATALOG` entry: it is the fallback when the Canvas bake fails (no 2D
  canvas, sheet missing) and what a rollback returns to. `tests/adapters/renderer/sprites/png/` enforces this, plus manifest/file/strip-spec/provenance.
- **Provenance is mandatory:** every strip unit has `design/png-sprites/previews/<id>/provenance.json` (generator, prompts, originals' SHA-256,
  licence note). Generated art is never shipped without it.
- **No weapon effect on a non-weapon.** A non-offensive unit (observation balloon) gets a plain jolt for its attack row, never a muzzle flash.
- **Hard rules:** never put a free-form string in a PNG sprite style attribute (colours pass `resolvePngTint`'s hex check); no hardcoded
  pixel size (the overlay's wrapper size still comes from `camera.hexSize`); a state with no clip falls back to the idle row (the player's
  flagged fallback) — a state only has its own art when the manifest has a clip for it.

### Strip units (drawn strips, #1627)

A second producer writes PNG units: `python3 -I scripts/sprite-puppet/strips.py export scripts/sprite-puppet/strip-rigs/<id>.json`
repacks an approved preview (`design/png-sprites/previews/<id>/`) into the game's sheet and writes
`src/adapters/renderer/sprites/png/generated/<id>.manifest.ts` as a `PngUnitSprite` (exported as `sprite`, listed in `STRIP_UNITS` in the
catalog). Operating procedure: `scripts/sprite-puppet/STRIPS.md` ("Export to the game").

- **Layout.** Row 0 is the standing pose, one column per damage tier; then one walk row per tier (or one shared row), then the
  `attack`, `hurt` and `death` one-shots. Cells are wide (not square) and scaled by `--scale` (default 0.75). Damage tier comes from
  health (`toPngDamageTier`: 76-100 HP is tier 0, 51-75 tier 1, 26-50 tier 2, 0-25 tier 3).
- **Placement.** `baseline` is the feet row inside the cell; `PNG_STRIP_FEET_LINE` (0.8) puts it at 80% of the hex tile, centred. The
  strip's wrapper uses `overflow: visible` because a spear thrust is wider than its hex. Change the line or the scale only on the
  owner's word after a screenshot review.
- **One-shots play once** and hold their last frame (`attack` 1.5 s, `hurt` 0.7 s, `death` 1.2 s, mirrored from
  `pirate-sprite-state.ts` by the exporter and pinned by tests). A state with no clip falls back to the idle clip. A unit whose sprite
  has a `death` clip keeps its death pose on the map for its hold (`unitDeathSnapshots`), not only pirates.
- **Budgets.** At most 640 KB on disk and 24 MiB decoded per sheet; the exporter refuses beyond that and names the cause. The sheet is a
  256-colour palette PNG (watch smooth gradients for banding).
- **Rollback.** Delete the unit's `STRIP_UNITS` entry. The SVG sprite stays either way.
- **Provenance and ledger.** `design/png-sprites/previews/<id>/provenance.json` lists the originals' SHA-256s; strip units are counted in
  the ledger family `ChatGPT image generation (unit strips)` or `Nano Banana (unit strips)` (`tests/systems/asset-rights-ledger.test.ts`).
- **Automated Nano Banana producer.** A second production pipeline (`scripts/sprite-nano-banana/pipeline.py`, see `scripts/sprite-nano-banana/README.md`)
  generates the same `strip-rigs/<id>.json` sheets directly via Google's Nano Banana API with style-reference parity, automated `portrait_pixelate.py scan` + `strips.py` QC/retry, local Sign-Off Studio, and automated `strips.py export` + game/test/ledger wiring.

---

## Legendary Wonder Production Art (#613, #619)

A legendary wonder can have a painted PNG that replaces its canvas drawing everywhere it is shown, with the canvas drawing kept as the
fallback. The wonder's id in `LEGENDARY_WONDER_ART_IDS` (`src/application/view-models/legendary-wonder-art.ts`) is the single switch;
the map badge, the city production badge, the city-panel chooser/queue, the wonder panel and the Codex hero all read it, so nothing
else is edited per wonder.

**Adding art for another wonder:**
1. Generate a 128×128 transparent isometric PNG (square landmark, restrained period palette, no text/logos, readable at ~30 px) and save
   it as `public/images/wonders/art/<wonder-id>.png` (≤ 24 KB, RGBA, transparent corners).
2. Write `design/wonder-art/<wonder-id>.provenance.json` (tool, prompt, generation id, date, a licence note the owner has confirmed).
3. Add the id to `LEGENDARY_WONDER_ART_IDS`. `tests/adapters/renderer/wonders/legendary-wonder-art.test.ts` then checks the file, size,
   dimensions, transparency and provenance and pins the exact id list (update that list); add the id to `IDS` in
   `tests/e2e/issue-613-wonder-art.spec.ts`. Tests that need a wonder *without* art use `manhattan-project`.
4. Delete that wonder's `TODO(art)` line in `legendary-wonder-bespoke-assets.ts` and leave the draw function as the fallback.
5. If the wonder also has a legacy `BUILDING_SPRITE_CATALOG` placeholder, delete it (#619 did this for `wright-flyer`); the
   `sprite-catalog.test.ts` guard fails if one comes back.

**Prompting lessons (#619):** put the identifying silhouette first and cap secondary details at two; a prompt that lists canyon,
river, ships or a skyline gets the setting instead of the landmark (Hoover Dam and Wright Flyer each needed a second take). Name
the shape you want ("bowed in a curved arch", "biplane fills most of the image") and keep the base small.

**Hard rules:** never hard-code `/images/…` — build the URL with `resolveAppAssetUrl` (`src/application/view-models/asset-url.ts`); panels get the art
through `src/adapters/ui/legendary-wonder-icon.ts` (the one UI-layer entry; do not import `src/adapters/renderer/wonders/*` from another panel);
`under-construction` never draws finished art; art appears only where the wonder's name is already shown to the viewer; a failed load
must leave the canvas fallback in effect and be retried by the next `preloadLegendaryWonderArt()`.

---

## Building Production Art (#620)

A building can be drawn from a generated painted-isometric PNG instead of its SVG component. The switch is one row in `BUILDING_ART`
(`src/adapters/renderer/buildings/building-art-catalog.ts`); the SVG component **stays** in `BUILDING_SPRITE_CATALOG` as the fallback when the
file is missing or fails to load (a catalog test fails if it goes).

- **Civ-neutral art, runtime banner.** The PNG has no flag. `buildBuildingArtSvg` (`building-art-sprite.ts`) puts the art in a 192x192
  SVG frame with the owner's `Banner` over it, so civ colour still flows only from `palette`. A row's `bannerX`/`bannerY` places the pole
  (on the base plate's left corner for the Royal Mint); check it at 36 px in the city panel.
- **Two surfaces, one SVG.** The canvas bake (`sprite-loader.ts`) embeds the file as a data URI (`building-art-data-uri.ts`; an SVG loaded
  as an `<img>` cannot fetch), once per building and shared by every civilization, queued through `spriteLoadQueue` like any sprite. The
  city-panel icon (`city-panel-building-icon.ts`) references the file URL inside its inline SVG. Files load on demand: never preload the set.
- **Pipeline:** `python3 -I scripts/building-sprite/building_sprite.py scan|preview|build <spec>` (specs in `scripts/building-sprite/specs/`,
  originals in `$BUILDING_SOURCES_DIR`, never committed). The image is generated on flat magenta; the tool keys it, trims, pads to a square, shrinks to
  256 px, quantises to a palette PNG (<= 70 KB) and writes `design/building-art/<id>.provenance.json`. Update the `ChatGPT image generation
  (building sprites)` count in `docs/asset-rights-ledger.md` (`asset-rights-ledger.test.ts` fails otherwise).
- **Every production list in the city panel** (build chooser, unit rows, locked-items list and its "show more" expansion, the "Producing" line
  and the queue) draws its icon through `getProductionItemIconHtml(art, itemId, owner)` (`city-panel-building-icon.ts`; `art` is the `SpriteArt` port, #2056 B4), where `owner` is the required
  `{ palette, color }` of the *city's* owner (hot seat: never the viewer's seat). It returns, in order: a building with art as the 28 px art with
  the owner's banner (`data-building-art`); a unit as its real sprite (`data-unit-art`, from `getUnitIconSource`, `src/adapters/renderer/sprites/unit-icon-source.ts`:
  the SVG catalog, or the first frame of the PNG sheet for a unit with a manifest, held still by `.cq-png-static`; SVG ids are numbered per icon);
  anything else through `productionIconHtml` (a legendary wonder's art, or the `PRODUCTION_ICONS` emoji). Icons are decorative (`aria-hidden`, the
  name is always beside them). A new production list in the city panel uses this helper, never `getProductionIconForItem`. Pinned by
  `tests/adapters/ui/city-panel-production-art.test.ts` and `tests/adapters/renderer/sprites/unit-icon-source.test.ts` (catalog-driven: every trainable unit must
  resolve to a source).

---

## DOM-Overlay Live Fallback For Uncovered Unit Sprites

`getUnitSpriteV2` (`src/adapters/renderer/sprites/v2/index.ts`) no longer returns `null` for a unit type
with no hand-authored `UNIT_SPRITES` entry, or for a known unit type queried with a `faction`
string that doesn't match one of the 6 archetype-family keys (which happens for every minor-civ-
owned unit — `getFaction()` returns the raw owner id for any owner not in `state.civilizations`).
Instead it calls the live `UNIT_SPRITE_CATALOG` function directly (`{palette, svgOnly: true}`) and
wraps the result in the same `.cq-sprite-wrap.cq-v2` shell every pre-serialized sprite uses — see
`isV2NativeUnit(unitType)` to check which path a given unit takes.

**This is intentional and permanent — do not "fix" it by reverting to `null`.** It's what makes
"every unit animates via the DOM overlay" a structural guarantee (enforced by a test in
`tests/adapters/renderer/sprites/v2/index.test.ts` that loops over `UNIT_SPRITE_CATALOG` and asserts
`getUnitSpriteV2` is never `null`) instead of something that silently regresses whenever a new unit
ships without matching hand-authored v2 art — which is exactly what happened before issue #755.

- The inner `<svg>` this path produces is always `width="100%" height="100%"`, never a fixed pixel
  value — the DOM overlay's outer wrapper (sized from `camera.hexSize`) controls actual display
  size. A hook (`check-src-edit.sh`) blocks a hardcoded numeric width/height here.
- `data-kind` is deliberately omitted on fallback-tier sprites — no ambient-effect CSS class is
  `data-kind`-scoped, and guessing wrong risks triggering an unrelated body-plan animation rule.
- Fallback-tier units get ambient-effect animation (`.cq-glow`, `.cq-fire`, etc.) and idle motion,
  but not full limb-level walk-cycle art, weapon-pivot rotation, or secondary motion (capes,
  plumes, antennae). **Correction (found 2026-07-31, verified by reading
  `design/conquestoria-sprites/lib/units-v2.jsx` directly):** the 6 faction "archetypes" are
  **not** 6 separate hand-drawn body/armor illustrations — every v2-native sprite, including the
  file's own flagship example, uses `faction` only to derive 4-5 fill colors on one fixed shape,
  the same palette-recolor pattern the live catalog already uses. The real thing fallback-tier
  units are missing is the CSS-animation-hook wiring (`.cq-leg-l`/`.cq-leg-r`, `.cq-weapon` with
  pivot vars, `.cq-hit-spark`, etc.) — a rigging upgrade to the existing silhouette, not a
  redesign. Upgrading a specific unit to native v2 art is optional, incremental work — see the
  migration-backlog issue referenced in `docs/sprite-design-system.md`'s Units section for the
  recipe.
- Step 5 of the "Extension Recipe — Unit or Building Sprite" above (adding the catalog entry) is
  now sufficient by itself for a new unit to animate via the DOM overlay — writing v2-native
  archetype art is optional richness, not a required step.

---

## Hard Rules

**Units and buildings:**
- **Never import React or react-dom.** The custom JSX runtime in `jsx-runtime.ts` handles all JSX.
- **Never use `Object.assign(window, ...)`** in sprite files. All exports are named.
- **All civ color flows through `palette: FactionPalette`.** No hardcoded faction names or hex colors for civ identity.
- **`getUnit()`, `getUnitMotion()` and `getBuilding()` return `null` for uncached keys** — never throw — **and request the missing pair** (#1439 phase 5), so the next paint after the canvas is notified finds it. Callers fall back to emoji meanwhile.
- **`LOD_SPRITE_ZOOM_THRESHOLD` is exported from `sprite-system.tsx`** — import it there; do not redefine.
- **`SpriteFrame svgOnly={true}` omits the CSS `<style>` tag.** Browsers block CSS animations in SVG loaded as `<img>`.
- **Neutral owners (barbarians, minor civs) have no palette until the unit renderer supplies one** (`spriteCache.ensureUnit(type, ownerId, color)`, called when a sprite is missing); `getUnit('warrior', 'barbarian')` returns `null` until then.
- **Never call `initSprites` per-turn or per-frame.** It is called once in `startGame()` (through `warmCampaignAssets`, #2056 B4), with `collectSpriteDemand(state)` (the sprites the starting state needs). **Sprites are created on demand (#1439 phase 5):** an (id, civ) pair is built the first time something asks for it, never the whole catalog per civilization (that was ~500 images and ~0.4-0.8 GB of renderer memory per civ). A new sprite consumer reads through `getUnit`/`getUnitMotion`/`getBuilding` and needs no registration; a new place that knows what it will draw next may seed it through `SpriteDemandItem`. Never iterate the catalogs to preload.
- **Sprite images load through `spriteLoadQueue`, never as a burst (#1439 phase 4).** Creating many sprite images at once (a whole civilization was ~500) kept the main thread busy for seconds after the first paint (first input ~3.2 s later on a 2-civ save; scales with civ count). A new sprite loader schedules each image via `spriteLoadQueue.schedule(priority, work)`: `SPRITE_LOAD_CONCURRENCY` bounds how many are in flight, the SVG string is generated inside `work` (lazily, when its turn comes), and `SPRITE_PRIORITY` orders what is drawn at rest (`visible`: idle frames, buildings) before pirates and walk frames (`motion`). The queue starts work on a microtask so a synchronous burst is sorted first. `SpriteCache.request(id, civ)` resolves when that pair is cached, and the canvas is notified once its at-rest frames are ready and again at the end. Pinned by `tests/adapters/renderer/sprites/sprite-load-queue.test.ts`; measured by `yarn test:web-smoke:campaign-start` (see `docs/renderer-idle-redraw-audit.md` section 12).

- **The sprite cache outlives a campaign; images are tied to the palette they were built for (#1439 follow-up).** `startGame()` runs for a new game, a loaded save and hot-seat entry in one page session, and `createNewGame` reuses `player` as a civ id with a new colour. `SpriteCache` keeps one `CivSprites` bucket per civ id *and colour*: `registerCiv` with a different colour replaces the bucket (never serving the old art), and every queued/async step checks that its bucket is still the current one before decoding and before committing, so a late load from a replaced or released campaign is dropped (blob already revoked) and does not announce itself to the canvas. `initSprites` -> `beginCampaign`: unchanged civs+colours are idempotent (no repeat sprite or pirate work, neutral-owner art kept); a different campaign releases civs it no longer has; failed loads retry once per start, never per frame (`ensurePirates` likewise). Never add a cache keyed only by `(id, civId)` or a commit that does not re-check its bucket. Pinned by `tests/adapters/renderer/sprites/sprite-cache-lifecycle.test.ts`; `getSpriteCacheStats()` exposes entry counts.

**Terrain tiles:**
- **Never embed palette or faction color** in terrain tiles — they are faction-neutral.
- **Every TerrainType must have exactly 4 variants.** The atlas packs them in a 2×2 grid with gutters. The SVG fallback has a TypeScript tuple of 4 variants.
- **Use the Gemini terrain workflow for painted art.** `scripts/terrain-nano-banana/generate.py` exports exact pointy-top masks at 64, 128 and 256 px. Keep originals outside Git and record provenance in `design/terrain-atlas/`. Precache the 64 px atlas for every terrain and use the asset-ready signal when a requested atlas commits.
- **Use charted terrain for visuals.** Resolve live and remembered terrain for the current viewer before choosing a raster tile or blending an edge. Keep variant selection stable across wrapped copies and retain the SVG and flat fallbacks.
- **The `hex` clipPath id is local** to each SVG string — no cross-tile id collision risk since each is a standalone document.
- **Flat color fallback must always exist** in `TERRAIN_COLORS` for every terrain type; remove only when all 4 tile variants are confirmed loading.
- **Legacy SVG animation** uses inline `<animate>` / `<animateTransform>` on ocean, coast, volcanic, snow, tundra and swamp. Painted atlases are static. See `docs/sprite-design-system.md` for the SVG animation techniques.

**Improvement markers:**
- **viewBox must be `0 0 48 48`** — the hex renderer draws them at a fixed size.
- **No animation** — improvement markers are drawn on Canvas 2D directly.
- **Use the game's earthy palette** (`#5e3f24`, `#8a6a3a`, `#d4a13c`, etc.) — not arbitrary colors.

**Sprite overlay sizing:**
- **NEVER hardcode a pixel size** for the DOM sprite wrapper in `sprite-overlay.ts`. Wrapper size MUST be derived from `camera.hexSize × SPRITE_OVERLAY_WORLD_SIZE_FACTOR`.
- The container applies `scale(camera.zoom)`, so children are in world-space units. At `zoom = 2`, unit sprites (128px native) render at their design size; at `zoom = 3`, building sprites (192px native) render at their design size.
- The `check-src-edit` hook blocks any literal `width:NNNpx` or `height:NNNpx` in `sprite-overlay.ts`.

**Faction ↔ civType contract:**
- `CIVTYPE_TO_FACTION` in `render-loop.ts` MUST use real `CivDefinition.id` values as keys (`rome`, `egypt`, `england`, etc.) — never internal sprite palette names (`imperials`, `vikings`, etc.) as keys.
- When adding a new `CivDefinition` to `civ-definitions.catalog.ts`, also add a corresponding entry to `CIVTYPE_TO_FACTION` in `render-loop.ts`.
- Tests that exercise faction resolution MUST use real civType IDs, not internal palette names. The test `every CivDefinition.id has an explicit entry in CIVTYPE_TO_FACTION` must stay passing — never weaken it.

---

## Catalog Test Contract

`tests/adapters/renderer/sprites/sprite-catalog.test.ts` asserts that every `UnitType` and every building ID in `BUILDINGS` has a `UNIT_SPRITE_CATALOG` or `BUILDING_SPRITE_CATALOG` entry. This test **will fail** if you add a new type without the catalog line. Fix by adding the catalog line — never by weakening the test.

A parallel test for terrain tiles (`tests/adapters/renderer/terrain/terrain-tiles.test.ts`) should assert that every `TerrainType` value has all 4 variants. `terrain-tiles.ts` exists but this test directory is currently missing — add it when making terrain changes.
