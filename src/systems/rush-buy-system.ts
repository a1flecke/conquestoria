import type { Result } from '@/kernel/result';
import { requireIndex } from '@/kernel/record-entry';
// src/systems/rush-buy-system.ts
// #1248: buying the active production item with gold. The *quote* (what it costs, whether it may be bought) is a
// pure query and stays in economy-system.ts with the rest of the treasury model; this is the *command* that spends the
// gold and completes the item, and so is the one place that needs unit completion (#1202). Moved verbatim out of
// economy-system.ts so the economy model (read by pirates, quests, pricing and the AI treasury) no longer imports the
// unit-production completion — which imports the air, espionage and world-actor systems — to answer an economy question.
import { completeBuildingProduction } from './building-production-completion';
import type { GameState } from '@/core/types';
import type { PendingEvent } from '@/kernel/event-bus';
import { completeCityProductionItem } from '@/domain/cities';
import { projectActiveProduction } from './production-decision';
import { completeUnitProduction } from './unit-production-completion';
import { beginCityMaterialOccurrence, getCityMaterialProjection, spendActiveMaterialRecipe } from '@/domain/production';
import {
  calculateCivEconomy,
  getProductionLabel,
  getRushBuyQuote,
  toResolvedEconomyStatus,
  type EconomyProjection,
  type RushBuyDisabledReason,
} from './economy-system';
import { requireMajorCiv, withCity, withMajorCiv } from '@/domain/civs';

/**
 * #1415: true when the city's own production finishes its active item this turn
 * (`progress + projected production >= cost`). Buying such an item buys nothing: the gold is spent AND the item
 * completes immediately, so `processCity` then finds an empty queue and the city's WHOLE turn of output is
 * discarded instead of only the overflow (measured: 54 of 54 AI rush-buys in lh-late-era-medium ai-1, rounds
 * 186-200). The yield is the same projection AI production scoring uses for `productionPerTurn`; it slightly
 * under-reads the turn's real yield, so this errs toward allowing a purchase, never toward blocking a useful one.
 * An unrest-locked city produces nothing this turn, so a purchase there still buys real progress. Wonders are
 * never bought. A query only: the human rush-buy command below is unchanged.
 */
export function completesFromOwnProduction(state: GameState, civId: string, cityId: string): boolean {
  if (state.civilizations[civId]?.isEliminated) return false;
  const projection = projectActiveProduction(state, civId, cityId);
  if (!projection || projection.itemId.startsWith('legendary:')) return false;
  // #1506 MR09: a materially waiting head cannot finish this turn no matter how much progress it
  // has; buying it would spend gold on an item the city still cannot complete.
  if (!getCityMaterialProjection(state, cityId).funded) return false;
  if (!Number.isFinite(projection.progress) || !Number.isFinite(projection.productionPerTurn) || !Number.isFinite(projection.cost)) {
    return false;
  }
  return projection.progress + projection.productionPerTurn >= projection.cost;
}

export type RushBuyResult = Result<
  { state: GameState; itemId: string; label: string; cost: number; status: EconomyProjection; events: readonly PendingEvent[] },
  RushBuyDisabledReason,
  { state: GameState; message: string; events: readonly PendingEvent[] }
>;

export interface RushBuyOptions {
  /**
   * #1506 MR09: the active occurrence the caller believes it is buying. A stale callback that no
   * longer matches must not purchase the next identical queued item. Omit only for a caller that
   * has just read the city in the same synchronous step.
   */
  expectedOccurrence: number;
}

export function rushBuyActiveProduction(
  state: GameState,
  civId: string,
  cityId: string,
  options?: RushBuyOptions,
): RushBuyResult {
  const quote = getRushBuyQuote(state, civId, cityId);
  if (!quote.available) {
    return { ok: false, state, reason: quote.reason, message: quote.message, events: [] };
  }

  if (options && options.expectedOccurrence !== quote.occurrence) {
    return {
      ok: false,
      state,
      reason: 'stale-occurrence',
      message: 'The city’s active production changed. Try again.',
      events: [],
    };
  }

  // #1506 MR09 task 6: the hard recipe is spent on the candidate state before gold, completion or
  // placement. Any later refusal returns the untouched input state, so a failed buy consumes nothing.
  const materialSpend = spendActiveMaterialRecipe(state, cityId);
  if (!materialSpend.ok) {
    return {
      ok: false,
      state,
      reason: 'not-enough-materials',
      message: 'Not enough materials to buy this item.',
      events: [],
    };
  }
  const candidate = materialSpend.state;
  const candidateCity = requireIndex(candidate.cities, cityId);

  const completion = completeCityProductionItem(candidateCity, quote.itemId);
  if (!completion.completedBuilding && !completion.completedUnit) {
    return { ok: false, state, reason: 'invalid-active-item', message: 'This production item cannot be bought.', events: [] };
  }

  const buyer = requireMajorCiv(candidate.civilizations, civId, 'rushBuyActiveProduction');
  const nextCiv = { ...buyer, gold: buyer.gold - quote.cost, units: [...buyer.units] };
  if (!Number.isFinite(nextCiv.gold) || nextCiv.gold < 0) {
    return { ok: false, state, reason: 'not-enough-gold', message: `Not enough gold: need ${quote.cost}.`, events: [] };
  }

  let nextState: GameState = {
    ...withMajorCiv(withCity(candidate, completion.city), civId, () => nextCiv),
    idCounters: { ...candidate.idCounters },
    units: { ...candidate.units },
    espionage: candidate.espionage ? { ...candidate.espionage } : candidate.espionage,
  };
  const events: PendingEvent[] = [];

  if (completion.completedUnit) {
    // #1202: the same completion the turn path runs, so a bought unit is not a second-class unit.
    // Placement/basing is part of the same transaction: a refusal returns the original state.
    const made = completeUnitProduction(nextState, { civId, cityId, unitType: completion.completedUnit });
    if (!made.ok) {
      return { ok: false, state, reason: 'invalid-active-item', message: 'This unit cannot be completed here right now.', events: [] };
    }
    nextState = made.state;
    // The purchased head is a real occurrence transition: fund the promoted head.
    nextState = beginCityMaterialOccurrence(nextState, cityId);
    if (completion.completedBuilding) {
      const built = completeBuildingProduction(nextState, { civId, cityId, buildingId: completion.completedBuilding });
      nextState = built.state;
      events.push(...built.events);
    }
    // Announce only the accepted transaction.
    events.push(...made.events);
  } else {
    nextState = beginCityMaterialOccurrence(nextState, cityId);
    if (completion.completedBuilding) {
      // #1704: the same completion the turn path runs, so a bought national project is recorded.
      const built = completeBuildingProduction(nextState, { civId, cityId, buildingId: completion.completedBuilding });
      nextState = built.state;
      events.push(...built.events);
    }
  }

  const status = calculateCivEconomy(nextState, civId);
  nextState = {
    ...nextState,
    economyStatusByCiv: {
      ...(nextState.economyStatusByCiv ?? {}),
      [civId]: toResolvedEconomyStatus(status),
    },
  };

  return {
    ok: true,
    state: nextState,
    itemId: quote.itemId,
    label: getProductionLabel(quote.itemId),
    cost: quote.cost,
    status,
    events,
  };
}
