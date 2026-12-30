import type { EventBus } from '@/kernel/event-bus';
import type { GameState, UnitType } from '@/core/types';
import {
  calculateCivEconomy,
  type EconomyProjection,
  getRushBuyQuote,
} from '@/systems/economy-system';
import { dispatchEngineRushBuy } from '@/engine/commands';
import { completesFromOwnProduction } from '@/systems/rush-buy-system';
import { BUILDINGS } from '@/domain/production';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getAIStrategicRoles, hasAICombatRole } from '@/domain/units';
import { openGoldBudget, soldierPurpose } from './ai-gold-budget';

/**
 * #1094: the AI never called `rushBuyActiveProduction` -- the same gold-for-
 * production-speed mechanic every human player has via the city panel
 * (`getRushBuyQuote`/`rushBuyActiveProduction` in `economy-system.ts`). With
 * production genuinely queued (the common case for a developed civ, not the
 * separate empty-queue `production-idle` finding), an AI's gold has *no*
 * legal use at all once treasury strain is 'none', so a healthy economy's
 * gold only ever climbs -- exactly the `gold-hoard` long-horizon finding,
 * confirmed to reproduce for the FULL length of a 300-round campaign,
 * independent of any idle window (see the #1094 design doc).
 *
 * `getRushBuyQuote` already refuses when treasury strain is 'high'/'critical'
 * and when gold is short of the rush cost -- this only adds the AI-specific
 * question "is spending here worth it *right now*", via the same
 * reserve-headroom shape `reserveAllows` already uses in `ai-production.ts`:
 * gold remaining after the purchase must still cover the `purchase` line of the
 * civ's one gold budget (`ai-gold-budget.ts`). A civ with zero maintenance
 * (very early game) has a reserve requirement of 0, matching
 * `reserveAllows`'s existing behavior for the same edge case.
 *
 * Deliberately NOT emergency-aware and NOT personality-weighted: the queue
 * item being rushed was already the AI's own best-scored production choice
 * (`applyAIProductionWithReport`), including its emergency-defense scoring -- rushing
 * it faster inherits that priority for free. Difficulty-invariant: every
 * challenge tier and personality gets the identical rule, matching
 * `getRushBuyQuote`'s own legality (no challenge-profile input).
 *
 * #1480 re-audit (current main, deterministic `lh-late-era-medium`): the
 * `gold-hoard` detector no longer fires, and the treasury behaviour it described
 * is NOT an unspent-opportunity defect. Every legal sink was independently
 * exhausted for the audited era-9 civs, so retaining gold was the correct
 * decision:
 *
 *  - rush-buy: every sampled legal quote was an item the city finishes from its
 *    own production this turn, which `completesFromOwnProduction` (above)
 *    correctly refuses -- buying it forfeits the turn's output;
 *  - upgrades: 0 canonical upgrade targets, because at 310 completed techs each
 *    unit's `upgradesTo` successor is itself `obsoletedByTech`. The player's
 *    panel applies the same gate, so this is parity, not an AI shortcut;
 *  - imports: no AI civ owned a trade unit in 750 civ-round samples, so the
 *    seller-offer pipeline could never load anything (fixed by the bounded
 *    `trade-procurement` demand in `ai-prepared-turn.ts`);
 *  - diplomacy / crises / pirates: no AI-founded gold settlement terms, and no
 *    crisis or pirate actor was active in the scenario.
 *
 * What that audit DID surface is why no worthwhile target ever existed: the
 * missionary production candidate was unbounded, so every city completed a
 * 16-production missionary every round and discarded the rest of its output
 * (ai-2: 375 missionaries of 427 units, 92 consecutive rounds of discarded
 * production). That is now capped by `MISSIONARY_SOFT_CAP_PER_CITY`. No new gold
 * sink, no treasury target, and no fake purchase was introduced to make this
 * number move: a mature civ with nothing worth buying should keep the gold.
 */
/**
 * Rush-buys active production in every one of `civId`'s cities where it is
 * legal (`getRushBuyQuote`) and leaves the civ's treasury with its ordinary
 * maintenance reserve intact afterward. Cities are processed in the civ's own
 * (already-deterministic) `cities` order; each purchase re-reads gold from
 * the threaded state, so an early purchase naturally reduces what a later
 * city in the same round can afford (at peace what grows the civilization is bought first, #2309) -- no separate per-round spending cap is
 * needed on top of that.
 *
 * The budget caches upkeep across cities in the same round and only
 * recomputed after a successful purchase (the one thing that can change it --
 * a rushed building/unit can add its own upkeep). This is an exact
 * optimization, not an approximation: a multi-city civ with several
 * already-queued cities would otherwise pay `calculateMaintenance`'s full
 * O(cities + units) cost once per candidate city, which is the redundant
 * quadratic-shaped cost `.claude/rules/performance-budgets.md` calls out --
 * see the #1094 PR for the measured wall-clock this fixed on `lh-veteran-large`.
 *
 * #1125: that PR left `getRushBuyQuote`'s own `calculateCivEconomy` call
 * unaddressed ("out of scope... without risking the shared human rush-buy
 * path"). `calculateCivEconomy(state, civId)` takes no per-city input, so
 * calling it once per producing city against the SAME unchanged `state` was an
 * exact, provable redundancy -- `ownerStatus` below gets the identical
 * cache/invalidate-on-purchase treatment `cachedMaintenance` already has.
 * `rushBuyActiveProduction` itself is deliberately left untouched (its own
 * internal re-validation quote call still does its own `calculateCivEconomy`
 * work, and it must -- see below) -- threading a precomputed context into the
 * one function BOTH the human "Rush Buy" button and this AI loop share would
 * special-case the AI caller's trust level, which is exactly the
 * divergent-legality pattern this module's own design doc (docs/superpowers/
 * specs/2026-09-18-issue-1125-long-horizon-stability-design.md §5d) rules out.
 * See that doc for the full call-graph accounting. #1320 later removed the one
 * remaining duplicate: `rushBuyActiveProduction` now RETURNS the post-purchase
 * projection it computes to persist `economyStatusByCiv`, and this loop reuses
 * it (below) for the next producing city instead of recomputing the identical
 * value. Returning an already-computed value is not the "thread context in"
 * shape §5d rules out -- the function still derives its own authoritative
 * status and still re-validates every quote, so nothing about legality or
 * trust changes.
 */
const PURCHASE_ORDER = ['growth', 'other', 'soldier'] as const;

/** What a purchase is for: more cities and more output come first, and another soldier last. */
function purchaseKind(itemId: string | undefined): (typeof PURCHASE_ORDER)[number] {
  if (itemId === undefined) return 'other';
  if (Object.hasOwn(UNIT_DEFINITIONS, itemId)) {
    const roles = getAIStrategicRoles(itemId as UnitType);
    if (roles.includes('settlement')) return 'growth';
    return hasAICombatRole(itemId as UnitType) ? 'soldier' : 'other';
  }
  const yields = BUILDINGS[itemId]?.yields;
  return (yields?.science ?? 0) > 0 || (yields?.gold ?? 0) > 0 ? 'growth' : 'other';
}

export function applyAIGoldSpending(state: GameState, civId: string, bus: EventBus): GameState {
  const civ = state.civilizations[civId];
  if (!civ) return state;
  let nextState = state;
  const budget = openGoldBudget(civId);
  let ownerStatus: EconomyProjection | null = null;
  const forSoldiers = soldierPurpose(state, civId);
  // #2309: at war the soldiers keep their place in line, for gold may be all that stands between a city and its fall.
  const rank = (cityId: string): number =>
    forSoldiers === 'purchase' ? 0 : PURCHASE_ORDER.indexOf(purchaseKind(state.cities[cityId]?.productionQueue[0]));
  for (const cityId of [...civ.cities].sort((left, right) => rank(left) - rank(right))) {
    const city = nextState.cities[cityId];
    if (!city || city.owner !== civId || city.productionQueue.length === 0) continue;
    ownerStatus ??= calculateCivEconomy(nextState, civId);
    const quote = getRushBuyQuote(nextState, civId, cityId, ownerStatus);
    if (!quote.available) continue;
    const purpose = purchaseKind(city.productionQueue[0]) === 'soldier' ? forSoldiers : 'purchase';
    if (!budget.affords(nextState, quote.cost, purpose)) continue;
    // #1415: last, because it is the only check that projects city yields -- it runs only for a purchase that
    // would otherwise happen. A purchase production makes redundant forfeits the turn's output.
    if (completesFromOwnProduction(nextState, civId, cityId)) continue;
    const actor = civ.isHuman
      ? ({ kind: 'automation', civId } as const)
      : ({ kind: 'ai', civId } as const);
    const result = dispatchEngineRushBuy(nextState, {
      actor,
      cityId,
      expectedOccurrence: quote.occurrence,
      bus,
    });
    if (result.ok) {
      nextState = result.state;
      budget.upkeepChanged();
      // #1320: `result.status` is the whole-civ projection rushBuyActiveProduction already computed for this exact
      // post-purchase state (it persists it to economyStatusByCiv), so the next producing city reuses it.
      ownerStatus = result.status;
    }
  }
  return nextState;
}
