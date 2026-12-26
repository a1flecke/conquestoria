---
paths:
  - "src/ui/**"
  - "src/renderer/**"
  - "src/main.ts"
---

# UI Panel Rules

## Hot Seat Multiplayer

`CLAUDE.md`'s Hot Seat and Game System rules apply in full (`state.currentPlayer`, never `'player'`; cycle all
cities; per-turn yields). For the city panel and HUD, also:
- The city panel tracks `currentCityIndex`, shows building yields (+food/+production/+gold/+science) in the build
  queue, and filters trainable units by `techRequired` against `civ.techState.completed`.
- The HUD shows gold as `currentGold (+perTurn)` and the current research name.

## Unit Info Panels
- ALL game entities (units, cities, buildings) must be identifiable on tap — show name, owner, description
- Enemy units must show: owner civ name, civ color (as border/accent), unit description, diplomatic relationship (At War / Neutral / Allied)
- Friendly units must show: description, HP, moves remaining, and available actions
- Use `textContent` / `createTextNode()` for dynamic text — never `innerHTML` with game-generated strings (XSS risk)
- State-derived colors and ids interpolated into HTML/SVG (`civ.color`, `city.id`, …) go through `sanitizeHexColor()` /
  `isSafeHexColor()` / `escapeHtmlAttr()` (`src/kernel/html-safety.ts`, #1830); never raw `.color` in `style=`/`fill=`, never a
  `querySelector('[data-…]')` built from an unsanitized id. Source rule; tests in `tests/kernel/html-safety.test.ts`.
- Keep an explicit Content Security Policy in `src-tauri/tauri.conf.json` (`app.security.csp`, never `null`), pinned by `tests/adapters/platform/tauri-config.test.ts`.
- If a selected unit can load, carry, or unload cargo, the panel must show cargo state and expose tested load/unload callbacks wired to shared gameplay helpers.
- Loaded cargo selected directly must render as aboard a transport and must not expose normal land-unit actions until unloaded.

## Notifications
- Notifications must queue — never overwrite one notification with another
- Maintain a persistent notification log (last 50 entries) accessible via a log button
- Log entries must include the turn number for context
- Game-consequence notifications MUST go through `notification-delivery`'s
  `deliver(civId, …)` with an explicit recipient — never `showNotification`,
  which is reserved for immediate feedback to the acting player's own input.
  Emit-time `currentPlayer` attribution is the #551 leak bug class.
- Which router owns an event family, and the module layering: `.claude/rules/notification-routes.md`.


## Panels, catalogs and derived labels
- The tech panel lists **every** `TechTrack` (derived from the type or `TECH_TREE`), never a hardcoded subset.
- A panel action that mutates state the same panel renders refreshes that panel immediately (or renders from a shared
  reactive helper); a stale open panel is a bug.
- Derived labels (`next layer`, `reachable`, `recommended`, `available soon`) come from one shared helper with positive
  and negative coverage; a conjunctive label is tested to stay hidden when prerequisites are only partly met.
- A panel that is the only way to browse or start a catalog of actions keeps the **whole** catalog reachable: a
  truncated list needs a tested `Show all`/`More` or a complete section, and a regression proves every entry is reachable.

## Extracted UI Flows
- `end-to-end-wiring.md`'s extraction rules apply: the live caller delegates to the new helper in the same PR, and an
  inherited bug is fixed or deferred to an issue with the user's say-so, never frozen as "parity".
- A player-visible input that gates progression gets click-through coverage of both the invalid and the valid path.

## Recommendation Surfaces
- Recommend only what the player can pursue now (tech, resources, cities, visibility), through one shared
  "reachable opportunities" helper; never a seeded placeholder. Ranking may bound a recommendation section, never the
  browse/action section.
- Persistent intel UI renders from viewer-safe snapshots, never from the richer source object.

## No Bare Buttons
- Build buttons with `createGameButton(label, variant)` (`src/ui/ui-kit.ts`; invoke the `button-styling` skill first),
  or give a `createElement('button')` in `src/ui/` both `background` and `color` in its style. Exceptions: `ui-kit.ts`,
  `primary-action-bar.ts`. The `check-src-edit` hook flags a bare one; fix it before continuing. `min-height: 44px`.

## Cities[0] Is Never The Answer (Extended)
Every surface that gives city-scoped advice (advisor triggers, council agenda cards, tutorial hints, turn summaries,
HUD chips) picks the relevant city from `Object.values(state.cities).filter(c => c.owner === civId)`, never
`civ.cities[0]`. Only AI or system code that genuinely means "capital" may use `cities[0]`, with a
`// capital = cities[0] by convention` comment so the hook can tell intent from accident.

## Privacy And Discovery
- `getMinorCivPresentationForPlayer`, `getQuest*ForPlayer`, `getLegendaryWonderIntel*`, and any other `*ForPlayer` helper must mask EVERY player-visible field — name, color, icon, flavor text — behind the `known` / `discovered` check. Returning the real color while masking the name is a leak.
- UI code must prefer `*ForPlayer` helpers; never read `state.minorCivs[id].color` etc. directly from a viewer-side render path.

## Viewer Safety Contract (#1002)

Omniscient state → a viewer-scoped projection (`*ForViewer` helpers, `getMovementBlockerReason`, …) → UI that renders
only the projection. The full contract and its history: `docs/rules-rationale/ui-panels.md`.

- **Every new viewer-sensitive surface** (anything naming or implying a foreign actor) gets a differential test with
  `tests/helpers/viewer-safety.ts`: a `ViewerSurface` returns everything the player perceives (text, tooltip/ARIA,
  map-focus target, audio; counts and order count too). `expectViewerSafety`: every `hidden` mutation leaves it
  deep-equal and at least one `earned` control changes it; a vacuous mutation fails. `expectHotSeatDifferential`: one
  world, two humans, a change reaches only the seat that earned it. Build worlds with
  `tests/helpers/viewer-knowledge-fixtures.ts`; entitlement is always the production predicate's answer.
- Remembered knowledge (stored intel, explored terrain, prior contact) is not a leak. Anonymised is not entitled: an
  "Unknown empire" line, a rival count or a reordering still reveals an unmet civ.
- **Structural rule** (`tests/helpers/viewer-safety-boundaries.ts`, run by `architecture-boundaries.test.ts`):
  `src/ui`, `src/presentation`, `src/renderer`, `src/adapters/input` and `src/app` may not read `opponentAI`, may not import
  `src/engine/ai/**` (UI/renderer/input) or the raw movement resolver. Each allowlist entry has a reason and fails when unused.
- Presentation projections are never AI perception.

## No Silent Destructive UI
- Never silently replace a player-visible list (production or research queue, unit stack, trade routes). Starting a new
  activity preserves scheduled work (prepend/append, keep the tail) or asks for explicit confirmation; tests assert the
  existing entries survive.
- Queue UIs show the active item, the follow-ups and ETA/order feedback; reorder/remove is tested by clicking the
  control and checking the rendered queue, not just the array.

## Battle and air-strike forecasts
- The attack and air-strike previews are forecasts over the real formula, rendered only through the viewer-safe
  projections (source rule `raw-battle-forecast`): `.claude/rules/battle-forecast.md`.

## Panel Teardown, Era-Scoped Copy, and Wizard Navigation (#1830)
- A panel with a timer or document listener funnels **every** removal path (close, city switch, tab change, rerender)
  through one `teardownPanel()` that cancels them before `panel.remove()`; never a bare `panel.remove()`.
- `getCrisisDisplayName(flavor, era)` on a city or civ panel takes the owning civ's era (`resolveCivilizationEra`),
  never the world age `state.era`.
- Inserting a stage into a setup wizard (`hotseat-setup.ts`, solo setup) updates the next stage's Back handler to
  return to it with selections kept, covered by a forward-and-back click-through test.
