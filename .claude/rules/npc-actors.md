---
paths:
  - "src/domain/combat/npc-tactics-shared.queries.ts"
  - "src/domain/combat/npc-world-senses.queries.ts"
  - "src/systems/beast-system.ts"
  - "src/systems/pirate-behavior.ts"
  - "src/systems/pirate-system.ts"
  - "src/systems/barbarian-system.ts"
  - "src/systems/barbarian-tactics.ts"
  - "src/domain/combat/npc-world-actions.commands.ts"
  - "src/domain/minor-civs/minor-civ-tactics.commands.ts"
  - "src/domain/governance/rebel-behavior.commands.ts"
  - "src/systems/stampede-route-system.ts"
  - "tests/engine/ai/puzzles/npc-actors.puzzles.test.ts"
  - "tests/simulation/arena/micro/npc-health.test.ts"
---

# The World's Own Actors (#2311, #2312)

## Shared mechanics
- **One router.** `routeNpcUnitFullTurn` (`npc-tactics-shared.ts`) walks a non-major unit as far as its movement allows:
  canonical step costs, the forced first step, zones of control, and a way round obstacles. It only moves to a tile
  strictly nearer the goal, so nothing paces back and forth. Do not write another one-step breadth-first router.
- **One focus.** `chooseFocusTarget`: finish what can be killed, else hit what loses the largest share.
- **One strike bar.** `isWorthStriking` / `planFocusStrikes`: a blow is struck when it kills or trades at the actor's
  minimum, and a second attacker joins the same target.
- **World actors move tile by tile.** A barbarian or city-state order carries its route; `walkNpcRoute` and
  `resolveWorldActorAttack` (`npc-world-actions.ts`) execute it. Never write a multi-hex destination straight to a unit.
- **Senses are handed in.** `npc-tactics-shared.ts` is a leaf: concealment and combat sit above the beast code, so the
  round phase builds `createNpcWorldSenses(state, owner)` and passes it down. Tests use `openNpcSenses`.

## Beasts
- A pack is `patrol-lair`, `stalk`, `pack-engage` or `retreat-regen` (`classifyBeastState`), read from health and what
  it senses each turn; nothing is stored. Under 40 health it goes home; under 60 it hunts only what is already in reach.
- It senses the foreign units within its effective leash (`getEffectiveBeastLeashRadius`, which widens with `lair.strength`
  up to `+2` on Standard+ and `+1` on Explorer) that are not concealed from beasts.
- **Scaling & presence (#2333):** Tier 2–4 beasts scale by local era (`computeBeastCombatStrength`) and every lair growth step
  (1..5) adds +5% strength; Tier 1 beasts (`giant_boar`, `dire_wolf`) do not rubber-band. Grown awake beasts (`strength >= 2`,
  or `>= 4` on Explorer; never in `calm`/`off`) prowl toward and can rampage unguarded civ improvements/roads with fog-safe
  warnings. Slain natural lairs can respawn in unowned wilderness after cooldown within the active cap; from Era 8+, Tier 1
  species stop respawning and active wild lairs tighten to `min(mapCap, 3)`.

## Pirates
- A fleet senses with its ships' vision and its haven's watch; it knows trade hulls within twelve tiles of a ship, and
  whoever defends them. A concealed unit is not there. Never scan `state.units` to choose for a fleet.
- A target is scored value over escort, coastal battery and voyage. A warship or shore gun within two tiles defends a
  prize; only a blockading or besieging fleet goes after a defended one.
- Relocation seeks ports and shipping and avoids warships. The flagship makes the whole voyage; another ship that cannot
  follow stays.
- **Scaling & ecology (#2333):** Pirate maritime stages span stages 1–9 across eras 1–13 (`PIRATE_STAGE_DEFINITIONS`), anchored
  to threatened civ eras rather than the world leader. Fleets rebuild toward their behavior target cap (`rebuildPirateFleets`)
  from time, raids, and tribute, while ship losses and enclave assaults pause/set back rebuilds. Tribute, bounty, and plunder
  caps scale within bounded multiples of the affected civ's gross gold.

## Barbarians
- A raider pillages on the way (never ahead of a worthwhile strike), then withdraws with the plunder. A camp with a raid
  out keeps a guard at home. A stray with no camp in reach roams and raids instead of standing still.

## City-states
- `planPurposefulMinorCivTurn`: the soldier nearest the city is the home guard and does not leave when an enemy could
  take the city next turn. It attacks only when its own strength covers the target and the other threats near the city.
- A second defender is built before a shooter.

## Rebels
- `processRebelTurn` (the `rebels` round phase): strike, fall back and rest when worn, burn what the city works, hunt
  whoever is alone, else press the city. Never onto a city tile, never past `REVOLT_REBEL_RADIUS` (the ground the revolt
  is judged on). Explorer spares civilians and burns one improvement per city a round.
- A band ends when it is crushed (health 15 or less beside a soldier) or its city has seceded.
- Only the owner of the land or the city is told; a new rebel notice goes in `empire-routes.ts`.

## Stampedes
- A herd steps down the walking distance to open country, so a pocket is walked out of rather than paced in.

## Checks
- `npc-actors.puzzles.test.ts` asks one question a board. `yarn test:ai-micro-arena` scores wounded beasts and fleet
  activity, barbarian strays, city-state garrisons and rebel engagement on `micro/npc-health.test.ts`; every rate stays
  at 90 or better. A rebel band that burns something or holds the ground beside its city counts as engaged.
