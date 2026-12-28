---
paths:
  - "src/engine/ai/basic-ai.ts"
  - "src/engine/ai/ai-turn-agenda.ts"
  - "src/engine/ai/ai-gold-budget.ts"
  - "src/engine/ai/ai-decision-*.ts"
  - "src/engine/ai/ai-plan-why.ts"
  - "src/engine/ai/ai-treasury.ts"
  - "src/engine/ai/ai-upgrades.ts"
  - "tests/engine/ai/ai-decision-trace.test.ts"
  - "tests/engine/ai/ai-gold-budget.test.ts"
  - "tests/engine/ai/invariants/unit-reservation.test.ts"
  - "tests/simulation/failed-round-dump.ts"
---

# AI Turn: One Agenda, One Ledger, One Budget (#2310)

- **`basic-ai.ts` only runs the agenda.** Its table is a list of `AgendaItem`s, in order, each naming the holders whose
  units it may order. New behaviour is a step in the module that owns it plus one line in the table. The file stays under
  400 lines.
- **A unit has one holder a turn** (`UnitLedger`, `ai-turn-agenda.ts`). A step claims a unit before it orders it, and
  orders only what `claim` returned. The first to claim keeps it, but for the takeovers in `CALLS_UP`. A new kind of
  step is a new `UnitHolder`; never filter units by hand to keep out of another step's way. Pinned by
  `invariants/unit-reservation.test.ts`.
- **All gold comes from one budget** (`openGoldBudget`, `ai-gold-budget.ts`). A payment names its `GoldPurpose`, and
  `KEEPS` says what it must leave: the highest of its floors, plus every purchase that comes first. A new way to spend is
  a purpose with a line there. No spender works out a reserve of its own. Gifts wait for what the cities are building:
  a civilization with one small city gave its first gold away and had no workshop to show for it.
- **Every choice says why** (`AIDecisionWhy`, `ai-decision-why.ts`). Write a score as named `AITerms` and add it up with
  `sumOf`; `because` then names the largest of those same terms, so the reason cannot drift from the score. Never write
  a reason beside a bare number. `why` is `null` only when nothing was chosen. An order to a unit cannot be given
  without one (`TurnUnderway.order`). Terms are named in plain words for a person, from what the civilization knows.
- **A trace is a deed, not a wish.** Diplomacy and production are traced when they were carried out, by the step that
  did it.
- **To look at a broken campaign,** run it with `CONQUESTORIA_DUMP_FAILED_ROUND=1`: the round that failed is written to
  `.verification/failed-rounds/` with the state before and after it, and the reasons in it.
