import { requireIndex } from '@/kernel/record-entry';
// src/systems/production-decision.ts
// Production-decision arc: ONE pure, read-only answer to "what happens if I leave this city's production as it is, buy
// the item, or change the queue?" It exists so the city panel can explain consequences from the same numbers the
// simulation uses, instead of each surface deriving its own. Nothing here changes a rule: cost is the canonical
// `buildProductionCostContext` price, the rush price is `getRushBuyQuote`, the overflow rule is
// `resolveCompletionCarry`, and per-turn output is `projectActiveProduction`.
//
// Honesty about the future: the per-turn figure is a PROJECTION of this city's own yield (see
// `projectActiveProduction`), so every forecast here is an estimate. `isEstimate` is always true; a caller must not
// word it as a guarantee. The query reads only the deciding civ's own city, never another civ's state.
import type { GameState } from '@/core/types';
import type { MaterialCostRow } from '@/core/types/commerce';
import { estimateCityBuildOutput } from './city-work-system';
import { resolveCompletionCarry } from './city-turn';
import { getCityMaterialProjection, type MaterialFundingRow } from '@/domain/production';
import { getRushBuyQuote, type RushBuyDisabledReason } from './economy-system';
import { isCityProductionLocked } from './faction-unrest-model';
import { getProductionCostForCivItem } from './production-cost-context';

// --- The one read of the active item: cost, stored progress, this turn's output. ---
// The AI treasury (`completesFromOwnProduction`, rush-buy-system.ts) and the decision view below both read it, so a
// preview and a purchase guard cannot disagree about the same city. It recomputes neither cost nor yield.
export interface ActiveProductionProjection {
  itemId: string;
  /** Canonical cost for this owner and city (`buildProductionCostContext`). */
  cost: number;
  /** Production already stored on the active item. */
  progress: number;
  /** Production the city is projected to add this turn; 0 while production is locked. */
  productionPerTurn: number;
  /** True when an unrest lock or disabled-production counter stops the city producing this turn. */
  locked: boolean;
}

/**
 * Projects the owner's active production item. Returns null for a missing city, a city the civ does not own, an empty
 * queue or an unpriced item, so a caller never previews something it could not act on.
 *
 * `productionPerTurn` is an ESTIMATE: it is the same city-work projection AI scoring uses (`estimateCityBuildOutput`),
 * which leaves out empire-wide technology percentages and transient multipliers the turn applies. A caller that has a
 * more complete displayed figure (the city panel) passes it as `productionPerTurnOverride`; a lock still zeroes it.
 */
export function projectActiveProduction(
  state: GameState,
  civId: string,
  cityId: string,
  productionPerTurnOverride?: number,
): ActiveProductionProjection | null {
  const city = state.cities[cityId];
  if (!city || city.owner !== civId) return null;
  const itemId = city.productionQueue[0];
  if (!itemId) return null;
  const cost = getProductionCostForCivItem(state, civId, cityId, itemId);
  if (cost <= 0) return null;
  const locked = isCityProductionLocked(city);
  const projected = productionPerTurnOverride ?? estimateCityBuildOutput(state, cityId);
  return {
    itemId,
    cost,
    progress: city.productionProgress,
    productionPerTurn: locked ? 0 : Math.max(0, projected),
    locked,
  };
}

// --- The player-facing decision view. ---


// The queue-head rule is owned by planning-system (it is what `reorderCityProduction` applies); re-exported here so the
// panel reads ONE production-decision module for every consequence it explains.
export { getQueueMoveConsequence } from './planning-system';

export interface ProductionDecisionOptions {
  /** A caller's own displayed per-turn production (the city panel's figure). A production lock still zeroes it. */
  productionPerTurn?: number;
}

/**
 * #1426: a completion's surplus carries (up to one turn's worth); only stored progress above that is lost.
 * `discarded` remains only for a legendary wonder, which completes in its own system and keeps nothing.
 */
export type ProductionOverflowOutcome = 'none' | 'carried' | 'discarded';

export interface ProductionMaterialSummary {
  /** False for an item id with no recipe and no recognized material-free special (see projection). */
  known: boolean;
  /** The whole hard recipe is available (own reservation counts as available). */
  funded: boolean;
  /** The active head is materially short; its round output is withheld and completion is unbounded. */
  waiting: boolean;
  recipe: readonly MaterialCostRow[];
  rows: readonly MaterialFundingRow[];
  missingQuantity: number;
  /**
   * Whole turns of ordinary production **after** materials are funded. This is separate from the
   * completion estimate and must never be presented as a delivery promise while waiting.
   */
  productionOnlyTurns: number | null;
}

export interface ProductionDecision {
  cityId: string;
  itemId: string;
  /** Canonical cost for this owner and city. */
  cost: number;
  progress: number;
  /** `cost - progress`, never negative. */
  remaining: number;
  /** Projected production this turn; 0 while locked. An estimate. */
  productionPerTurn: number;
  locked: boolean;
  /**
   * Turns of ordinary production still needed (>= 1); null when the city is not producing anything,
   * or when the active item is waiting for materials (materials make completion unbounded).
   */
  turnsToComplete: number | null;
  /** Ordinary production is projected to complete the item during this turn's end-of-turn processing. */
  finishesThisTurn: boolean;
  materials: ProductionMaterialSummary;
  rush: {
    available: boolean;
    /** Gold price from `getRushBuyQuote`; 0 when the quote has no price (wonder, no item). */
    goldCost: number;
    reason: RushBuyDisabledReason | null;
    /**
     * Turns earlier than ordinary production the purchase delivers the item (0 when production finishes it this turn
     * anyway: buying then only makes it available before you end the turn). Null when production would never finish it.
     */
    turnsSaved: number | null;
    /** The purchase is legal but production alone finishes the item this turn (and production is not locked). */
    redundant: boolean;
  };
  /** Stored production erased if the active item is replaced or removed (the queue-head rule). */
  progressAtStake: number;
  overflow: {
    /** This turn's output beyond the item's remaining cost; it all becomes the next item's start (#1426). */
    excess: number;
    /** `carried` whenever there is excess (same for every civ, queued or not); `discarded` only for a legendary wonder. */
    outcome: ProductionOverflowOutcome;
    /** Nothing is queued behind the item, so the carried production waits for whatever is chosen next. */
    waitsForNextChoice: boolean;
    /** Stored progress above one turn's worth that completing this item would lose. */
    forfeited: number;
    /** Gold 3D Printing would pay for `forfeited` (0 without it). */
    forfeitedGold: number;
  };
  isEstimate: true;
}

/** Null for a missing city, one the civ does not own, or an empty queue (nothing to decide about). */
export function getProductionDecision(
  state: GameState,
  civId: string,
  cityId: string,
  options: ProductionDecisionOptions = {},
): ProductionDecision | null {
  if (state.civilizations[civId]?.isEliminated) return null;
  const projection = projectActiveProduction(state, civId, cityId, options.productionPerTurn);
  if (!projection) return null;
  const city = requireIndex(state.cities, cityId);
  const { locked, itemId } = projection;
  const cost = Number.isFinite(projection.cost) ? Math.max(0, projection.cost) : 0;
  const progress = Number.isFinite(projection.progress) ? Math.max(0, projection.progress) : 0;
  const productionPerTurn = Number.isFinite(projection.productionPerTurn) ? Math.max(0, projection.productionPerTurn) : 0;
  const remaining = Math.max(0, cost - progress);
  const materialsProjection = getCityMaterialProjection(state, cityId);
  const waiting = !materialsProjection.funded;
  const productionOnlyTurns = productionPerTurn > 0
    ? Math.max(1, Math.ceil(remaining / productionPerTurn))
    : null;
  const turnsToComplete = waiting ? null : productionOnlyTurns;
  const finishesThisTurn = turnsToComplete === 1;
  const quote = getRushBuyQuote(state, civId, cityId);

  const completes = !waiting && progress + productionPerTurn >= cost;
  const excess = completes
    ? Math.min(productionPerTurn, Math.max(0, progress + productionPerTurn - cost))
    : 0;
  const completedTechs = state.civilizations[civId]?.techState.completed;
  const queuedBehind = city.productionQueue.length - 1;
  const legendary = itemId.startsWith('legendary:');
  const carry = completes && !legendary
    ? resolveCompletionCarry(progress + productionPerTurn - cost, productionPerTurn, completedTechs)
    : { kept: 0, forfeited: 0, forfeitedGold: 0 };
  const outcome: ProductionOverflowOutcome = excess === 0 ? 'none' : legendary ? 'discarded' : 'carried';

  return {
    cityId,
    itemId,
    cost,
    progress,
    remaining,
    productionPerTurn,
    locked,
    turnsToComplete,
    finishesThisTurn,
    materials: {
      known: materialsProjection.known,
      funded: materialsProjection.funded,
      waiting,
      recipe: materialsProjection.recipe,
      rows: materialsProjection.rows,
      missingQuantity: materialsProjection.missing.reduce((total, row) => total + row.missing, 0),
      productionOnlyTurns,
    },
    rush: {
      available: quote.available,
      goldCost: quote.cost,
      reason: quote.reason,
      turnsSaved: turnsToComplete === null ? null : turnsToComplete - 1,
      redundant: quote.available && finishesThisTurn && !locked,
    },
    progressAtStake: progress,
    overflow: {
      excess,
      outcome,
      waitsForNextChoice: outcome === 'carried' && queuedBehind === 0,
      forfeited: carry.forfeited,
      forfeitedGold: carry.forfeitedGold,
    },
    isEstimate: true,
  };
}

export interface IdleProductionDecision {
  mode: 'gold' | 'science' | null;
  /** Conversion happens only when the queue is empty at the start of the turn. */
  convertsThisTurn: boolean;
  /** A mode is selected but a queue exists, so it does nothing until the queue empties. */
  dormant: boolean;
}

export function getIdleProductionDecision(state: GameState, civId: string, cityId: string): IdleProductionDecision | null {
  const city = state.cities[cityId];
  if (!city || city.owner !== civId) return null;
  const mode = city.idleProduction === 'gold' || city.idleProduction === 'science' ? city.idleProduction : null;
  const queued = city.productionQueue.length > 0;
  return { mode, convertsThisTurn: mode !== null && !queued, dormant: mode !== null && queued };
}
