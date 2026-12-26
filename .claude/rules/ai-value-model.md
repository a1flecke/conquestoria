---
paths:
  - "src/engine/ai/**"
  - "tests/engine/ai/**"
  - "tests/simulation/arena/**"
---

# AI Value Model And Threat Map (#2307)

- **One currency.** Every tactical score in `ai-tactics.ts` and `ai-tactics-air.ts` is in production-turn equivalents
  (PTE): the turns an ordinary city of the era needs to make the thing gained or lost. A line unit is worth about six.
  The numbers live in `PTE` (`ai-value-model.ts`); never write a bare score in a ranker, and say in the constant's
  comment what it buys. Unit worth comes from its cost and strength, so a new unit needs no entry.
- **Danger is a forecast, not a head count.** `createThreatMap(...).at(state)` answers what the enemy's next turn would
  do to a unit on a tile: expected damage, kill risk, and who is near to help. Use it (`exposureAt`) wherever a ranker
  leaves a unit on a tile. Never count visible enemies.
- **It sees what the civilization sees:** visible, unconcealed units, as `projectUnitForPlayer` shows them, so a
  disguised agent has its cover's strength. A new input goes through the same projection.
- **Worth says what; `actingOrder` says when.** Guns and wings open, then the line closes, then somebody walks into the
  city. Do not raise a score to make a unit act earlier. A capture at good odds is `atOnce`.
- **Difficulty** only weighs a fight and its risk (`VALUE_MODULATION`) and widens the mistake band
  (`seededMistakeScoreBand`, also in PTE). It never changes what is legal, or where a unit can go.
- **A unit no plan owns** still takes a fight in its reach that is worth having (`ai-opportunity-strikes.ts`). It never
  leaves its tile to look for one.
- **After changing a value,** run `yarn test:ai-micro-arena` and the puzzles. Sixty games separate only large
  differences: check a tuned value on seeds it was not tuned on before you claim a gain.
