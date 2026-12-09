---
paths:
  - "src/systems/territorial-access.ts"
  - "src/systems/supply-*.ts"
  - "src/systems/naval-*.ts"
  - "src/systems/air-*.ts"
  - "src/systems/combat-context.ts"
  - "src/systems/unit-lifecycle.ts"
  - "src/ai/ai-diplomacy.ts"
  - "src/ai/ai-known-borders.ts"
  - "src/ai/ai-major-turn.ts"
  - "src/ai/ai-tactics.ts"
  - "src/ui/selected-unit-info*.ts"
  - "tests/systems/territorial-access*"
  - "tests/systems/supply-*"
  - "tests/systems/naval-*"
  - "tests/systems/air-*"
---

# Balance: Passage, Supply, Naval Endurance and Air Readiness

Who may be where, what the host owes them, and how fleets and aircraft wear down away from support.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

## Passage vs Support Inventory (#871 / #870)

Three answers, three homes, never one boolean: **sovereignty** is `tile.owner` (city-territory);
**passage** ("may this armed land unit be there?") is `territorial-access.ts`
(`classifyTerritorialRelation`, see `.claude/rules/movement-actions.md`); **support** ("what does
the host owe it there?") is decided per capability, below. Both later answers read the *same*
`TerritorialRelation`, so they cannot disagree about who the owner is or what treaty exists.

| Relationship (mover ↔ tile owner) | Move through | Land supply (attrition) | Heal / reinforce | Air base | Naval port support | Trade route |
|---|---|---|---|---|---|---|
| own | ✔ | source of supply (own cities/forts) | ✔ (own tile / city) | ✔ (own city/carrier) | own | abstract |
| alliance | ✔ | *no supply*, **no attrition** (`allied`) | ✘ (own tiles only) | ✘ (same-owner only) | ✘ (#883: own ports only) | abstract |
| vassal ↔ overlord | ✔ | *no supply*, **no attrition** (`allied`) | ✘ | ✘ | ✘ (#883: own ports only) | abstract |
| **Open Borders** | ✔ | **no supply, attrits like enemy land** (`permitted`) | ✘ | ✘ | ✘ (#883: own ports only) | abstract |
| war | ✔ | hostile: attrits | ✘ | ✘ | — | — |
| peaceful, closed | ✘ (egress only, #871) | hostile if standing there | ✘ | ✘ | — | — |
| unclaimed | ✔ | `unclaimed`: no supply, no attrition | own-tile rule | ✘ | — | — |
| city-state / barbarian owner | ✔ | hostile: attrits | ✘ | ✘ | — | — |

Reading the table:

- **Open Borders grants passage, not logistics.** `LandSupplyTerritoryClass` gained `permitted`,
  which attrits exactly like `hostile` (`advanceOverextensionStage` lists the attrition-free classes
  explicitly — `friendly`, `allied`, `unclaimed` — so a new class attrits until decided
  otherwise). No number was retuned: Open Borders' supply behaviour is bit-for-bit what it was
  when the treaty was inert (it was classified `hostile`); what changed is that the intent is now
  an explicit, tested class, the player is told why (`selected-unit-info.ts`), and the AI can value
  the treaty. Alliance is the *additional* value: no attrition on the ally's land.
- **Vassalage** joins alliance as `allied` (overlord and vassal are bound by protection). This is
  the only behavioural change in supply: units of either standing on the other's land no longer
  attrit.
- **Supply sources stay the civ's own** (`getCivSupplySourceCandidates`): no relationship — not
  even alliance — makes a partner's city or fort a source. Healing reads `tile.owner === civId`
  only; air basing requires the same owner; naval shore supply is the civ's own ships. Pinned by
  `tests/app/architecture-boundaries.test.ts` "#870". Do not add a treaty read to any of them
  without adding a row here first.
- **Trade routes** are abstract (`findPathToCity` measures a route between cities); caravans are
  civilian and exempt from border obedience (#871), so the route model is unchanged.
- **Naval port support (#883) is own ports only.** Open Borders and alliance grant *passage*, not replenishment: `getNavalPorts` reads the civ's own coastal cities, never a treaty. Air basing beyond same-owner stays #884.
- **AI:** `evaluateDiplomacy` proposes Open Borders only to a friendly civ (relationship >
  `OPEN_BORDERS_PROPOSAL_MIN_RELATIONSHIP`, 25, above the target's own consent floor of 20) whose
  border it can **see** (`getKnownSharedBorderOwners` — built from the civ's own visibility, never
  hidden ownership), never over an alliance proposal, never when already held. Thresholds are
  identical across difficulty tiers.
- **Treaty ending while units are inside:** #871's stateless egress decides movement; supply
  reclassifies the next round from the *current* relationship (Open Borders gone → `hostile`,
  the stage counter continues). Graceful egress does not preserve supply. Derived every call:
  nothing persisted, no cache.

**Rule:** any new support right (a new heal source, a new basing rule, a treaty-granted supply
source) adds a column or row here, reads `classifyTerritorialRelation` (never a treaty type
directly), and must not equate "may enter" with "is supported".

## Naval Operational Endurance (#883)

A warship or transport operating far from a friendly port gets worse; nothing about land supply
(`supply-system.ts`, `supply-naval.ts` — which projects supply onto *land* units) is reused.
One owner: `src/systems/naval-operations.ts` (geography, support, progression) over the light
leaf `naval-endurance.ts` (thresholds, participation, status/penalties from the persisted
history). Consumers read facts, never thresholds: combat (`combat-context.ts`, fact key
`naval-operations`, `sourceVisibility: 'owner'`), the per-turn movement allowance
(`resetUnitTurn`), the AI withdrawal rule (`rankWithdrawals`), the selected-unit panel.

| Knob | Value | Meaning |
|---|---:|---|
| `NAVAL_EXTENDED_AT` / `NAVAL_DEPLETED_AT` | 6 / 12 | Rounds away from support before **extended** / **depleted** |
| `NAVAL_MAX_AWAY_TURNS` | 16 | Cap — recovery after any cruise is a handful of turns |
| `NAVAL_ACTION_COST` | +1 | Extra endurance burned by a round the ship acted (not resting) |
| `NAVAL_PORT_RADIUS` / `NAVAL_HARBOR_RADIUS_BONUS` | 2 / +2 | Own stabilized coastal city support range; a Harbor adds |
| `NAVAL_NEAR_PORT_RECOVERY` | 2 per round | Within range but not in port (no recovery on a round it acted) |
| in port | resets to ready | Standing on the port tile at end of round |
| Extended | −10% combat | `NAVAL_EXTENDED_COMBAT_MULTIPLIER` |
| Depleted | −20% combat, −1 movement (floor 1) | The consequences do not stack beyond these two |

Only major-civ warships and transports participate (`unitParticipatesInNavalOperations`);
traders, minor civs, pirates and beasts never do. Support is derived each round from *current*
city ownership, so a captured or razed port stops supporting the fleet immediately. Only
`Unit.navalOps.awayTurns` persists; absent (every pre-#883 save) means ready, and malformed
values read as ready, so no migration or version bump (`ADDITIVE_WITHOUT_MIGRATION`). Difficulty
never changes any value above. Units never change owner except through city capture, which
removes them, so there is no captured-ship case.

**Rule:** a new fleet consequence (a heal change, an action restriction) reads
`getNavalOperationalState`/`getNavalEnduranceStatus`; it must not re-derive a threshold, and
air readiness (#884) gets its own owner rather than sharing this enum's mechanics.

## Air Readiness (#884)

Air basing already existed (`air-operations-system.ts`); #884 adds the missing multi-turn *tempo*
dimension. One owner: `src/systems/air-readiness.ts`. It is not `hasActed` (one mission per turn,
resets every turn) and not naval endurance (#883, distance-from-port) — it is a strain ledger that
only matters across turns. Persisted state is `Unit.airStrain` (absent = ready, malformed = ready, no
migration — `ADDITIVE_WITHOUT_MIGRATION`); status, base support and carrier limits are derived.

| Knob | Value | Meaning |
|---|---:|---|
| `AIR_WORN_AT` / `AIR_SPENT_AT` / `AIR_MAX_STRAIN` | 3 / 6 / 8 | Strain thresholds and cap |
| `AIR_MISSION_STRAIN` | strike 2, recon 1, patrol 1, interception 1 | Added by the mission executors via `withAirStrain`; rebase and intercept stance add none and pause recovery |
| `AIR_RECOVERY_PER_ROUND` | 2 | Idle round (no mission/rebase/stance) at a supporting base |
| `AIR_DEGRADED_BASE_RECOVERY` | 1 | Damaged city base (`city.hp` < `AIR_DAMAGED_BASE_HP` = 50) or carrier on **extended** #883 operations |
| depleted #883 carrier | 0 recovery, strikes denied | Read through `getNavalEnduranceStatus`, never a copy of its math |
| Worn / Spent | −10% / −20% combat; Spent cannot strike | Fact key `air-readiness`, owner-visible, in the one combat context (strikes, interception, city-strike damage) |

"Damaged base" uses the only persistent damage that exists today (city HP); no airfield-damage
system was invented. A captured aircraft comes up fresh; an evacuated one keeps its strain.
Support is the aircraft's own base only — Open Borders/alliance grant no air basing. Denial copy is
typed (`getAirMissionDenial`) and is what the panel shows; the AI consults the same gate (spent wings
stay grounded, impaired bases trigger a rebase to a healthy one) with no extra range or free recovery
at any difficulty.

**Rule:** a new aircraft mission adds a row to `AIR_MISSION_STRAIN` and calls `withAirStrain` in its
executor; a new recovery modifier lives in `getAirBaseSupport`.
