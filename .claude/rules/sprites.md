---
paths:
  - "src/adapters/renderer/sprites/**"
  - "src/adapters/renderer/terrain/**"
  - "src/adapters/renderer/improvements/**"
  - "src/adapters/renderer/hex-renderer.ts"
---
# Sprite & Terrain Visual System Rules

Asset inventory, palette, animation classes and prompt URLs: `docs/sprite-design-system.md`. The full recipes, pipeline
detail and history: `docs/rules-rationale/sprites.md`.

## Extension Recipes

- **Unit or building sprite:** write `FooSprite({ palette, svgOnly = false }: UnitSpriteProps | BuildingSpriteProps):
  string` in `units.tsx` / `buildings.tsx` (or use the `generate-sprite-prompt` skill), colour only through `palette.*`,
  and add one line to `UNIT_SPRITE_CATALOG` (wrapped in `withMotion`) or `BUILDING_SPRITE_CATALOG`. That line alone
  makes a new unit animate through the DOM overlay.
- **Terrain tiles:** 4 SVG variants in `terrain-tiles.ts` (`viewBox="0 0 128 111"`, local `<clipPath id="hex">`),
  variant `Math.abs(q * 7 + r * 13) % 4`, a `TERRAIN_TILES` entry and a `TERRAIN_COLORS` fallback.
- **Improvement marker:** `src/adapters/renderer/improvements/<name>-marker.ts`, `viewBox="0 0 48 48"`, no palette or animation.
- **Edge sprite (the rail segment):** drawn per segment, rotated and stretched between hex centres, and only when
  *both* endpoints qualify (`resolveTileHasRail`); otherwise the plain road line. Never a half or degraded variant.

## PNG Spritesheet Units (run beside the SVG sprites)

- A unit is PNG exactly when it has a `PNG_UNIT_SPRITES` row (`png-sprite-catalog.ts`); rollback is deleting the row
  (or its `STRIP_UNITS` entry). **The SVG sprite stays** as the fallback (`tests/adapters/renderer/sprites/png/`).
- Sheets, masks and manifests come only from `scripts/sprite-puppet/strips.py` (`STRIPS.md`) or the Nano Banana
  pipeline (`scripts/sprite-nano-banana/README.md`); never hand-edit a generated manifest or sheet. The exporter
  enforces the size budgets.
- **Civ colour is runtime:** `mask.png` plus CSS multiply on the overlay, the same result baked on Canvas. The source's
  faction cloth is saturated red and nothing else is red.
- Same overlay contract as SVG (`.cq-sprite-wrap.cq-png`, `data-state`, `--phase`) but never `.cq-v2`;
  `getUnitSpriteV2` is the one dispatch point. A state with no clip falls back to idle; a non-weapon gets no muzzle flash.
- **Provenance is mandatory** (`design/png-sprites/previews/<id>/provenance.json`) and the ledger family counts it
  (`asset-rights-ledger.test.ts`). Never put a free-form string in a style attribute (`resolvePngTint`).
- Change `PNG_STRIP_FEET_LINE` or the scale only on the owner's word after a screenshot review.

## Legendary Wonder Production Art (#613, #619)

- `LEGENDARY_WONDER_ART_IDS` is the single switch; every surface reads it. Adding art: a ≤ 24 KB 128×128 transparent
  PNG in `public/images/wonders/art/`, `design/wonder-art/<id>.provenance.json`, the id in the catalog and in the
  pinned lists of `legendary-wonder-art.test.ts` and `issue-613-wonder-art.spec.ts`, delete its `TODO(art)` and any
  legacy building placeholder. The canvas drawing stays as the fallback.
- Build URLs with `resolveAppAssetUrl`; panels go through `src/adapters/ui/legendary-wonder-icon.ts` only; `under-construction`
  never draws finished art; art appears only where the name is already shown; a failed load keeps the fallback.

## Building Production Art (#620)

- One `BUILDING_ART` row switches a building to its PNG; the SVG component stays as the fallback. The art is
  civ-neutral and `buildBuildingArtSvg` adds the owner's `Banner`. Files load on demand through `spriteLoadQueue`;
  never preload the set.
- Pipeline: `python3 -I scripts/building-sprite/building_sprite.py scan|preview|build <spec>`; originals never
  committed; provenance in `design/building-art/`; update the ledger count.
- **Every city-panel production list draws icons through `getProductionItemIconHtml(art, itemId, owner)`**, with the
  *city owner's* `{ palette, color }` (hot seat: never the viewer's). Never `getProductionIconForItem`
  (`city-panel-production-art.test.ts`, `unit-icon-source.test.ts`).
- **`src/adapters/ui` draws sprite art only through the `SpriteArt` port** (`src/application/ports.ts`; the renderer's `spriteArt`,
  handed in from `main.ts`), never by importing `src/adapters/renderer` (#2056 B4; the layer check refuses `ui → renderer`).

## DOM-Overlay Live Fallback For Uncovered Unit Sprites

- `getUnitSpriteV2` never returns `null`: without hand-authored v2 art it wraps the live catalog sprite in the
  `.cq-v2` shell (`isV2NativeUnit`). **Intentional; never revert to `null`** (`v2/index.test.ts`). Its inner `<svg>` is
  always 100% sized, and fallback sprites omit `data-kind`.

## Hard Rules

**Units and buildings:**
- Never import React or react-dom; never `Object.assign(window, ...)`; all civ colour flows through `palette`.
- `getUnit()` / `getUnitMotion()` / `getBuilding()` return `null` for an uncached pair (never throw) and request it;
  callers fall back to emoji. Neutral owners get a palette only via `spriteCache.ensureUnit`.
- Import `LOD_SPRITE_ZOOM_THRESHOLD` from `sprite-system.tsx`. `svgOnly={true}` omits the `<style>` tag.
- **`initSprites` runs once per `startGame()`**, never per turn or frame. Sprites are created on demand: never iterate
  the catalogs to preload; a consumer that knows what it will draw may seed `SpriteDemandItem`.
- **Images load through `spriteLoadQueue.schedule(priority, work)`**, never as a burst; the SVG string is generated
  inside `work` (`sprite-load-queue.test.ts`).
- **The cache is keyed by civ id *and colour*,** and every async step re-checks that its bucket is current before
  committing. Never add a cache keyed only by `(id, civId)` (`sprite-cache-lifecycle.test.ts`).

**Terrain tiles:** faction-neutral; exactly 4 variants per terrain; painted art through
`scripts/terrain-nano-banana/generate.py` with provenance in `design/terrain-atlas/`; choose tiles from charted terrain
for the current viewer; keep the SVG and `TERRAIN_COLORS` fallbacks.

**Improvement markers:** `0 0 48 48`, no animation, the earthy palette.

**Sprite overlay sizing:** never a hardcoded pixel size in `sprite-overlay.ts`; the wrapper is
`camera.hexSize × SPRITE_OVERLAY_WORLD_SIZE_FACTOR` (the `check-src-edit` hook blocks literals).

**Faction ↔ civType:** `CIVTYPE_TO_FACTION` (`render-loop.ts`) is keyed by real `CivDefinition.id`s; a new civ adds
an entry; never weaken its coverage test.

## Catalog Test Contract

`sprite-catalog.test.ts` requires a catalog entry for every `UnitType` and building, and
`tests/adapters/renderer/terrain/terrain-tiles.test.ts` covers the terrain variants. Fix a failure by adding the entry, never
by weakening the test.
