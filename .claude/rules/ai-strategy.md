---
paths:
  - "src/engine/ai/ai-victory-director.ts"
  - "src/engine/ai/ai-force-lifecycle.ts"
  - "src/engine/ai/ai-settler-escort.ts"
  - "src/engine/ai/ai-founding-safety.ts"
  - "src/engine/ai/ai-diplomacy.ts"
  - "src/engine/ai/ai-production*.ts"
  - "src/engine/ai/ai-treasury.ts"
  - "src/engine/ai/ai-research.ts"
  - "src/engine/ai/ai-tribute.ts"
  - "tests/engine/ai/puzzles/major-strategy.puzzles.test.ts"
---

# AI Strategy: Where To Steer, How Many Soldiers, Which Wars (#2309)

- **One director.** `directTowardVictory` (`ai-victory-director.ts`) puts a turn count on every path to victory from what
  the civilization's own Goals Hub and intel show, divides it by how readily its people take that path, and names the
  shortest. Research, production and the treasury read it; none keeps a second opinion. A new path is one more estimate
  there. It holds no memory: the answer is worked out from the state, so a loaded game steers the same way.
- **Growth first.** A building is worth what it adds to a civilization behind its era (`victoryGrowthScore`), then what it
  adds to the path. Neither outranks a city in danger.
- **The force envelope** (`forceEnvelope`) is the most units a civilization keeps, in peace and in war: a garrison,
  its civilians, and a field army that is larger while it fights and its treasury holds. A full civilization trains no soldier but for
  a city in danger with nobody in it, upgrades what it has before it buys more, and lets go whoever did nothing.
  Great Generals are not counted: nobody trains or retires one, so they must not take a soldier's place (#2310).
  Do not add a second cap elsewhere.
- **A city in danger with nobody in it** puts a defender at the head of its queue (`promoteUrgentDefenders`), unless its
  present work ends this turn or the defender would take too long.
- **Look before a war.** A scout goes to every met rival whose army nobody has seen (`chooseWarScoutTarget`), whether or
  not it is a war target, and stays there to watch.
- **A war must be reachable.** With a rival only across the water and no ship owned or trainable
  (`DiplomaticContext.outOfReach`), none is declared, and one under way is ended by an offer of peace unless the rival is pressing its borders.
- **An enemy fleet is answered** by the `observed-fleet` demand, and sooner when it lies off a city. Only a city that can
  build a warship and lies on that sea is asked.
- **Enemy bombers are answered** by the `air-cover` demand: one interceptor for each strike aircraft seen or remembered, up
  to a third of the primary force, and only while a city can train and base one (#2596).
- **Settlers in a war.** A site within reach of a known enemy, seen or remembered, is not settled
  (`knownWarStrikers`). `escortSettlers` sends the nearest free soldier ahead to the site; the settler goes on to it,
  and the soldier stays until the city has grown.
- **Difficulty** changes none of this. It tunes the size of the primary force and how long a civilization mobilizes.
- Every action the AI can take is used in some matrix: `AI_DOES_NOT_USE` (`tests/simulation/ai-usage-policy.ts`) is
  empty. A new family comes with a board in `tests/engine/ai/puzzles/strategy-boards.ts` or a use in the campaigns.
