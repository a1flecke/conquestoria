# Conquestoria Sprite Design System

Single source of truth for all visual assets: units, buildings, terrain tiles, improvement markers, and wonders. Read this before generating any Claude Design prompt or touching any sprite file.

---

## Asset Inventory

### Units — `src/adapters/renderer/sprites/units.tsx`
Registered in `UNIT_SPRITE_CATALOG` in `src/adapters/renderer/sprites/sprite-catalog.ts`.

Live render surfaces: the map's DOM overlay (`sprite-overlay.ts`) shows an animated unit sprite
whenever `getUnitSpriteV2()` (`src/adapters/renderer/sprites/v2/index.ts`) resolves one — either a
hand-authored v2-native sprite (one fixed silhouette per unit, recolored via a 4-5 color
faction palette — **not** 6 separate illustrations per unit, corrected 2026-07-31 after reading
`design/conquestoria-sprites/lib/units-v2.jsx` directly) or, as of #755, a live-fallback sprite
rendered directly from `UNIT_SPRITE_CATALOG` for everything else (the remaining unit types, plus
any minor-civ-owned unit regardless of type). Every unit type is guaranteed to animate via one of
these two paths — none silently render as a static Canvas bitmap anymore. What v2-native sprites
actually have that live-fallback sprites don't is CSS-animation-hook richness (articulated limbs,
weapon pivots, secondary motion), not extra art. `isV2NativeUnit(unitType)` tells you which path
a given type takes. See `.claude/rules/sprites.md`'s "DOM-Overlay Live Fallback" section for the
mechanism, and #759 ("art: migrate live-fallback unit sprites to native v2 archetype art") for the
incremental animation-hook-rigging backlog — run
`Object.keys(UNIT_SPRITE_CATALOG).filter(t => !isV2NativeUnit(t))` for the current, always-up-to-
date list (34 units as of 2026-08-01, after #759 batch 1 migrated `combat_drone`,
`autonomous_frigate`, `exosuit_infantry`, `propagandist`, and `drone_controller` — was 39 before
that, 24 when #759 was originally filed) rather than trusting a pasted snapshot.

**#759 batch 2.** The Cannon and the Grenadier were first given original code-authored native-v2 sprites, and both then became painted strips
(#1627), which take precedence, so the native-v2 drafts were dropped and no unreachable art stays in the tree. `cannon` (the thirteenth strip unit)
has a bronze barrel, a spoked wheel that turns on move, recoil with flash and smoke on fire, four damage tiers and a three-frame wreck. `artillery`
(the fourteenth) is an olive-drab steel howitzer with a gun shield and one spoked wheel, built the same way. `grenadier` (the fifteenth) is a biped in a
brass mitre cap who throws a fused grenade, drawn as a master, a damage sheet and attack, hit and defeat strips. `marine` (the sixteenth) is a biped in a white
pith helmet, open navy jacket, red jersey and sash with a drawn cutlass, built the same way. `infantry` (the seventeenth) is a modern biped in a camouflage uniform, combat helmet and plate-carrier vest with an assault rifle and a red armband, built the same way. `paratrooper` (the eighteenth) is an airborne biped in a sand-and-olive camouflage jump smock, netted helmet and reserve-parachute harness with a compact carbine and a red armband, built the same way. `mechanized_infantry` (the nineteenth) is a desert-tan wheeled troop carrier with four black tyres, a roof machine gun and a soldier in the roof hatch, built like the Tank (a master, a damage sheet and a wreck row, with the wheels spun and the bounce and recoil built in code). `swordsman` (the twentieth) is a medieval biped in a riveted helmet, chainmail and red tabard with a large round steel shield and an arming sword, built like the other bipeds. `warrior` (the twenty-first) is a tribal stone-age biped in a leather headband and a red rough-woven tunic with a stone-headed wooden club and a small round hide shield, built the same way. Each keeps its
`UNIT_SPRITE_CATALOG` SVG as the safe fallback for the Canvas layer and for load failure, and that SVG is also its rollback. #759 stays open. Two
tiers exist and should not be conflated: painted strip (PNG, 21 units) and live-fallback-only SVG (everything else), with native-v2 SVG
(hand-authored silhouette with animation hooks) the middle tier for units that have it.

**Third path — PNG spritesheet units.** A unit with a row in `PNG_UNIT_SPRITES`
(`src/adapters/renderer/sprites/png/png-sprite-catalog.ts`) is drawn from a painted PNG (sheet + tint mask, built by
`scripts/sprite-puppet/strips.py` from drawn strips) and tinted with the owner's colour at runtime;
`getUnitSpriteV2()` returns it before consulting the SVG tables, and the Canvas layer bakes the same frame. Its SVG
sprite stays in the catalog as the fallback. `isPngUnit(unitType)` tells you which units have migrated. See
`.claude/rules/sprites.md` "PNG Spritesheet Units" and `scripts/sprite-puppet/STRIPS.md`. Every PNG unit is a strip unit (#1627).

| Unit | Status | data-kind |
|------|--------|-----------|
| settler | ✅ sprite | civilian |
| worker | ✅ sprite | civilian |
| missionary | ✅ sprite (#594 MR7) | civilian |
| scout | ✅ sprite | civilian |
| scout_hound | ✅ sprite | hound |
| war_hound | ✅ sprite | hound |
| shadow_warden | ✅ sprite | spy |
| warrior | ✅ sprite | melee |
| swordsman | ✅ sprite | melee |
| pikeman | ✅ sprite | melee |
| archer | ✅ painted strips (#1627) | ranged |
| musketeer | ✅ sprite | ranged |
| galley | ✅ sprite | naval |
| trireme | ✅ sprite | naval |
| carrack | ✅ sprite | naval |
| galleon | ✅ sprite | naval |
| steamship | ✅ sprite | naval |
| troop_transport | ✅ sprite | naval |
| axeman | ✅ sprite | melee |
| spearman | ✅ painted strips (#1627) | melee |
| horseman | ✅ sprite | animal |
| cavalry | ✅ sprite (strip) | animal |
| knight | ✅ sprite | animal |
| crossbowman | ✅ sprite | ranged |
| catapult | ✅ sprite | naval |
| ballista | ✅ sprite | naval |
| spy_scout | ✅ sprite | spy |
| spy_informant | ✅ sprite | spy |
| spy_agent | ✅ sprite | spy |
| spy_operative | ✅ sprite | spy |
| spy_hacker | ✅ sprite | spy |
| caravan | ✅ sprite | civilian |
| expedition | ✅ sprite | civilian |
| cannon | ✅ painted strips (#1627) | ranged |
| grenadier | ✅ painted strips (#1627) | ranged |
| rifleman | ✅ painted strips (#1627) | ranged |
| ironclad | ✅ painted strips (#621 puppet, #1627 strips) | naval |
| machine_gunner | ✅ painted strips (#1627) | ranged |
| pre_dreadnought | ✅ painted strips (#1627) | naval |
| tank | ✅ painted strips (#621 puppet, #1627 strips) | melee |
| submarine | ✅ painted strips (#1627) | naval |
| observation_balloon | ✅ painted strips (#1627) | air |
| biplane | ✅ painted strips (#621 puppet, #1627 strips) | air |

**#621 military visual identity.** The eight units that were the last `TODO(art)` placeholders now ship as painted strips (#1627);
their SVG functions in `units.tsx` stay as the fallback and say so in a comment. Each unit's provenance is
`design/png-sprites/previews/<id>/provenance.json`. Review them with `?scenario=strip-units-showcase`.

### Legendary Beasts — `src/adapters/renderer/sprites/beasts.tsx`
Registered in `UNIT_SPRITE_CATALOG` in `src/adapters/renderer/sprites/sprite-catalog.ts`.

| Unit | Status | data-kind |
|------|--------|-----------|
| beast_boar | ✅ sprite | — |
| beast_wolf | ✅ sprite | — |
| beast_basilisk | ✅ sprite | — |
| beast_sea_serpent | ✅ sprite | beast-serpent |
| beast_wurm | ✅ sprite | beast-serpent |
| beast_roc | ✅ sprite | beast-winged |
| beast_hydra | ✅ sprite | beast-serpent |

### Buildings — `src/adapters/renderer/sprites/buildings.tsx`
Registered in `BUILDING_SPRITE_CATALOG` in `src/adapters/renderer/sprites/sprite-catalog.ts`.

Live render surfaces:
- **City production badge (#658)** — the hex map's `drawCityProductionBadgePass` in
  `src/adapters/renderer/city-render-passes.ts` draws the queued building's sprite via
  `spriteCache.getBuilding()` — or the queued unit's sprite via `spriteCache.getUnit()` — falling
  back to the `PRODUCTION_ICONS` emoji while sprites load; a queued legendary wonder with production art (#613) draws that art,
  and any other legendary wonder keeps the construction emoji.
  Canvas-rasterized, always static (see sprite-loader.ts's two-pipeline note below).
- **City panel Buildings list** — `src/adapters/ui/city-panel-building-icon.ts`'s
  `getAnimatedBuildingIconHtml()` (fed the renderer's art through the `SpriteArt` port, #2056 B4) renders every *built* building as a small (36px) animated
  `.cq-v2` DOM sprite next to its row, picking up `sprite-animations-v2.css` idle animation for
  free. Falls back to `PRODUCTION_ICON_FALLBACK` (🏗️) for the ~70 of 74 legendary-wonder ids with
  no `BUILDING_SPRITE_CATALOG` entry (only `pyramids`, `colosseum`, `great_library` and `lighthouse`
  have one).

Both consumers read the same `BUILDING_SPRITE_CATALOG`; nothing else (map diorama tiles, a
build-chooser preview, damage-tier states) is wired to it yet — do not claim those in art prompts.

**#712 defensive buildings:** `bunker` was de-aliased from `StarFortSprite` and now has a
bespoke `BunkerSprite` — a static reinforced-concrete casemate (earth berm, horizontal firing
slit, steel blast door). `CoastalBatterySprite` was refined to read unmistakably as fixed shore
artillery (concrete parapet with the sea at its base, two armoured guns firing seaward, shell
stacks, a squat rangefinder). Both keep faction identity to a small corner standard only.
`star_fort` still uses `StarFortSprite` (a different building, out of #712's scope). Contact
sheet: `docs/reviews/assets/issue-712/sprite-preview.html` (regenerate with
`scripts/write-issue-712-review-data.ts`). Live review: `?scenario=fort-citadel-visuals-712`.

| Building | Status | Category |
|----------|--------|----------|
| granary | ✅ sprite | food |
| herbalist | ✅ sprite | food |
| aqueduct | ✅ sprite | food |
| workshop | ✅ sprite | production |
| forge | ✅ sprite | production |
| lumbermill | ✅ sprite | production |
| quarry-building | ✅ sprite | production |
| bronze-workshop | ✅ sprite | production |
| iron-foundry | ✅ sprite | production |
| masonry-works | ✅ sprite | production |
| siege-workshop | ✅ sprite | military |
| library | ✅ sprite | science |
| archive | ✅ sprite | science |
| observatory | ✅ sprite | science |
| marketplace | ✅ sprite | gold |
| harbor | ✅ sprite | gold |
| dock | ✅ sprite | food |
| barracks | ✅ sprite | military |
| walls | ✅ sprite | military |
| stable | ✅ sprite | military |
| armory | ✅ sprite | military |
| ranch | ✅ sprite | food |
| cavalry-academy | ✅ sprite | military |
| war-academy | ✅ sprite | military |
| temple | ✅ sprite | culture |
| monument | ✅ sprite | culture |
| amphitheater | ✅ sprite | culture |
| shrine | ✅ sprite | culture |
| forum | ✅ sprite | culture |
| safehouse | ✅ sprite | espionage |
| intelligence-agency | ✅ sprite | espionage |
| security-bureau | ✅ sprite | espionage |
| caravanserai | ✅ sprite | gold |
| bank | ✅ sprite | gold |
| stock_exchange | ✅ sprite | gold |

**Note:** this table predates Eras 5–13 and was never kept current for them — treat any
building/unit not listed above as unverified by this table rather than assuming placeholder
status. One exception, tracked explicitly because of #652: as of 2026-07-27, **all 20 Era 13
units/buildings have bespoke, non-placeholder sprites** — the 5 units (`combat_drone`,
`autonomous_frigate`, `exosuit_infantry`, `propagandist`, `drone_controller`) and all 15
buildings, including the 3 national projects (`national_ai_assurance_program`,
`circular_manufacturing_network`, `mars_robotics_initiative`), which read as empire-scale
campuses per `.claude/rules/balance-wonders-and-projects.md`'s national-project conventions. #652 is fully
shipped; `sprite-catalog.ts` has no remaining Era 13 alias comments.

**Ambient effect classes (`.cq-glow`, `.cq-fire`, `.cq-smoke`, `.cq-spark`, `.cq-dust`,
`.cq-peek`, `.cq-wheel`, `.cq-banner-cloth`, `.cq-beacon`, `.cq-crowd-fig`) were fixed alongside
this batch (2026-07-27).** They were referenced by dozens of already-shipped sprites (and listed
in `sprite-animations-v2.css`'s own reduced-motion pause block) but had no real animation rule
anywhere — silently inert since whenever each was first used, not something introduced by Era
13. See `tests/adapters/renderer/sprites/sprite-animations-v2-css.test.ts` for the regression test that
would have caught this and now guards against it recurring.

### Terrain Tiles — `src/adapters/renderer/terrain/terrain-tiles.ts` (not yet created)
13 terrain types × 4 variants each = 52 tiles. Variant chosen by `Math.abs(q*7 + r*13) % 4`.

| Terrain | Status | Base Color |
|---------|--------|------------|
| grassland | ✅ 4 tile variants | `#5b8c3e` |
| plains | ✅ 4 tile variants | `#c4a94d` |
| desert | ✅ 4 tile variants | `#e0c872` |
| tundra | ✅ 4 tile variants | `#a0b8a0` |
| snow | ✅ 4 tile variants | `#e8e8f0` |
| forest | ✅ 4 tile variants | `#3d6b3d` |
| hills | ✅ 4 tile variants | `#8b7355` |
| mountain | ✅ 4 tile variants | `#6b6b7b` |
| ocean | ✅ 4 tile variants (animated) | `#2a5f8f` |
| coast | ✅ 4 tile variants (animated) | `#4a8faf` |
| jungle | ✅ 4 tile variants | `#2d5a2d` |
| swamp | ✅ 4 tile variants (animated) | `#4a6b4a` |
| volcanic | ✅ 4 tile variants (animated) | `#5a3a3a` |

### Improvement Markers — `src/adapters/renderer/improvements/improvement-treatment.ts`
The strategic map draws improvements through `drawImprovementTreatment` (a deterministic
canvas treatment per family) — **not** as emoji. `IMPROVEMENT_ICONS` in `src/adapters/renderer/hex-renderer.ts`
is a *compatibility/inspection* table for UI consumers; the map renderer never reads it for
anything except `resource_outpost`'s pre-load fallback. Do **not** open replacement-art work for
a deterministic treatment: it is the intended production renderer.

Status vocabulary used below: **treatment** = deterministic canvas production renderer;
**asset** = SVG/image normal path; **load fallback** = safe stand-in only while an asset
loads/fails; **placeholder** = genuinely unresolved, links an open issue.

| Improvement | Map renderer (live) | Status | `IMPROVEMENT_ICONS` (inspection only) |
|-------------|---------------------|--------|----------------------------------------|
| farm | `field-rows` treatment | ✅ treatment | `'🌾'` |
| mine | `worked-rock` treatment | ✅ treatment | `'⛏️'` |
| quarry | `worked-rock` treatment | ✅ treatment | `'⚒️'` |
| oil_well | `worked-rock` treatment | ✅ treatment | `'🛢️'` |
| lumber_camp | `managed-timber` treatment | ✅ treatment | `'🪵'` |
| watermill | `water-wheel` treatment | ✅ treatment | `'💧'` |
| plantation | `orchard-rows` treatment | ✅ treatment | `'🌿'` |
| pasture | `fence-lines` treatment | ✅ treatment | `'🐂'` |
| camp | `small-camp` treatment | ✅ treatment | `'⛺'` |
| resource_outpost | SVG marker, `src/adapters/renderer/improvements/resource-outpost-marker.ts` (inline SVG string rasterised once by `preloadOutpostMarker()`, no network fetch) | ✅ asset; `'🚩'` emoji is a **load fallback** only (drawn until the image is cached) | `'🚩'` |
| fort | SVG marker, Fort tier (`src/adapters/renderer/improvements/fort-marker.ts`, #712) — earthwork berm + timber palisade + blockhouse; Canvas-primitive fallback before `preloadFortMarker()` resolves | ✅ asset | `'🏰'` |
| fort (Citadel tier) | SVG marker, Citadel tier (same file, #712) — same enclosure in masonry with corner bastions + a tall crenellated keep; tier chosen by `getFortMarkerTierForPresentation` (owner has `fortification-engineering`) | ✅ asset | `'🏰'` |

No improvement is currently a genuine placeholder.

Fort/Citadel markers are **faction-neutral** like every other improvement marker (earthy
palette, one neutral amber pennant). They are drawn via `drawImprovementTreatment` →
`drawFortMarker`; there is **no pillaged/damaged variant** — pillaging a fort tile sets
`improvement:'none'` and the marker is removed. The generic under-construction treatment
(42% alpha + `Nt` countdown) still applies.

Roads are **not** an improvement marker — they're a tile overlay (`HexTile.hasRoad`) drawn as
programmatic canvas lines between hex centers in `src/adapters/renderer/hex-renderer.ts` → `drawRoads`,
the same technique used for rivers (`drawRivers`). Plain (non-rail) segments still use this
line-draw technique.

### Rail Segment — `src/adapters/renderer/improvements/rail-segment-marker.ts`
✅ SVG marker (steel rails + wooden ties, `src/adapters/renderer/improvements/rail-segment-loader.ts` for the
cached `HTMLImageElement`). Drawn by `drawRoads`/`drawWrapGhostRoads` in place of the plain road
line on any segment where **both** endpoint tiles resolve `hasRail: true` (owner has completed
`railway-expansion` — see `resolveTileHasRail` in `src/domain/world/rail.queries.ts`). This is a
non-standard extension of the Improvement Marker contract — see the "Rail Segment" recipe in
`.claude/rules/sprites.md` for the differences (per-edge rotation, both-endpoints-required).

### City Map Badges — `src/adapters/renderer/city-render-passes.ts`
Small circular badges drawn above a city on the map (not tile improvements). Follow the
Improvement Marker asset contract (`viewBox 0 0 48 48`, no palette, no animation,
`HTMLImageElement` cache + emoji fallback while loading).

| Badge | Status | Trigger |
|-------|--------|---------|
| world-pressure crisis — famine | ✅ SVG marker (`src/adapters/renderer/improvements/crisis-badge-markers.ts`, #594 MR7 / #618) — teardrop | `worldPressureCrisis === 'famine'` |
| world-pressure crisis — outbreak | ✅ SVG marker (same file, #618) — spore cluster joined to a core | `worldPressureCrisis === 'outbreak'` |
| world-pressure crisis — catastrophe | ✅ SVG marker (same file, #618) — jagged bolt | `worldPressureCrisis === 'catastrophe'` |
| world-pressure crisis — hunt | ✅ SVG marker (same file, #618) — three claw slashes | `worldPressureCrisis === 'hunt'` |
| world-pressure (load / unknown-archetype fallback) | `'⚠️'` emoji — **load fallback** only, drawn until the archetype's image is cached or for an archetype this build has no badge for | any active crisis |
| loyalty-pressure | ✅ SVG marker (`src/adapters/renderer/improvements/loyalty-pressure-badge-marker.ts`, #1620) — pale loyalty crest split by a fissure and pinched by two inward pressure arrows; abstract invented-faith art, no real-world religious symbol. `'🙏'` remains only the while-loading / load-failure fallback | active foreign-faith loyalty pressure (`loyaltyPressure`) |
| religion badge | ✅ SVG marker (`src/adapters/renderer/improvements/religion-badge-marker.ts`, #594 MR7), two variants (own-faith / foreign-faith) | city has a resolved `cityFaith` entry (`religionBadge`) |

### Legendary Wonders — `src/domain/production/legendary-wonders.catalog.ts`
**Production art (#613, #619)** — thirteen Era 5–9 wonders have a painted 128×128 transparent isometric PNG each, generated with Sprite-AI
(sprite-ai.art, `sprite_generate`, `asset_type: prop`, `camera_perspective: isometric`, 1 token per generation, owner-approved
2026-10-13 for the Era 5–7 six and 2026-10-14 for the Era 8–9 seven; #619 spent 10 tokens, 3 on Hoover Dam and 2 on Wright Flyer
because the first takes buried the dam in canyon walls and drew a small, low biplane). The files are `public/images/wonders/art/<wonder-id>.png`, the ids and their path are in
`src/application/view-models/legendary-wonder-art.ts`, and every file has a provenance record in
`design/wonder-art/<id>.provenance.json` (tool, prompt, generation id, date, licence note). The set:
Era 5–7: `palace-of-the-sun`, `iron-arsenal`, `merchant-admiralty`, `crystal-palace`, `suez-canal`, `continental-congress`.
Era 8–9: `eiffel-tower`, `brooklyn-bridge`, `trans-siberian-railway`, `panama-canal`, `empire-state-building`, `hoover-dam`,
`wright-flyer`.

| Surface | What it shows | Owner |
|---|---|---|
| Map wonder badge | the PNG, drawn inside the aura; **the canvas drawing is the fallback** (offline, 404, still loading) | `drawLegendaryWonderLandmarkGlyph` + `legendary-wonder-art-loader.ts` |
| Map city production badge | the PNG for a queued `legendary:<id>`; other wonders keep the construction emoji | `drawCityProductionBadgePass` |
| City panel chooser / "Producing" / queue rows | a 28 px `<img>` in place of the shared wonder emoji | `src/adapters/ui/legendary-wonder-icon.ts` (`productionIconHtml` + `hydrateLegendaryWonderIcons`) |
| Wonder panel project cards, Codex page hero | the same art beside the title / hero; the Codex keeps its credited source photo | `createLegendaryWonderThumbnail` via `legendary-wonder-icon.ts` |

Behaviour worth knowing: the art is static, so these six wonders no longer play their canvas glints (`metadata.motion`) while the
PNG shows; `under-construction` still draws the ghost arc, never the finished art; a wonder with no art is byte-for-byte what it was.
`preloadLegendaryWonderArt()` runs at campaign start, never rejects, shares in-flight loads and retries failed images on the next
call. The service worker runtime-caches the PNGs after the first fetch. URLs are built with `resolveAppAssetUrl` (the build base is
`/conquestoria/` on the web, `./` on Tauri) — never hard-code `/images/…`.

**Known gaps against the original briefs (owner accepted the art as is):** `iron-arsenal` has no galleys in slips;
`crystal-palace` shows no transept or visible machinery; `suez-canal` has one small boat, no steamship queue, and reads a little like a
river; `merchant-admiralty` and `crystal-palace` are near-monochrome blue (contrast is carried by the aura on ocean tiles). A
regeneration is one token each; replace the PNG and update its provenance record.

**Known gaps against the Era 8–9 briefs (owner accepted the art as is):** `trans-siberian-railway` and `panama-canal` read as
island vignettes rather than a long line of track or an aerial lock sequence, and the canal shows two ships, not one;
`hoover-dam` is canyon-heavy, with the arch and its two intake towers small against the rock; `wright-flyer` shows the pilot and
front elevator but not the two observers, and its wings read more symmetrical than the real canard layout;
`brooklyn-bridge` shows one small ferry and no river traffic. None needed regeneration after the contrast check on grass, desert,
ocean and dark terrain.

No wonder has a `TODO(art)` left in `legendary-wonder-bespoke-assets.ts`; every canvas drawing there is the offline / load-failure
fallback. Codex photos live in
`public/images/wonders/codex/*.jpg` (lore art with attribution in `docs/wonder-codex-source-ledger.md`, a separate layer).

Building-sprite placeholders exist for these four wonders (registered in `BUILDING_SPRITE_CATALOG`; `wright-flyer`'s was deleted
in #619 when it got production art, and `tests/adapters/renderer/sprites/sprite-catalog.test.ts` pins that it stays gone):

| Wonder | Sprite status | Era | Bespoke canvas draw |
|--------|---------------|-----|---------------------|
| pyramids | ✅ SVG sprite | 1 | — |
| colosseum | ✅ SVG sprite | 3 | — |
| great_library | ✅ SVG sprite | 2 | — |
| lighthouse | ✅ SVG sprite | 4 | — |

---

## Visual Language

### Style
- **Flat geometric SVG.** No photorealism, no gradients, no blur filters.
- **Medieval/ancient theme**, Eras 1–4 (Stone Age → Renaissance). Era 5 (Industrial+) exists but is rare.
- **2.5D perspective.** Figures face right, slightly toward the viewer. Not top-down, not full side-on.
- **Warmth.** Earthy, hand-made feel. Ink line `#1f1a14` holds everything together.

### Line Weights
- Major outlines: `stroke="#1f1a14"` `strokeWidth="1"`
- Interior detail: `strokeWidth="0.5"–"0.8"`
- Thin highlights: same color, `opacity="0.3–0.5"`

### Material Palette (`MATERIAL_PALETTE` in `sprite-system.tsx`, aliased as `P`)
```
skin:   warm=#d4a373  cool=#b08968  deep=#8a5a3c
cloth:  tunic=#c19a6b  linen=#e6dcc6  wool=#7a6e5b  dye=#5b4a7a
metal:  iron=#5a6068  steel=#8a929b  bronze=#b8895a  gold=#d4a13c  shine=#e8edf2
wood:   light=#c19a6b  mid=#8a6a3a  dark=#5e3f24
stone:  light=#c4b8a4  mid=#9a8e78  dark=#6a5e4a
thatch: straw=#d6b46a  shadow=#8a6a3a
ground: grass=#7ea860  dirt=#a08260  sand=#d8c896  water=#3a6e94
ink:    line=#1f1a14   soft=#3a3228
hud:    food=#7bb850  prod=#c98a3a  gold=#e8c64a  sci=#5fb4d4  cult=#c46db4  mil=#c4413a  esp=#7a5ec4
```

### Faction Color (`FactionPalette`)
```typescript
{ dark: string; mid: string; bright: string; trim: string }
```
Generated by `derivePalette(civColor)` in `sprite-system.tsx`. Every unit/building receives a `palette` prop — never hardcode a faction name or civ color.

- `palette.mid` → primary cloth/armor fill
- `palette.dark` → belt, shadow, outlines
- `palette.bright` → gem, glow, highlight dot
- `palette.trim` → heraldic accent, flag circle

---

## Sprite Contracts

### Unit Sprite
```typescript
export function FooSprite({ palette, svgOnly = false }: UnitSpriteProps): string
```
- **ViewBox**: `0 0 128 128`
- **Wrapper**: `<SpriteFrame svgOnly={svgOnly}>` — never a raw `<svg>`
- **Required**: `<Shadow />`, `<HexBase />`
- **Humanoid figures**: `<Humanoid cx={64} cy={70} ... />`
- **Faction pennant**: `<Banner x={…} y={…} palette={palette} scale={0.7} />`
- **data-kind on outermost group**: `civilian | melee | ranged | naval | hound | spy`
- **Animation**: CSS class names only — `cq-sprite-figure`, `cq-arm-l/r`, `cq-leg-l/r`, `cq-weapon`, `cq-cape`, `cq-plume`, `cq-sail`, `cq-shadow`, `cq-step-dust`

### Building Sprite
```typescript
export function FooSprite({ palette, svgOnly = false }: BuildingSpriteProps): string
```
- **ViewBox**: `0 0 192 192`
- **Wrapper**: `<BuildingFrame label="Name" sub="Category" category="gold|food|…" svgOnly={svgOnly}>`
- **Required**: `<BuildingPlinth w={…} />`, `<Banner … palette={palette} />`
- **Effect classes**: `.cq-fire`, `.cq-smoke[--b][--c]`, `.cq-spark[--b][--c]`, `.cq-glow`, `.cq-peek`, `.cq-dust`
- Wave/rocking: inline `<animate>` elements (see `DockSprite`)

### Building Production Art (#620)

A building listed in `BUILDING_ART` (`src/adapters/renderer/buildings/building-art-catalog.ts`) is drawn from a generated **painted isometric PNG**
(256 px, transparent, no flag, `public/images/buildings/art/<id>.png`) with the owner's `Banner` over it, instead of its SVG component;
the SVG stays as the fallback. Built through `scripts/building-sprite/building_sprite.py` from an image generated on flat magenta.
Style (locked paragraph reused in every prompt): isometric three-quarter view from above and slightly right, one building on a small
square stone base plate, hand-painted 2D game art, bold dark ink outline, flat cel shading with soft highlights, earthy saturated palette,
readable at 40 px, no ground scenery, no text. This is a different look from the flat SVG buildings; they are being replaced
set by set. Art so far: all 24 buildings of #620's inventory (16 national projects and 8 Era 1–5 buildings that used to borrow another
building's sprite), plus Granary, Herbalist, Ranch and Aqueduct (#1537), Lumbermill, Quarry, Masonry Works and Workshop (#1538), Bronze Workshop, Forge and Iron Foundry (#1539), and Barracks, Stable, Armory, Cavalry Academy and War Academy (#1543), and Temple, Shrine, Monument, Amphitheater and Forum (#1545), and Marketplace, Caravanserai, Bank and Stock Exchange (#1541), and Library, Archive and Observatory (#1540), and Dock, Harbor and Coastal Battery (#1542), and Walls, Siege Workshop and Bunker (#1544), and Courthouse, Regional Capital and Military Administration (#1546), and Safehouse, Intelligence Agency, Security Bureau, Signals Bureau and Surveillance Agency (#1547), and Nuclear Arsenal, Atomic Laboratory, Atomic Weapons Program, Warhead and Nuclear Power Plant (#1548), and Radar Station, SAM Site, Helicopter Base and Missile Silo (#1549), and Central Bank, UN Delegation, Public Hospital and Television Station (#1550), and Chemical Plant, Rocket Program, Postwar Reconstruction and Space Program Initiative (#1551), and Space Center, First Satellite Launch, Semiconductor Fabricator and Research Network (#1552), and Genetic Research Lab, Transplant Hospital, Agricultural Research Station, Environmental Agency and Green Revolution Program (#1553), and Container Port, Arms Control Treaty and Strategic Air Command (#1554), and Network Operations Center, AI Safety Institute, National AI Assurance Program and Civic Media Forum (#1555), and Drone Fabricator, Ocean Robotics Yard, Circular Fabricator and Circular Manufacturing Network (#1556), and Electronic Warfare Array, Mars Robotics Initiative and Interstellar Launch Program (#1557), and Vertical Farm, Neural Rehabilitation Center, Modular Arcology, Carbon Capture Grid and Immersive Arts Lab (#1558), and Natural History Museum, Surgery Guild, Concert Hall, Star Fort, Military Academy, Grand Cipher Bureau and Colonial Administration (#610, Era 6), then Factory, Steel Mill, Field Hospital, Print Shop, Census Office, National Railway, Grand Arsenal and People's University (#610, Era 7), then Bacteriology Lab, Stock Exchange Tower, Sanatorium, Power Station, Exhibition Hall, World Fair, National Archives Building, Imperial General Staff, Steel Foundry, Telephone Exchange, Labor Hall and Opera House (#610, Era 8), then Oil Refinery, Assembly Line, Radio Station, Airfield, Film Studio, National Insurance, Hydroelectric Dam, Research Institute, Tank Depot, Anti-Air Battery, Mobilization Act, State Broadcasting, National Census and Air Force Command (#615, Era 9), then Automated Port, Biotech Lab, Broadcast Tower, Cyber Defense Center, Data Center, Fintech Hub, Gene Therapy Clinic, Precision Farm, Signals Hub and Smart Grid (#615, Era 10), then Stealth Airbase, Telemedicine Hub, Planetary Data Grid, Global Logistics Network and Orbital Fabrication Program (#615, Era 11–12). Every building now has painted art; the SVG components remain only as the offline and load-failure fallback. The six national projects #615 listed (Era 10: Manhattan Project, Postwar Reconstruction, Space Program Initiative; Era 12: Planetary Data Grid, Global Logistics Network, Orbital Fabrication Program) each have their own SVG drawing, with no aliases left; `warhead` deliberately shares the Manhattan Project drawing, and `sprite-catalog.test.ts` pins all of this. Details and rules: `.claude/rules/sprites.md` "Building Production Art (#620)".

### Terrain Tile
```typescript
// Plain SVG string — no JSX, no palette, no imports
const tile: string = `<svg viewBox="0 0 128 111" xmlns="…">…</svg>`
```
- **ViewBox**: `0 0 128 111` (pointy-top hex bounding box: width=128, height=128×0.866)
- **Hex clipPath** (copy into every tile):
  ```svg
  <defs><clipPath id="hex">
    <polygon points="64,0 128,27.75 128,83.25 64,111 0,83.25 0,27.75"/>
  </clipPath></defs>
  ```
- All visible content in `<g clip-path="url(#hex)">`
- **4 variants per terrain type** — same base color, different scattered element positions
- **Ocean/coast only**: add SVG `<animate>` for wave motion
- **Variation index**: `Math.abs(q * 7 + r * 13) % 4`
- **Loader**: `src/adapters/renderer/terrain/terrain-tile-loader.ts` (mirrors sprite-loader pattern)
- **Fallback**: flat `TERRAIN_COLORS` fill if tile image not yet loaded

### Improvement Marker
```typescript
export const FOO_IMPROVEMENT_SVG: string = `<svg viewBox="0 0 48 48" xmlns="…">…</svg>`
```
- **ViewBox**: `0 0 48 48` — must read clearly at 24–32 px
- **No palette prop, no animation, no JSX**
- Use `stroke-linecap="round"` and `stroke-linejoin="round"` throughout
- Stored in `src/adapters/renderer/improvements/`

---

## Animation System

All animation is CSS-driven via `src/assets/sprite-animations-v2.css`. Sprites set class names only.

### States (set via `data-state` on the wrapper)
| State | Trigger |
|-------|---------|
| `idle` | Unit standing still — breathing, shadow pulse |
| `walk` | Unit moving — leg/arm swing, step dust, squash+stretch |
| `attack` | Unit attacking — weapon swing, body anticipation+hold, hit spark |
| `hurt` | Unit taking damage — flash + recoil (one-shot) |
| `death` | Unit dying — fall + fade (one-shot, forwards-fill) |

### Body-plan kinds (set via `data-kind`)
| Kind | Used by | Notes |
|------|---------|-------|
| `civilian` | settler, worker, caravan, scout | gentle walk bob |
| `melee` | warrior, swordsman, axeman, etc. | weapon slash |
| `ranged` | archer, crossbowman | bow-draw animation |
| `naval` | galley, trireme, catapult, ballista | ship rock + sail billow |
| `hound` | scout_hound, war_hound | quadruped diagonal-pair legs |
| `spy` | spy_* family | cape sway, cloak |
| `beast-serpent` | beast_sea_serpent, beast_wurm, beast_hydra | phase-offset segment undulation (`cq-segment-1..4`) |
| `beast-winged` | beast_roc | wing flap (`cq-wing-l`, `cq-wing-r`) + hover bob (`cq-hover-body`) + detached shadow (`cq-shadow-detached`) |

### Building effect classes
| Class | Effect | Example buildings |
|-------|--------|-------------------|
| `.cq-fire` | Orange flame flicker | Forge, Armory torches |
| `.cq-smoke[--b][--c]` | Grey plumes rising | Iron Foundry chimney |
| `.cq-spark[--b][--c]` | Hammering sparks | Bronze Workshop, Siege Workshop |
| `.cq-glow` | Interior light pulse | Bank vault, War Academy arch |
| `.cq-peek` | Animal head bob | Ranch horse, Stable, Caravanserai |
| `.cq-dust` | Dust puff | Masonry Works |

### Terrain tile animations
Terrain tiles use inline SVG `<animate>` / `<animateTransform>` — **not** CSS classes. Only these terrain types animate:

| Terrain | What animates | Technique |
|---------|---------------|-----------|
| ocean | wave arcs drift vertically | `<animate attributeName="d">` or `<animateTransform type="translate">` ±2px Y, 2.5–4s |
| coast | wave arcs drift | same as ocean |
| volcanic | lava crack glow pulse + bubble pop | `<animate attributeName="opacity">` on glow layer; `<animate r>` + opacity on bubble circles |
| snow | wind-blown snow particles drift right | `<animateTransform type="translate">` on small circles, 30–45px horizontal travel, 3–5s, staggered |
| tundra | sparse slow snowflakes drift | same as snow, half particle count, 1.3× longer duration |
| swamp | marsh gas bubbles rise from water pools | `<animate attributeName="r">` 1→3 + opacity 0→0.8→0 on circles, 2.5s, staggered |
| grassland, plains, desert, forest, hills, mountain, jungle | **none** | static |

### Phase desync
Every sprite instance should set `style="--phase: X"` where X ∈ [0, 1) — a value derived from the unit's ID hash. This prevents all units of the same type from breathing/walking in lockstep. The renderer handles this automatically.

---

## Key File Locations

| What | Where |
|------|-------|
| Unit sprites (JSX) | `src/adapters/renderer/sprites/units.tsx` |
| Building sprites (JSX) | `src/adapters/renderer/sprites/buildings.tsx` |
| Sprite helpers + palette | `src/adapters/renderer/sprites/sprite-system.tsx` |
| Sprite catalog + registration | `src/adapters/renderer/sprites/sprite-catalog.ts` |
| Sprite loader/cache | `src/adapters/renderer/sprites/sprite-loader.ts` |
| Animation CSS | `src/assets/sprite-animations-v2.css` |
| Terrain tiles (planned) | `src/adapters/renderer/terrain/terrain-tiles.ts` |
| Terrain loader (planned) | `src/adapters/renderer/terrain/terrain-tile-loader.ts` |
| Improvement markers (planned) | `src/adapters/renderer/improvements/` |
| Hex renderer (terrain colors) | `src/adapters/renderer/hex-renderer.ts` |
| Terrain type enum | `src/core/types.ts` |
| Unit type enum | `src/core/types.ts` |
| Buildings definition | `src/domain/production/buildings.catalog.ts` |
| Legendary wonder definitions | `src/domain/production/legendary-wonders.catalog.ts` |

---

## GitHub Reference URLs (main branch)
For Claude Design prompts, reference these raw file URLs:

```
https://raw.githubusercontent.com/a1flecke/conquestoria/main/src/adapters/renderer/sprites/sprite-system.tsx
https://raw.githubusercontent.com/a1flecke/conquestoria/main/src/adapters/renderer/sprites/units.tsx
https://raw.githubusercontent.com/a1flecke/conquestoria/main/src/adapters/renderer/sprites/buildings.tsx
https://raw.githubusercontent.com/a1flecke/conquestoria/main/src/assets/sprite-animations-v2.css
https://raw.githubusercontent.com/a1flecke/conquestoria/main/src/adapters/renderer/sprites/sprite-catalog.ts
https://raw.githubusercontent.com/a1flecke/conquestoria/main/src/adapters/renderer/hex-renderer.ts
https://raw.githubusercontent.com/a1flecke/conquestoria/main/src/core/types.ts
```

> The repo is public — Claude Design can fetch these URLs directly.

---

## Claude Design Prompt Template

The complete prompt template lives at `docs/claude-design-sprites-prompt.md`.

To generate a new prompt for additional sprites, use the `.claude/skills/generate-sprite-prompt/SKILL.md` skill.
