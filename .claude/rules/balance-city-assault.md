---
paths:
  - "src/systems/city-interaction.ts"
  - "src/domain/combat/city-siege.queries.ts"
  - "src/domain/combat/city-bombardment.commands.ts"
  - "src/systems/city-capture-system.ts"
  - "src/domain/diplomacy/war-history.commands.ts"
  - "src/engine/ai/ai-tactics.ts"
  - "tests/systems/city-interaction*"
  - "tests/systems/city-siege*"
  - "tests/systems/city-bombardment*"
  - "tests/engine/ai/ai-tactics*"
---

# Balance: City Attack and Capture

The three actions against a hostile city, their constants, and the AI's use of them.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

## City Attack & Capture (#974)

Three actions exist against a hostile city, all resolved by `resolveCityInteraction`
(`src/systems/city-interaction.ts`) — the single source of truth consumed by highlights,
the tap preview, the executor and the AI. Anything it offers must be executable; anything
it withholds must come back in `denied` with player-facing copy. Never add a fourth city
action anywhere but here.

| Action | Eligibility | Effect |
|---|---|---|
| Attack the defender | any unit that can attack units at that distance; city garrisoned | ordinary unit combat |
| Bombard | `attackProfile.kind` of `ranged`/`bombard`, `targets ∋ 'city'`, distance `1…profile.range` | −HP, floors at 1, never captures or razes |
| Capture | `domain === 'land'`, `strength > 0`, `targets ∋ 'city'`, distance **1**, city ungarrisoned, major-civ owner | decisive assault |

**A failed assault always costs health (#2341).** Intact walls fire before the attempt and can kill. With no walls
(or walls breached for this civ) only a *failed* assault costs health, from the same roll, and never the last HP.
`getFailedAssaultHpLossRange` feeds the preview and the AI's capture score.

**Capture is adjacent-only for every unit.** `beginMajorCityAssault` rejects distance ≠ 1;
gating a preview on `profile.range` instead produces an offer the executor refuses.

Values: `docs/balance-knobs.md` → "City siege and bombardment", generated from `city-siege-system.ts / city-bombardment-system.ts` (#2005). Never restate a value here; the generator reads it from source.

- The HP defense scale is exactly 1 at full HP, so no pre-#974 tuned number moves; a wrecked city is easier to storm
  but never free.
- The bombardment HP cap is per city, per turn, across **all** attackers and domains: friendly stacking is uncapped,
  so without it a stack of cheap units floors any city in one turn. Air strikes on a city are bombardment too
  (#2336): they never destroy, record against the same cap, and `getAirStrikeDenial` refuses one once it is spent.
- Siege role (#2339): `CITY_SIEGE_ROLE_MULTIPLIER` (`unit-definitions.catalog.ts`) scales city damage from bombardment and air strikes, so siege guns
  out-damage line units against walls. It grants no ability; unit descriptions and both city previews name it.
- A nuclear strike is reduced, not cancelled, by a garrison (#2340): the city loses at most half its current HP and
  half the gold, and the garrison unit is wounded but never killed. Its preview counts only a visible garrison.
- A garrison scales bombardment and air strikes rather than nullifying them. A garrison is a map unit of the owner on the city tile
  (`getCityGarrisonUnit`): aircraft based at its airfield and cargo aboard a ship never count, here, for barbarian and
  pirate sieges, or for capture.
- A bombarded city does not repair for the suppression window.

**Ambient siege vs an aimed shot.** A unit deliberately spending its action bombards
*through* a garrison (`ignoreGarrison: true`). Barbarian and pirate ambient siege ticks keep
the hard block, so stationing a defender remains counterplay against them. Any new caller of
`resolveCitySiegeDamage` must choose deliberately; the default is the hard block.

**Counter-fire is adjacency-only.** A walled city answers a bombardier at distance 1
regardless of garrison; range 2–3 is safe. That asymmetry is what pays for a slower,
longer-ranged siege unit.

**Invariants.** Bombardment awards no experience and no quest/wonder progress (ranged units
must not farm veterancy on a city). It is difficulty-invariant — `preventDestruction` bypasses
`citySiegeDestructionEra`, the only city-siege challenge knob. It never captures, razes, or
destroys. A shot that would deal 0 is denied with its cause, never a burned turn.

**AI.** Bombardment is scored by the assault-odds delta it buys the best capture-capable
friendly unit within `AI_BOMBARDMENT_FOLLOWUP_RADIUS` (3) hexes, plus a damage-proportional
baseline so a fleet with no landing force still wears a coastal city down — matching
`rankCapture`'s convention of never fully excluding an action. There is no domain check and
no AI-only city exception; the AI uses the same `resolveCityInteraction` legality the player
does.

**Rule:** any new city action or bombardment caller must add a row above and be reachable through
`resolveCityInteraction`; a new constant is added to `tests/helpers/balance-knobs-report.ts`.
