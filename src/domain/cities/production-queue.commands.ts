import type { GameState } from '@/core/types';
import { withCity } from '@/domain/civs';
import {
  advanceCityMaterialRevision,
  beginCityMaterialOccurrence,
  BUILDINGS,
  TRAINABLE_UNITS,
} from '@/domain/production';
import type { Result } from '@/kernel/result';
import type { City } from './city.types';
import {
  consequenceOfNextQueue,
  type EnqueueDenialReason,
  getQueueRemoveConsequence,
  MAX_CITY_QUEUE_ITEMS,
  type QueueCommandDenialReason,
} from './production-queue.queries';
import { moveQueuedId, removeQueuedId } from './queue-order.queries';
import { getQueueableProductionForCity } from './queueable-production.queries';

export type EnqueueResult = Result<{ state: GameState }, EnqueueDenialReason, { state: GameState }>;

/**
 * Appends `itemId` to a city's production queue, after re-running the eligibility the Build tab is built from (#1220).
 *
 * `ok: false` returns the input state untouched with a typed reason (`ENQUEUE_DENIAL_MESSAGES`). The player's
 * panel, the idle-city required choice and the AI's idle-city fill all call this, so an item the list withholds
 * cannot be queued by a caller that forgot to filter. `processCity`'s dequeue stays as the backstop for state that
 * changes while an item waits.
 */
export function enqueueCityProduction(state: GameState, cityId: string, itemId: string): EnqueueResult {
  const refuse = (reason: EnqueueDenialReason): EnqueueResult => ({ ok: false, state, reason });
  const city = state.cities[cityId];
  const owner = city ? state.civilizations[city.owner] : undefined;
  if (!city || !owner || owner.isEliminated) return refuse('city-not-found');
  // Legendary wonders enter a queue only through `startLegendaryWonderBuild`, which runs the wonder system's own
  // eligibility; a bare `legendary:` string has none.
  if (itemId.startsWith('legendary:')) return refuse('legendary-wonder');

  const building = BUILDINGS[itemId];
  // #545: a consumedOnCompletion building (e.g. warhead) never persists into city.buildings on completion, so it's
  // repeatable like a unit -- the dedup rule exists to stop double-queuing a genuinely one-time building.
  if (building && !building.consumedOnCompletion && city.productionQueue.includes(itemId)) return refuse('duplicate');

  const queueable = getQueueableProductionForCity(state, cityId);
  if (!queueable) return refuse('city-not-found');
  const known = Boolean(building) || TRAINABLE_UNITS.some(unit => unit.type === itemId);
  if (!known) return refuse('unknown-item');
  const offered = building
    ? queueable.buildings.some(candidate => candidate.id === itemId)
    : queueable.units.some(unit => unit.type === itemId);
  if (!offered) return refuse('not-available');

  if (city.productionQueue.length >= MAX_CITY_QUEUE_ITEMS) return refuse('queue-full');

  // #1506 MR09: a legally plannable item always enqueues. Funding is attempted only when this item
  // becomes the active occurrence; a refusal is the `Waiting for materials` projection, never an
  // enqueue denial. A successful edit advances the revision even when it only appends to the tail.
  const becomesActive = city.productionQueue.length === 0;
  let next: GameState = withCity(state, { ...city, productionQueue: [...city.productionQueue, itemId] });
  next = advanceCityMaterialRevision(next, cityId);
  if (becomesActive) next = beginCityMaterialOccurrence(next, cityId);
  return { ok: true, state: next };
}

export function reorderCityProduction(city: City, fromIndex: number, toIndex: number): City {
  const productionQueue = moveQueuedId(city.productionQueue, fromIndex, toIndex);
  const { changesActiveItem } = consequenceOfNextQueue(city, productionQueue);

  return {
    ...city,
    productionQueue,
    productionProgress: changesActiveItem ? 0 : city.productionProgress,
  };
}

export function removeCityProductionItem(city: City, index: number): City {
  const { changesActiveItem } = getQueueRemoveConsequence(city, index);
  return {
    ...city,
    productionQueue: removeQueuedId(city.productionQueue, index),
    productionProgress: changesActiveItem ? 0 : city.productionProgress,
  };
}

export type QueueCommandResult = Result<{ state: GameState }, QueueCommandDenialReason, { state: GameState }>;

function queueCommandContext(
  state: GameState,
  cityId: string,
  expectedRevision: number,
): { city: City; materialsRevision: number } | QueueCommandDenialReason {
  const city = state.cities[cityId];
  const owner = city ? state.civilizations[city.owner] : undefined;
  if (!city || !owner || owner.isEliminated) return 'city-not-found';
  const materialsRevision = city.productionMaterials?.queueRevision ?? 0;
  if (expectedRevision !== materialsRevision) return 'stale-revision';
  return { city, materialsRevision };
}

/**
 * #1506 MR09 — state-aware reorder. A stale revision or an out-of-range index is a typed no-op (it
 * never advances the revision or clears progress). A move that changes the head releases the old
 * occurrence, advances the occurrence token and funds the new head; a tail-only move keeps the
 * existing commitment and reservation ids.
 */
export function reorderCityProductionCommand(
  state: GameState,
  cityId: string,
  fromIndex: number,
  toIndex: number,
  expectedRevision: number,
): QueueCommandResult {
  const context = queueCommandContext(state, cityId, expectedRevision);
  if (typeof context === 'string') return { ok: false, state, reason: context };
  const { city } = context;
  const length = city.productionQueue.length;
  if (fromIndex < 0 || toIndex < 0 || fromIndex >= length || toIndex >= length) {
    return { ok: false, state, reason: 'invalid-index' };
  }
  if (fromIndex === toIndex) return { ok: true, state };

  const headTransition = fromIndex === 0 || toIndex === 0;
  let next: GameState = withCity(state, reorderCityProduction(city, fromIndex, toIndex));
  next = advanceCityMaterialRevision(next, cityId);
  if (headTransition) next = beginCityMaterialOccurrence(next, cityId);
  return { ok: true, state: next };
}

/** #1506 MR09 — state-aware remove, with the same revision and head-transition rules as reorder. */
export function removeCityProductionCommand(
  state: GameState,
  cityId: string,
  index: number,
  expectedRevision: number,
): QueueCommandResult {
  const context = queueCommandContext(state, cityId, expectedRevision);
  if (typeof context === 'string') return { ok: false, state, reason: context };
  const { city } = context;
  if (index < 0 || index >= city.productionQueue.length) {
    return { ok: false, state, reason: 'invalid-index' };
  }

  const headTransition = index === 0;
  let next: GameState = withCity(state, removeCityProductionItem(city, index));
  next = advanceCityMaterialRevision(next, cityId);
  if (headTransition) next = beginCityMaterialOccurrence(next, cityId);
  return { ok: true, state: next };
}

export function setIdleProduction(city: City, mode: 'gold' | 'science' | null): City {
  return { ...city, idleProduction: mode };
}
