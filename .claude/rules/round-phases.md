---
paths:
  - "src/core/round-phases/**"
  - "src/core/turn-manager.ts"
  - "src/core/completed-round-orchestrator.ts"
  - "tests/core/round-phase-order.test.ts"
  - "tests/core/round-phases-structure.test.ts"
---

# Round Phase Rules

Split out of `game-systems.md` (#2005): the order of `processTurn`'s phases and how a phase is added.

## The phase order is a contract (#1239, #1240)
- `ROUND_PHASES` (`src/core/round-phases/index.ts`) is the only place the order is written. A new phase is one module named for its id, one `RoundPhaseId`, one `ROUND_PHASES` entry and the
  order literals in `tests/core/round-phase-order.test.ts`. No phase imports another; a value that crosses phases goes
  through `RoundPhaseContext` with one writer (listed in `round-phases/types.ts`); only the prelude clones the whole
  state. Change an order literal only in the PR that changes the behaviour, and say why. Regenerate the state digests
  (`UPDATE_1239_REFERENCE=1`) only for an intended behaviour change, never to make a refactor pass. Shape pinned by
  `tests/core/round-phases-structure.test.ts`.
