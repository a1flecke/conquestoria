---
paths:
  - "src/systems/diplomacy-*.ts"
  - "src/domain/civs/diplomacy.queries.ts"
  - "src/systems/faction-*.ts"
  - "src/systems/trade-*.ts"
  - "src/systems/marketplace-system.ts"
  - "src/domain/resources/resource-definitions.catalog.ts"
  - "tests/systems/diplomacy-*"
  - "tests/systems/faction-*"
  - "tests/systems/trade-*"
  - "tests/application/architecture/**"
  - "tests/application/architecture-boundaries.test.ts"
---

# System Module Maps

Split out of `game-systems.md` (#2005): which module owns what in the diplomacy, faction and trade domains, and the
layering the architecture tests pin. Import the owning module, never a barrel the table says does not exist.

## Diplomacy module map (#1011)

`diplomacy-system.ts` is the **integration layer and public command surface**, not the implementation. Domain logic lives in `src/systems/diplomacy-*.ts`, layered downward only (pinned by `tests/application/architecture-boundaries.test.ts` → "#1011"):

| Module | Owns |
|---|---|
| `@/domain/civs` (`diplomacy.queries.ts`) | Read-only, types-only seam: `getRelationship`, `isAtWar`, `hasTreatyBetween`, `hasAllianceTreaty`. **Anything that merely asks "what agreements/war exist?" (movement, supply, combat, economy, AI) imports this, never the integration layer.** What an agreement *permits* is decided by each consuming domain, not here. |
| `diplomacy-state` | `createDiplomacyState`, `modifyRelationship`, drift/decay, `recordSpyCaught`, `withDiplomacy` |
| `diplomacy-treachery` / `-leagues` / `-embargoes` / `-requests` | betrayal reputation; defensive leagues; embargoes; the pending-request queue |
| `diplomacy-treaties` | `signTreaty` (single side), `breakTreaty`, `tickTreaties`, `commitTreatyAgreement` (the bilateral commit) |
| `diplomacy-vassal-rules` | vassalage constants, eligibility, pure transitions, `hasActiveVassalage` / `getActiveVassalIds` |
| `diplomacy-war` | `declareMajorWar` / `makeMajorPeace`, war-history hooks (`addWarPair`), war-bloc propagation |
| `diplomacy-vassalage` | GameState-level vassalage commands + per-turn tick (depends on war, never the reverse) |
| `diplomacy-actions` | `getAvailableActions` projection |

The barrel exports only cross-domain commands. A new module must be added to the `ALLOWED` layering table in that test; a new read that other domains need belongs in `diplomacy.queries.ts`.

## Faction module map (#1246)

`faction-system.ts` is the **turn orchestration** (`processFactionTurn`, the unrest state machine, rebel spawn) and nothing else; one round-phase (`instability`) imports it. Callers import the module that owns what they need — there is no compatibility barrel. Layered downward only (pinned by the `faction-*` rules in `architecture/module-rules.mjs`, #1241):

| Module | Owns |
|---|---|
| `faction-unrest-model` | The import-light leaf: row/relief/context types, thresholds (`UNREST_TRIGGER_PRESSURE`, revolt/breakaway/conquest durations), `canGarrisonCity`. What unrest costs the city itself (`getUnrestYieldMultiplier`, `isCityProductionLocked`) is `unrest-effects.queries` in the cities context. Imports no faction module and nothing from economy/city/religion — `religion-loyalty-system` reads `canGarrisonCity` from here, which is what removed the old `faction-system` ↔ `religion-loyalty-system` cycle. |
| `faction-federalism` | Federal Autonomy constants, the toggle lock, `setFederalismStance`, remittance loss. A leaf. |
| `faction-relief` | The #919/#927 administration ladder: every relief amount and `UNREST_RELIEF_SOURCES` / `getUnrestReliefRows` (the table the AI production and research valuations read). |
| `faction-pressure` | `getUnrestPressureBreakdown` / `computeUnrestPressure`, contagion, building happiness. Pure queries. |
| `faction-commands` | Appease / Concede costs and commands. Self-contained. |

A new unrest source or relief rung goes in `faction-relief` (register it per `balance-unrest-and-governance.md`'s Unrest Relief Inventory); a new pressure row in `faction-pressure`; a new instant action in `faction-commands`. Do not re-export any of them from `faction-system.ts`.

## Trade module map (#1249)

`trade-system.ts` no longer exists — there is no barrel; import the module that owns what you need (layering pinned by the `trade-*` / `resource-catalog` rules in `architecture/module-rules.mjs`, exports by `tests/systems/trade-modules.test.ts`):

| Module | Owns |
|---|---|
| `@/domain/resources` (`resource-definitions.catalog.ts`) | The resource catalog **and** its derived lookups (`BASE_PRICES`, `RESOURCE_ICONS`, `RESOURCE_TECH`). Imports no system module; renderers and panels read resource facts here. |
| `marketplace-system` | `createMarketplaceState`, pricing, monopoly, supply/demand updates, the fashion cycle. Knows nothing about routes. |
| `trade-route-economy` | What a route is worth and how many a city may hold: per-trip gold, tech/network bonus, capacity, trip bonus, `processTradeRouteIncome`. Pure queries. |
| `trade-route-lifecycle` | How a route ends and stays valid: `removeRouteById`, `removeRouteForUnit`, `markTradeRoutesWithLostDestination`, `endTradeRoutesForEliminatedPartner`, `scrubStaleForeignRoutes`, `scrubEmbargoedRoutes` and `getRouteDiplomacy`, the diplomacy read used by establishment and route cleanup. |
| `trade-caravan-system` | Turning a caravan into a route: `resolveFromCity`, `canEstablishRoute`, `establishRoute`. The only module that composes the three above. |

A new route rule goes in the module for its question; a new resource lookup derived from the catalog goes in `resource-definitions.catalog.ts`. Do not re-create a trade barrel.
