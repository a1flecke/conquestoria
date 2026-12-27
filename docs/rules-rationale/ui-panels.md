# UI panels: the long forms

Moved out of `.claude/rules/ui-panels.md` (#2005). A snapshot: code and tests are authoritative.

## The state-derived markup bullet, in full

- Any state-derived color or attribute interpolated into HTML or SVG markup (`civ.color`, `row.color`, `city.id`, `civId`, `crisis.id`, etc.) MUST pass through `sanitizeHexColor()` / `isSafeHexColor()` / `escapeHtmlAttr()` from `src/kernel/html-safety.ts` (#1830). Never interpolate raw `.color` into inline `style=`/`fill=` attributes, and never construct `querySelector('[data-...="..."]')` from unsanitized state IDs. Enforced by `scripts/check-src-rule-violations.sh` + `.claude/hooks/check-src-edit.sh` and tested in `tests/kernel/html-safety.test.ts`, `tests/adapters/renderer/sprite-overlay.test.ts`, `tests/adapters/ui/diplomacy-panel.test.ts`, and `tests/adapters/storage/save-file-transfer.test.ts`.

## Viewer Safety Contract (#1002), in full

Three layers: omniscient authoritative state → a viewer-scoped projection (`*ForViewer` helpers,
`deriveStrategicWarningTransitions(…, viewerId)`, `getMovementBlockerReason`) → UI that renders
only the projection. The invariant is proved at the projection, and the bypass is blocked in UI:

- **Differential harness — required for every new viewer-sensitive surface** (#989 rival, #991
  named wars, #992 world races, #993 big moments, any new notification/panel/badge naming a
  foreign actor): `tests/helpers/viewer-safety.ts`. Define a `ViewerSurface` that returns what
  the player is actually shown (rendered text + tooltip/ARIA via `domProjection`, copy, map-focus
  target, audio flag — counts and ordering are information too), then:
  - `expectViewerSafety` — every `hidden` mutation (a fact the viewer has not earned) leaves the
    projection deep-equal; at least one `earned` control must change it (a surface that shows
    nothing cannot pass); a mutation that changes nothing fails as vacuous.
  - `expectHotSeatDifferential` — ONE shared world, two humans: a change only one has earned
    reaches that one and never the other.
  - Build worlds with `tests/helpers/viewer-knowledge-fixtures.ts`; never compute visibility or
    contact in a test helper — entitlement is always the production predicate's answer.
- **Remembered knowledge is not a leak.** Stored intel, explored terrain, discovered structures
  and prior contact stay visible; a "hidden" mutation must not target them (the legendary-wonder
  intel case asserts stored intel survives live changes).
- **Anonymised is not entitled.** "Unknown empire …" copy, a rival count, or a reordered list
  still reveals an unmet civ exists — the differential harness catches all of these.
- **Structural rule** (`tests/helpers/viewer-safety-boundaries.ts`, enforced by
  `tests/application/architecture-boundaries.test.ts`): player-facing modules (`src/adapters/ui`,
  `src/application/presentation`, `src/adapters/renderer`, `src/adapters/input`, `src/application`) may not read `opponentAI` (AI
  strategic internals), may not import `src/engine/ai/**` (UI/renderer/input), and may not import the
  raw movement resolver. Each allowlist entry carries its reason and fails when no longer needed.
- Presentation projections are never AI perception: AI reasons over its own perception layer,
  not a human viewer's.

