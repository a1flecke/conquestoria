---
paths:
  - "src/domain/units/naval-*.ts"
  - "src/domain/units/air-*.ts"
  - "src/domain/units/rest.*.ts"
  - "src/domain/units/unit-reset.turn.ts"
  - "tests/domain/units/territorial-access*"
  - "tests/domain/units/naval-*"
  - "tests/domain/units/air-*"
  - "src/domain/units/territorial-access.queries.ts"
  - "src/domain/logistics/supply-*.ts"
  - "src/systems/air-*.ts"
  - "src/domain/combat/combat-context.queries.ts"
  - "src/engine/ai/ai-diplomacy.ts"
  - "src/engine/ai/ai-known-borders.ts"
  - "src/engine/ai/ai-major-turn.ts"
  - "src/engine/ai/ai-tactics.ts"
  - "src/adapters/ui/selected-unit-info*.ts"
  - "tests/systems/supply-*"
  - "tests/systems/air-*"
---

# Balance: Passage, Supply, Naval Endurance and Air Readiness

Who may be where, what the host owes them, and how fleets and aircraft wear down away from support.

The balance rules are split by subsystem into `.claude/rules/balance-*.md` (#2005).

## Passage vs Support Inventory (#871 / #870)

Three answers, three homes, never one boolean: **sovereignty** is `tile.owner` (city-territory);
**passage** ("may this armed land unit be there?") is `territorial-access.queries.ts`
(`classifyTerritorialRelation`, see `.claude/rules/territorial-access.md`); **support** ("what does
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

- **Open Borders grants passage, not logistics:** its land is the `permitted` supply class, which attrits like
  `hostile`. `advanceOverextensionStage` lists the attrition-free classes explicitly (`friendly`, `allied`,
  `unclaimed`), so a new class attrits until decided otherwise. Alliance, and vassalage (both `allied`), add no
  attrition on the partner's land.
- **Supply sources stay the civ's own** (`getCivSupplySourceCandidates`): no relationship makes a partner's city or
  fort a source. Healing reads `tile.owner === civId`; air basing needs the same owner; naval port support
  (`getNavalPorts`, #883) is own ports only. Pinned by `architecture-boundaries.test.ts` "#870"; never add a treaty read
  to any of them without a row here first.
- **Trade routes** are abstract and caravans are civilian (exempt from border obedience), so the route model is unchanged.
- **AI** proposes Open Borders only to a friendly civ above `OPEN_BORDERS_PROPOSAL_MIN_RELATIONSHIP` whose border it can
  **see** (`getKnownSharedBorderOwners`, from its own visibility), never over an alliance proposal or when already
  held; thresholds are difficulty-invariant.
- **A treaty ending with units inside:** #871's stateless egress decides movement, and supply reclassifies next round
  from the current relationship. Nothing is persisted or cached.

**Rule:** any new support right (a new heal source, a new basing rule, a treaty-granted supply
source) adds a column or row here, reads `classifyTerritorialRelation` (never a treaty type
directly), and must not equate "may enter" with "is supported".

## Naval Operational Endurance (#883)

A warship or transport operating far from a friendly port gets worse; nothing about land supply
(`supply-system.ts`, `supply-naval.ts` — which projects supply onto *land* units) is reused.
One owner: `src/domain/units/naval-operations.queries.ts` (geography, support, progression) over the light
leaf `naval-endurance.queries.ts` (thresholds, participation, status/penalties from the persisted
history). Consumers read facts, never thresholds: combat (`combat-context.ts`, fact key
`naval-operations`, `sourceVisibility: 'owner'`), the per-turn movement allowance
(`resetUnitTurn`), the AI withdrawal rule (`rankWithdrawals`), the selected-unit panel.

Values: `docs/balance-knobs.md` → "Naval endurance", generated from `naval-endurance.queries.ts` (#2005). Never restate a value here; the generator reads it from source.

- In port (on the port tile at end of round) a fleet resets to ready. The extended and depleted consequences do not
  stack beyond those two states.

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
dimension. One owner: `src/domain/units/air-readiness.queries.ts`. It is not `hasActed` (one mission per turn,
resets every turn) and not naval endurance (#883, distance-from-port) — it is a strain ledger that
only matters across turns. Persisted state is `Unit.airStrain` (absent = ready, malformed = ready, no
migration — `ADDITIVE_WITHOUT_MIGRATION`); status, base support and carrier limits are derived.

Values: `docs/balance-knobs.md` → "Air readiness", generated from `air-readiness.queries.ts` (#2005). Never restate a value here; the generator reads it from source.

- A depleted #883 carrier gives no recovery and denies strikes; read it through `getNavalEnduranceStatus`, never a copy
  of its math.
- Worn / Spent combat penalties are the owner-visible fact key `air-readiness` in the one combat context (strikes,
  interception, city-strike damage).

"Damaged base" uses the only persistent damage that exists today (city HP); no airfield-damage
system was invented. A captured aircraft comes up fresh; an evacuated one keeps its strain.
Support is the aircraft's own base only — Open Borders/alliance grant no air basing. Denial copy is
typed (`getAirMissionDenial`) and is what the panel shows; the AI consults the same gate (spent wings
stay grounded, impaired bases trigger a rebase to a healthy one) with no extra range or free recovery
at any difficulty.

**Rule:** a new aircraft mission adds a row to `AIR_MISSION_STRAIN` and calls `withAirStrain` in its
executor; a new recovery modifier lives in `getAirBaseSupport`.
