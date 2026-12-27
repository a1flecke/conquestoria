---
paths:
  - "src/application/**"
  - "src/main.ts"
  - "src/application/presentation/**"
---

# Session Publication (#1015)

`GameSession` (`src/application/ports.ts`) owns the one game state. **Publishing** — telling the
renderer, HUD and any open panel that the state changed — is the session's job, not the
caller's. Before #1015 a handler had to remember to write the state silently *and then*
push it to the renderer and HUD by hand; 68 call sites did, inconsistently (even inside one
controller some used `commit()` and some used the silent write), and the ones that forgot
left the player looking at stale data.

## The API

| Member | Meaning |
|---|---|
| `getState()` / `getStateIfPresent()` | Read the current campaign. Use `getStateIfPresent()` when the caller can run before campaign entry. |
| `commit(next)` / `update(fn)` | Replace the state and publish, synchronously, to every subscriber. The default for every write. |
| `batch(fn)` | Several writes, **one** publication of the final state when the outermost batch returns (or throws). State is visible to `getState()` immediately. Wrap the whole synchronous body and `return` through it; do not `await` inside. |
| `subscribe(listener)` | Registered once in `bootstrap.ts`: the renderer, then the HUD. A controller never re-implements this. |
| `unpublished.adopt(next, reason)` | The only silent write. **Not on `GameSession`** — it lives on the wider `GameSessionHandle` that only `main.ts`/`bootstrap.ts` hold and hand to named owners. |

`setStateWithoutRefresh` no longer exists.

## The legitimate silent reasons (`UnpublishedReason`)

| Reason | Owner | Why publishing would be wrong |
|---|---|---|
| `pre-world-entry` | `campaign-entry-controller.ts` | State is installed before the renderer/HUD/panels exist for it; `startGame()` publishes. |
| `viewer-not-yet-revealed` | `campaign-entry-controller.ts`, `turn-flow-controller.ts` | Hot-seat handoff. The next player's fog, yields and units must not flash through the renderer/HUD while the previous viewer still sees the screen. `enterViewerTurn` publishes on reveal. |
| `presentation-deferred` | `turn-flow-controller.ts` | The solo end-turn round is adopted before the AI moves are captured for replay; the caller publishes afterwards (renderer before replay, HUD after). A finished game replays nothing but must still publish. |
| `derived-bookkeeping` | `cross-cutting-helpers.ts` (`scanBeastSightings`) | Runs inside every visibility refresh (which can itself execute during a publication) and writes only sighting bookkeeping no renderer/HUD/panel projects. |
| `presentation-bookkeeping` | `bootstrap.ts` (the notifier's and `AdvisorSystem`'s `recordBookkeeping`) | The notification log, hot-seat handoff queue and Council callback ledger record what was already shown; either writer can run during a publication, a hot-seat handoff or a deferred end-turn round. The toast or advisor message is the presentation (#1996). |

The set of reasons and the exact `(file, reason)` inventory are pinned in
`tests/application/architecture-boundaries.test.ts` ("#1015"). Adding a reason or an owner is a
design decision made *there*, with the PR saying why publishing is wrong — not a call-site
convenience. The `conquestoria/source-transitions` lint rule blocks `setStateWithoutRefresh` and calls to
`unpublished.adopt` outside the owners in production source.

## Rules

- **Default to `commit`.** "It probably has no visible effect" is not a reason: that
  reasoning (an audit of one renderer glyph) is what the old beast-hoard silent write
  rested on, and it rots the moment the renderer changes. The pause-menu Superweapons
  toggle was a real instance — the HUD's strategic-arsenal button is gated on that flag and
  stayed stale (regression: `game-session-controller.test.ts`).
- **A multi-step handler wraps in `batch`**, it does not write silently and refresh at the
  end. The refresh at the end is the thing that gets forgotten on an early `return`.
- **Never pair a write with `renderLoop.setGameState(...); hud.update()` in a controller.**
  Pinned by `conquestoria/source-transitions` and its lint fixtures. The sole
  exception is `turn-flow-controller.ts`'s `presentation-deferred` solo end-turn pair
  (renderer before `await replayAIMoves`, HUD after), pinned by content. The
  `updateHUD: () => deps.hud.update(),` dep wiring is not a push. In a controller test,
  subscribe the mock renderer/HUD to the session exactly as `bootstrap.ts` does, so a
  handler that forgets to publish fails.
- **Publication stays synchronous.** Do not add microtask coalescing: it would change
  observable ordering in `endTurn` and in the hot-seat handoff.
- **Mutating a `GameState` object in place is not a write.** Subscribers are never told.
  The transaction boundary is pure (#1199): movement
  (`executeUnitMove`/`executeValidatedUnitMove`) and visibility
  (`updateVisibility`/`updateAndRefreshVisibility`/`applyReconReveals`) return a new
  `GameState` that the caller must `commit`/thread.
- **The published state is deep-frozen in development, tests and e2e (#1996).** Every state
  `commit`/`update`/`adopt` installs, and `runCompletedRound`'s input, goes through
  `freezePublishedState` (`src/systems/published-state-freeze.ts`; off when `import.meta.env.DEV` is false, so
  production pays nothing). An in-place write throws `TypeError: Cannot assign to read only property` at the
  line that makes it. Never pass `session.getState()` to a helper that writes its argument: use the pure form
  (`withNotification`, `withCollectedEvent`, `withCivilizationContactsFromVisibility`) and commit the result.
  A test that changes state after creating its session uses `editSessionState` (`tests/helpers/`).
