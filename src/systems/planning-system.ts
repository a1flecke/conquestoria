import type { City, GameState, TechState } from '@/core/types';
import { BUILDINGS, TRAINABLE_UNITS, getAvailableBuildings, getTrainableUnitsForCiv } from '@/systems/city-system';
import { getQueueableProductionForCity } from '@/systems/city-production-eligibility';
import { estimateCityBuildOutput } from '@/systems/city-work-system';
import { getAvailableTechs, sanitizeResearchQueue, startResearch } from '@/systems/tech-system';
import { resolveBuildingPacingBand, resolveUnitPacingBand } from '@/systems/pacing-model';
import { buildProductionCostContext, getContextualProductionCost } from '@/systems/production-cost-context';
import { canMoveQueuedResearch, getQueueableResearchIds } from '@/systems/tech-progression';
import { getReservedNationalProjectKeys } from '@/systems/national-project-system';
import { getCivAvailableResources } from '@/systems/resource-acquisition-system';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import { getArsenalStatus } from '@/systems/strategic-arsenal-system';
import { getCapitalCityId } from '@/systems/capital-system';
import { advanceCityMaterialRevision, beginCityMaterialOccurrence } from './city-production-materials';
import { evaluateMaterialFunding, getMaterialRecipe } from './resource-material-costs';
import { getCivMaterialLedger } from './resource-material-state';

export const MAX_CITY_QUEUE_ITEMS = 4;
const MAX_RESEARCH_QUEUE_ITEMS = 3;

/** Why a production enqueue did nothing. Copy never names another civilization. */
export type EnqueueDenialReason =
  | 'city-not-found'
  | 'legendary-wonder'
  | 'unknown-item'
  | 'duplicate'
  | 'not-available'
  | 'queue-full';

export const ENQUEUE_DENIAL_MESSAGES: Record<EnqueueDenialReason, string> = {
  'city-not-found': 'That city is no longer available.',
  'legendary-wonder': 'Legendary wonders are started from the wonders panel.',
  'unknown-item': 'That cannot be built.',
  'duplicate': 'That is already in the queue.',
  'not-available': 'That cannot be built here right now.',
  'queue-full': 'Queue limit reached.',
};

export type EnqueueResult =
  | { ok: true; state: GameState }
  | { ok: false; state: GameState; reason: EnqueueDenialReason };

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
  let next: GameState = {
    ...state,
    cities: {
      ...state.cities,
      [cityId]: { ...city, productionQueue: [...city.productionQueue, itemId] },
    },
  };
  next = advanceCityMaterialRevision(next, cityId);
  if (becomesActive) next = beginCityMaterialOccurrence(next, cityId);
  return { ok: true, state: next };
}

export function moveQueuedId<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex < 0
    || toIndex < 0
    || fromIndex >= items.length
    || toIndex >= items.length
    || fromIndex === toIndex
  ) {
    return [...items];
  }

  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) {
    return [...items];
  }
  next.splice(toIndex, 0, moved);
  return next;
}

/**
 * What a queue edit does to the production already stored on the city. The rule is single and old: stored production
 * belongs to the ACTIVE item, so anything that changes which item is first resets it to 0. `reorderCityProduction` and
 * `removeCityProductionItem` apply it and the player-facing preview (`getQueueMoveConsequence` /
 * `getQueueRemoveConsequence`) reads the same function, so a warning cannot promise a different loss than the command
 * delivers. (`startLegendaryWonderBuild` is the one head-replacing command that carries the stored production onto the
 * wonder instead of discarding it.)
 */
export interface QueueChangeConsequence {
  changesActiveItem: boolean;
  /** Stored production that would be erased by the edit; 0 when the active item is unchanged. */
  progressLost: number;
}

function consequenceOfNextQueue(city: City, nextQueue: readonly string[]): QueueChangeConsequence {
  const changesActiveItem = nextQueue[0] !== city.productionQueue[0];
  return { changesActiveItem, progressLost: changesActiveItem ? city.productionProgress : 0 };
}

export function getQueueMoveConsequence(city: City, fromIndex: number, toIndex: number): QueueChangeConsequence {
  return consequenceOfNextQueue(city, moveQueuedId(city.productionQueue, fromIndex, toIndex));
}

export function getQueueRemoveConsequence(city: City, index: number): QueueChangeConsequence {
  if (index < 0 || index >= city.productionQueue.length) return { changesActiveItem: false, progressLost: 0 };
  // Removing the head always changes the active item, even when an identical id sits behind it.
  return index === 0
    ? { changesActiveItem: true, progressLost: city.productionProgress }
    : { changesActiveItem: false, progressLost: 0 };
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

export function removeQueuedId<T>(items: readonly T[], index: number): T[] {
  return items.filter((_, currentIndex) => currentIndex !== index);
}

/** Why a state-aware queue edit did nothing. A denial never mutates state. */
export type QueueCommandDenialReason = 'city-not-found' | 'invalid-index' | 'stale-revision';

export const QUEUE_COMMAND_DENIAL_MESSAGES: Record<QueueCommandDenialReason, string> = {
  'city-not-found': 'That city is no longer available.',
  'invalid-index': 'That queue item is no longer there.',
  'stale-revision': 'The build queue changed. Try again.',
};

export type QueueCommandResult =
  | { ok: true; state: GameState }
  | { ok: false; state: GameState; reason: QueueCommandDenialReason };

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
  let next: GameState = {
    ...state,
    cities: { ...state.cities, [cityId]: reorderCityProduction(city, fromIndex, toIndex) },
  };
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
  let next: GameState = {
    ...state,
    cities: { ...state.cities, [cityId]: removeCityProductionItem(city, index) },
  };
  next = advanceCityMaterialRevision(next, cityId);
  if (headTransition) next = beginCityMaterialOccurrence(next, cityId);
  return { ok: true, state: next };
}

export function enqueueResearch(state: TechState, techId: string): TechState {
  if (state.completed.includes(techId) || state.currentResearch === techId || state.researchQueue.includes(techId)) {
    return state;
  }

  if (!getQueueableResearchIds(state).has(techId)) {
    return state;
  }

  if (!state.currentResearch) {
    return startResearch(state, techId);
  }

  if (state.researchQueue.length >= MAX_RESEARCH_QUEUE_ITEMS) {
    throw new Error('Queue limit reached');
  }

  return {
    ...state,
    researchQueue: [...state.researchQueue, techId],
  };
}

export function moveQueuedResearch(state: TechState, fromIndex: number, toIndex: number): TechState {
  if (!canMoveQueuedResearch(state, fromIndex, toIndex)) return state;
  return {
    ...state,
    researchQueue: moveQueuedId(state.researchQueue, fromIndex, toIndex),
  };
}

export function removeQueuedResearch(state: TechState, index: number): TechState {
  if (index < 0 || index >= state.researchQueue.length) return state;
  const reduced = removeQueuedId(state.researchQueue, index);
  return {
    ...state,
    researchQueue: sanitizeResearchQueue(state.completed, state.currentResearch, reduced),
  };
}

export function activateNextQueuedResearch(state: TechState): TechState {
  if (state.currentResearch) return state;
  const normalized = sanitizeResearchQueue(state.completed, null, state.researchQueue);

  const [currentResearch, ...researchQueue] = normalized;
  if (!currentResearch) {
    return state.researchQueue.length === 0
      ? state
      : { ...state, researchQueue: [] };
  }
  return {
    ...startResearch(state, currentResearch),
    researchQueue,
  };
}

export function getIdleCityIds(state: GameState, civId: string): string[] {
  const civ = state.civilizations[civId];
  if (!civ) {
    return [];
  }

  const completedTechs = civ.techState.completed ?? [];
  const civEra = resolveCivilizationEra(completedTechs);
  const reservedNationalProjects = getReservedNationalProjectKeys(state, civId);
  const availableResources = getCivAvailableResources(state, civId);
  const arsenalStatus = getArsenalStatus(state, civId);
  return Object.values(state.cities)
    .filter(city => city.owner === civId)
    .filter(city => city.productionQueue.length === 0)
    .filter(city => !city.idleProduction)
    .filter(city => {
      const buildableBuildings = !!state.map && getAvailableBuildings(
        city,
        completedTechs,
        state.map,
        availableResources,
        civEra,
        reservedNationalProjects,
        civId,
        arsenalStatus,
        getCapitalCityId(state, civId),
      ).length > 0;
      const buildableUnits = getTrainableUnitsForCiv(completedTechs, civ.civType, availableResources).length > 0;
      return buildableBuildings || buildableUnits;
    })
    .map(city => city.id);
}

export function needsResearchChoice(state: GameState, civId: string): boolean {
  const civ = state.civilizations[civId];
  if (!civ) {
    return false;
  }
  if (civ.techState.currentResearch) {
    return false;
  }
  // Research only accrues from cities, so a civilization that has not founded one yet has nothing
  // to decide (#1692): asking on turn 1 put a full-screen prompt over the map with invented estimates.
  if (!civ.cities.some(cityId => state.cities[cityId]?.owner === civId)) {
    return false;
  }
  return getAvailableTechs(civ.techState).length > 0;
}

export function getRecommendedIdleCityChoice(
  state: GameState,
  civId: string,
  cityId: string,
): { itemId: string; label: string; cost: number; turns: number; fundableNow: boolean } | null {
  const civ = state.civilizations[civId];
  const city = state.cities[cityId];
  if (!civ || !city) {
    return null;
  }

  const ledger = getCivMaterialLedger(state, civId);
  const fundableNow = (itemId: string): boolean => {
    const lookup = getMaterialRecipe(itemId);
    if (!lookup.known) return false;
    if (lookup.recipe.rows.length === 0) return true;
    return evaluateMaterialFunding(ledger, lookup.recipe).funded;
  };

  // #1220: the recommendation draws from the very list `enqueueCityProduction` validates against, so it can
  // never recommend something (a coastal unit for an inland city, an unreachable missionary) the queue refuses.
  const queueable = getQueueableProductionForCity(state, cityId) ?? { buildings: [], units: [] };
  const productionCostContext = buildProductionCostContext(state, civId, cityId);
  const productionPerTurn = Math.max(1, estimateCityBuildOutput(state, cityId));
  const carried = city.productionQueue.length === 0 ? city.productionProgress : 0;
  const turnsToBuild = (cost: number) => Math.max(1, Math.ceil((cost - carried) / productionPerTurn));
  const candidates = [
    ...queueable.buildings.map(building => {
      const cost = getContextualProductionCost(building.id, productionCostContext);
      return {
        itemId: building.id,
        label: building.name,
        cost,
        turns: turnsToBuild(cost),
        priority: resolveBuildingPacingBand(building) === 'starter' ? 0 : 1,
        fundableNow: fundableNow(building.id),
      };
    }),
    ...queueable.units
      .map(unit => {
        const cost = getContextualProductionCost(unit.type, productionCostContext);
        return {
          itemId: unit.type,
          label: unit.name,
          cost,
          turns: turnsToBuild(cost),
          priority: resolveUnitPacingBand(unit) === 'starter' ? 0 : 1,
          fundableNow: fundableNow(unit.type),
        };
      }),
  ];

  // #1506 MR09 task 10: a fundable item is an immediate solution; an unfundable one is only ever
  // offered as an explicit "plan and wait" so an idle-production warning never promises a build the
  // city cannot pay for.
  // Prefer something the civilization does not have yet (#1692): sorting by time alone offered the
  // cheapest unit again the moment the first one was built, indefinitely.
  const ownedByType = new Map<string, number>();
  for (const unitId of civ.units) {
    const type = state.units[unitId]?.type;
    if (type) ownedByType.set(type, (ownedByType.get(type) ?? 0) + 1);
  }
  const owned = (itemId: string): number => ownedByType.get(itemId) ?? 0;

  const best = candidates
    .sort((left, right) =>
      Number(right.fundableNow) - Number(left.fundableNow)
      || owned(left.itemId) - owned(right.itemId)
      || left.turns - right.turns
      || left.cost - right.cost
      || left.priority - right.priority)[0];

  if (!best) {
    return null;
  }

  return {
    itemId: best.itemId,
    label: best.fundableNow ? best.label : `${best.label} (plan and wait)`,
    cost: best.cost,
    turns: best.turns,
    fundableNow: best.fundableNow,
  };
}

export function setIdleProduction(city: City, mode: 'gold' | 'science' | null): City {
  return { ...city, idleProduction: mode };
}
