---
paths:
  - "src/systems/npc-tactics-shared.ts"
  - "src/systems/npc-world-senses.ts"
  - "src/systems/beast-system.ts"
  - "src/systems/pirate-behavior.ts"
  - "src/systems/pirate-system.ts"
  - "tests/engine/ai/puzzles/npc-actors.puzzles.test.ts"
  - "tests/simulation/arena/micro/npc-health.test.ts"
---

# Beasts And Pirates (#2311)

## Shared mechanics
- **One router.** `routeNpcUnitFullTurn` (`npc-tactics-shared.ts`) walks a non-major unit as far as its movement allows:
  canonical step costs, the forced first step, zones of control, and a way round obstacles. It only moves to a tile
  strictly nearer the goal, so nothing paces back and forth. Do not write another one-step breadth-first router.
- **One focus.** `chooseFocusTarget`: finish what can be killed, else hit what loses the largest share.
- **Senses are handed in.** `npc-tactics-shared.ts` is a leaf: concealment and combat sit above the beast code, so the
  round phase builds `createNpcWorldSenses(state, owner)` and passes it down. Tests use `openNpcSenses`.

## Beasts
- A pack is `patrol-lair`, `stalk`, `pack-engage` or `retreat-regen` (`classifyBeastState`), read from health and what
  it senses each turn; nothing is stored. Under 40 health it goes home; under 60 it hunts only what is already in reach.
- It senses the foreign units within its leash that are not concealed from beasts.

## Pirates
- A fleet senses with its ships' vision and its haven's watch; it knows trade hulls within twelve tiles of a ship, and
  whoever defends them. A concealed unit is not there. Never scan `state.units` to choose for a fleet.
- A target is scored value over escort, coastal battery and voyage. A warship or shore gun within two tiles defends a
  prize; only a blockading or besieging fleet goes after a defended one.
- Relocation seeks ports and shipping and avoids warships. The flagship makes the whole voyage; another ship that cannot
  follow stays.

## Checks
- `npc-actors.puzzles.test.ts` asks one question a board. `yarn test:ai-micro-arena` scores wounded beasts and fleet
  activity on `micro/npc-health.test.ts`; both rates stay at 90 or better.
