---
paths:
  - "src/engine/ai/**"
  - "tests/engine/ai/**"
  - "tests/simulation/arena/**"
---

# AI Value Model, Threat Map And Joint Tactics (#2307, #2308)

## Worth and danger

- **One currency.** Every tactical score is in production-turn equivalents (PTE): the turns an ordinary city of the era
  needs to make the thing gained or lost. A line unit is worth about six. The numbers live in `PTE`
  (`ai-value-model.ts`); never write a bare score in a ranker, and say in the constant's comment what it buys. Unit worth
  comes from its cost and strength, so a new unit needs no entry.
- **Danger is a forecast, not a head count.** `createThreatMap(...).at(state)` answers what the enemy's next turn would
  do to a unit on a tile: expected damage, kill risk, and who is near to help. Use it (`exposureAt`) wherever a ranker
  leaves a unit on a tile. Never count visible enemies.
- **It sees what the civilization sees:** visible, unconcealed units, as `projectUnitForPlayer` shows them, so a
  disguised agent has its cover's strength. A new input goes through the same projection.
- **Worth says what; `actingOrder` says when.** Guns and wings open, then the line closes, then somebody walks into the
  city. Do not raise a score to make a unit act earlier. A capture at good odds is `atOnce`.
- **Difficulty** only weighs a fight and its risk (`VALUE_MODULATION`) and widens the mistake band
  (`seededMistakeScoreBand`, also in PTE). It never changes what is legal, or where a unit can go.
- **After changing a value,** run `yarn test:ai-micro-arena` and the puzzles. Sixty games separate only large
  differences: check a tuned value on seeds it was not tuned on before you claim a gain.

- **A guard costs nothing, so an idle guard is a mistake.** A rested fighter at war with a major stands on intercept when
  it has nothing better to do, without a hostile in view (`PTE.warGuard`): bombers come from airfields nobody sees. Rank
  on the war, never on the bomber: the answer is the same whether or not one hides in the fog (#2310).

## The army acts as one

`coordinateTactics` (`ai-tactical-coordinator.ts`) runs before any plan gives its orders, for all of a civilization's
units but those the caller holds back. No plan orders a unit again that it has ordered, and a plan counts its own units'
part as its work. In turn: scouts fly, the best attack on the board is made and looked for again, a city that needs a
guard gets one, a convoy loads or lands, the army marches, and aircraft move to a base from where they reach the front.

- **Judge a fight as a whole.** Never add a rule that lets one unit attack by itself: it is a chain of one blow.
  `bestChain` (`ai-kill-chain.ts`) weighs up to eight blows on one tile by what they bring together: kills, the city or
  camp, the way they open, and what each unit risks afterwards, less what it would risk by staying out (`quiet`). A new
  way to hurt an enemy is a new blow beside `strike`, `bombard` and `walkIn`.
- **The search is bounded per target,** whatever the size of the war: `BEAM_WIDTH` chains (one on Explorer), eight
  units, two tiles each. After an order only the targets within `BEARING_RADIUS` of it are searched again. Pinned by
  `ai-kill-chain.test.ts`, `ai-tactical-coordinator.test.ts` and GUARD 13 in `algorithmic-budgets.test.ts`.
- **An army closes on a city when it would outlast the defence it knows of** (`planAssault`, `battleOdds`), and gathers
  a turn away until then. Force, city and pace are read off the board each round: nothing is stored, so a loaded game
  plays on the same way.
- **In a war with another civilization every city keeps one soldier** (`chooseGuards`, `ai-city-watch.ts`): its cheapest,
  or the soonest one within two turns' walk. The army marches with the rest, and takes a guard along only when it would
  not outlast the defence without it, and only one within `GUARD_REACH_TURNS` of the enemy's city. That guard stays at
  home until it has to leave to arrive with the others (#2570). Never ban taking guards along: that cost 12 of every 100
  arena games (#2310). A city an enemy could walk into next turn comes first, and gets as many as it takes to hold
  (`cityPosts`). A guard may still fight, from the city if it lives on to hold it, or where that
  ends the threat (`postOf`). An army with no way to a city it knows keeps its guards; with ships to cross in, the
  convoy chooses who stays. With no enemy city known the home guard's rules apply, and `stationHomeGuards` never calls
  home a soldier the army has ordered.
- **At war a scout holds the city no soldier stands in** (`postScouts`, #2570), the nearest one with a way there, and
  explores again once a soldier has come. It takes nobody from the army. Until an enemy city is found it looks for one
  instead: that is worth about one arena game in 100.
- **Orders go through `TurnUnderway.order`** (`ai-coordinated-turn.ts`), and so through the same executor as a plan's.
  These modules never write the game state themselves. A refused order changes nothing, but a tile that refuses a move is
  shut for the turn (`AIOperationalRouting.shut`): somebody out of sight stands there, and whoever was refused chooses
  again. Without that, one submarine that stays put holds a convoy for good.
- **Attack what is in view; fear what is remembered.** Targets come from `seenFoes`. Danger and the odds of an assault
  also count the land units it has lost sight of (`rememberedFoes`), where it last saw them.
- **Soldiers at sea are guarded first** (`ai-landing.ts`). While any are aboard, warships wait for the convoy's orders,
  and a convoy lands only where the force would outlast what stands there.
- Breaching walls stays with `ai-general-command.ts`, which acts before the guns fire.
