---
paths:
  - "src/domain/cities/city.turn.ts"
  - "src/domain/cities/production-*.ts"
  - "src/domain/cities/queue-order.queries.ts"
  - "src/domain/cities/queueable-production.queries.ts"
  - "src/domain/cities/city-production-cost.queries.ts"
  - "src/domain/production/**"
  - "src/domain/research/era-resolution.queries.ts"
  - "src/domain/wonders/wonder-race.turn.ts"
  - "src/domain/diplomacy/diplomacy-actions.rules.ts"
  - "src/engine/ai/ai-treasury.ts"
  - "tests/domain/cities/city-production-cost.queries.test.ts"
  - "tests/domain/cities/city.turn.test.ts"
  - "tests/engine/ai/ai-treasury.test.ts"
  - "tests/systems/diplomacy-era-parity.test.ts"
  - "src/domain/minor-civs/minor-civ-economy.queries.ts"
---

# Balance: Production Overflow and Production Cost

What survives a completion, and the one canonical input to every production cost.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

## Production Overflow: Carry-Forward, One Turn's Worth (#1426)

`resolveCompletionCarry` (`src/domain/cities/production-completion.queries.ts`) is the one statement of what survives a completion, read by
`completeCityProductionItem`/`processCity` and by the player preview (`getProductionDecision().overflow`). For every
civilization, human, AI or city-state, at every difficulty:

| Rule | Value |
|---|---|
| Completions per city per turn | **1** (unchanged; the one-item contract stays) |
| Kept after a completion | `min(progress + yield − cost, yield)`: the leftover, capped at this turn's output |
| Where it goes | The city's stored progress: the next queued item, or whatever is enqueued later (an empty-queue enqueue keeps progress) |
| Forfeited | Leftover above the cap. It is always progress stored *before* this turn (lumps, earlier carry), never this turn's output |
| 3D Printing (`FORFEITED_PRODUCTION_GOLD_TECH`) | Forfeited production becomes gold at `FORFEITED_PRODUCTION_GOLD_RATE` (value: `docs/balance-knobs.md`), `floor`ed (`forfeitGoldBonus`, credited with the turn's income) |

Accounting: this turn's output still satisfies `produced = appliedToBuild + carriedOver + convertedGold +
convertedScience + discarded`; `forfeitedStored` and `forfeitedGold` are reported beside it, never inside it (the gold
must not be added to `convertedGold`). Why one turn: an uncapped carry plus one item per turn banks production without
limit (the pre-#1426 3d-printing rule held 1136 after 8 turns of re-queued cheap units and could pour it into a wonder);
the cap bounds every lump and every carry to a one-turn head start. The rate stays below idle conversion's 1:1, and a
round trip through rush-buy (2.5 gold per production) returns 10%, so it is never a production engine.

**Exceptions, deliberately:** a legendary wonder completes in `wonder-race.turn.ts` and keeps nothing (the
preview says its surplus is lost); a rush-buy completion pays exactly what remains and carries nothing. Changing the
active item still erases stored progress (`production-queue.commands.ts`), with the existing warning.

**Rule:** a new completion path asks `resolveCompletionCarry` rather than resetting or keeping progress itself, and a
new overflow consequence is a row here.

For production choices and ETAs, use `estimateCityBuildOutput` for the output a build could receive. The current
yield projection reports where output goes now, including idle conversion. Starting a build makes that conversion
dormant. An item entering an empty queue inherits the city's stored progress. A forecast through several queue
entries must allow at least one turn per completion and pass the remaining progress through
`resolveCompletionCarry` at each ordinary completion. Cover a converting city and a queue with enough stored
progress to finish its head immediately when changing these forecasts.

## Production Cost Context (#984)

Every production cost in the game is one function of one input:

```ts
getProductionCostForItem(itemId, buildProductionCostContext(state, civId, cityId))
```

`buildProductionCostContext` (`src/domain/cities/city-production-cost.queries.ts`) is the
only place a production cost's inputs are derived from state. Callers name the
state, the owning civilization and the host city; they never decide which era,
tech list, national projects, resources, material substitution or reward charges
belong in a cost.

**`era` is always `resolveCivilizationEra(civ.techState.completed)` — the owning
civilization's own technology-derived era, typed `CivilizationEra`.** `state.era` is *World Age*: the era
a **majority** of living civilizations has reached (`resolveWorldAge`). For a
civ behind the curve the two differ by more than 2x, and `SETTLER_COST_BY_ERA`
turns that straight into a wrong price. `resolveCombatEra` and
`resolveNeutralPressureEra` (`src/domain/research/era-resolution.queries.ts`) deliberately blend
or fall back to World Age; they are unrelated to production cost, leave them
alone.

**Every field of `ProductionCostContext` is required.** Absence must be written
explicitly (`city: null`, `bonusEffect: undefined`). This is deliberate: MR12's
national-project discount and #984's era both escaped through an *optional* key
that a caller simply never wrote, and neither the compiler nor a test could see
it. Adding a new cost input means adding a required key, which makes every
construction site a compile error until it is considered.

Enforced by `tests/domain/cities/city-production-cost.queries.test.ts`:

| Rule | Why |
|---|---|
| Only `production-cost.queries.ts` (owner), `city.turn.ts` (completion threshold) and `city-production-cost.queries.ts` may reference `getProductionCostForItem` | the raw formula is not a gameplay entry point |
| Only `minor-civ-economy-system.ts` may call `createProductionCostContext` | a minor civ has no `Civilization` record to derive one from — it supplies a synthetic tech band and local pressure era. This is the single documented exception |
| No file that touches a production cost may write `era: <something>.era` | the acceptance criterion from #984 |

`processCity` takes the context and reads `era`, `completedTechs` and
`availableResources` back out of it for queue eligibility as well, so the
threshold a city completes at and the cost every panel, quote, projection and AI
candidate displays cannot diverge.

**Difficulty-invariant.** Explorer / Standard / Veteran change neither a
production cost nor its legality. Challenge profiles may change *what the AI
chooses*; they never change what an item costs.
