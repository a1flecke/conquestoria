---
paths:
  - "src/**/*forecast*"
  - "tests/**/*forecast*"
---

# Battle Forecast (#1135, #1213)

Split out of `ui-panels.md` (#2005).

The unit-vs-unit attack preview (`combat-preview` tap intent) is a *forecast*, not a second resolver.

- **One math.** `src/systems/battle-forecast.ts` calls `resolveCombatStrengths` (the function
  `resolveCombat` uses, incl. crisis command facts) and `computeExchangeDamage` (the one damage
  formula) over a fixed 11×11 grid of the two uniform rolls plus the four corner rolls, so the
  expectation, the range and the kill chances come from the real formula without touching RNG or the
  seed. A seeded real fight always lands inside the forecast range (test-pinned). Bands:
  `classifyBattleOutcome` / `BAND_THRESHOLDS`.
- **Viewer-safe by construction.** UI/controllers must use `src/application/view-models/battle-forecast-projection.ts`
  (source rule `raw-battle-forecast`). It forecasts over `redactCombatContextForViewer`: any
  owner-visibility fact on a side the viewer does not own (enemy tech, supply/readiness/endurance
  state, combined arms, networks, air-defense, city-defense tech, concealed supporters) is
  neutralised *before* the numbers exist, so the numbers cannot encode it. A constant note says
  unseen factors are excluded; whether any exist is never revealed. Held by the differential harness
  (`tests/application/view-models/battle-forecast-projection.test.ts`, incl. hot seat). A new `CombatContext` fact field
  must be classified in `neutraliseSide` or it leaks.
- **Layers.** Headline (icon + words) → two damage lines → one-line why → `More details`
  (working for/against you, not-active, tips, constant caveat). Tips are keyed by canonical fact key
  (`TIP_BY_FACT_KEY`); never a parallel rule evaluator. No hover, 44px targets, no animation.
- **Air strikes (#1213).** A player-initiated strike gets the same card (`Strike` / `Cancel`) before it is
  flown; interception is *explained inside it*, never separately confirmed. `forecastAirStrike`
  (`src/systems/air-strike-forecast.ts`) chains the interceptor exchange into the target leg over the
  same roll grid (the target leg is conditioned on the striker's surviving health; a striker lost in stage
  one deals nothing); the viewer entry is `src/application/view-models/air-strike-forecast-projection.ts` (same `raw-battle-forecast`
  rule). **Not radar:** an enemy's intercept stance, base, readiness, SAM cover and tech are owner-private, so
  the projection reasons only about public capability — a hostile interceptor-capable aircraft the viewer can
  currently see, in range (`canInterceptIncomingStrike`) — and shows a *conditional* "if it intercepts" block;
  a hidden interceptor changes nothing (a surprise interception stays a surprise). City targets use the
  shared city-siege formula (`getAirStrikeCityRawDamage`, `resolveCitySiegeDamage`) with the owner's tech
  neutralised; a strike never destroys and shares the bombardment cap (#2336). The forecast is information, not authorisation: **Confirm
  rebuilds the forecast and re-runs `resolveAirStrike` against the live state**; if the forecast's signature
  changed the new one is shown instead of striking, and a spent/illegal strike gets the typed denial.
- **Not covered (follow-ups, not promised):** city assault/bombardment keep their own truthful
  `resolveCityInteraction` preview.
