import { requireIndex } from '@/systems/record-entry';
import type { GameState, HexCoord, MinorCivState, Quest, QuestAction, QuestTarget, QuestType } from '@/core/types';
import { calculateCivEconomy } from './economy-system';
import { getCivAvailableResources } from './resource-acquisition-system';
import { RESOURCE_DEFINITIONS } from './resource-definitions';
import { estimateCityBuildOutput } from './city-work-system';
import { resolveCompletionCarry } from './city-turn';
import { getTrainableUnitsForCity, cityFollowsOwnFaith } from './city-system';
import {
  buildProductionCostContext,
  getContextualProductionCost,
  type ProductionCostContext,
} from '@/systems/production-cost-context';
import { resolveCivilizationEra } from './tech-definitions';
import type { CivilizationEra } from './era-types';
import { hasDiscoveredCity, hasDiscoveredMinorCiv } from './discovery-system';
import { getVisibility } from './fog-of-war';
import { mapDistance } from './hex-utils';
import { findPath } from './unit-pathfinding';
import { canEstablishRoute } from './trade-caravan-system';
import { isMinorCivAtWar } from './minor-civ-diplomacy';
import { areTaggedLandmassesConnected } from './landmass-tagger';
import {
  ERA_QUEST_TUNING,
  type QuestEra,
  type QuestObjectiveOption,
} from './quest-chain-definitions';

export interface QuestGenerationContext {
  state: GameState;
  minorCivId: string;
  majorCivId: string;
  currentTurn: number;
  duration?: number;
}

export interface QuestObjectiveHandler {
  createTarget(context: QuestGenerationContext, option: QuestObjectiveOption): QuestTarget | null;
  isFeasible(state: GameState, majorCivId: string, minorCivId: string, quest: Quest, remainingTurns: number): boolean;
  applyAction(state: GameState, minorCivId: string, quest: Quest, action: QuestAction): GameState | null;
  isComplete(quest: Quest): boolean;
  describe(state: GameState, playerId: string, quest: Quest): string;
}

function questEra(era: CivilizationEra): QuestEra {
  return Math.max(1, Math.min(4, era)) as QuestEra;
}

function roundUpToFive(value: number): number {
  return Math.ceil(value / 5) * 5;
}

export function canReachGoldRequirement(
  state: GameState,
  majorCivId: string,
  requiredGold: number,
  duration: number,
): boolean {
  const civ = state.civilizations[majorCivId];
  if (!civ) return false;
  const { netGoldPerTurn } = calculateCivEconomy(state, majorCivId);
  return civ.gold + Math.max(0, netGoldPerTurn) * duration >= requiredGold;
}

export function hasAccessibleLuxury(state: GameState, majorCivId: string): boolean {
  const luxuryIds = new Set(
    RESOURCE_DEFINITIONS.filter(definition => definition.type === 'luxury').map(definition => definition.id),
  );
  return [...getCivAvailableResources(state, majorCivId)].some(resource => luxuryIds.has(resource));
}

export function isQuestHostileOwner(state: GameState, majorCivId: string, ownerId: string): boolean {
  if (ownerId === majorCivId) return false;
  if (ownerId === 'barbarian' || ownerId === 'rebels' || ownerId === 'beasts') return true;
  if (ownerId.startsWith('mc-')) {
    return isMinorCivAtWar(state, majorCivId, ownerId);
  }
  return state.civilizations[majorCivId]?.diplomacy.atWarWith.includes(ownerId) ?? false;
}

function queueTurnsThroughCaravan(state: GameState, cityId: string, productionPerTurn: number): number {
  const city = state.cities[cityId];
  const civ = city ? state.civilizations[city.owner] : undefined;
  if (!city || !civ) return Number.POSITIVE_INFINITY;
  const productionCostContext = buildProductionCostContext(state, city.owner, cityId);
  // Herding Insight and Recovered Harnesses are single-use charges: `processCity`
  // spends one on the first qualifying unit and no other. Summing a whole queue
  // has to spend it once too, or a queue holding two Beast Handlers would project
  // a discount the city will only ever receive on one of them.
  const spentCharges: ProductionCostContext = {
    ...productionCostContext,
    herdingInsight: false,
    recoveredHarnesses: false,
  };
  let chargesAvailable = productionCostContext.herdingInsight || productionCostContext.recoveredHarnesses;

  const priceInQueue = (itemId: string): number => {
    const undiscounted = getContextualProductionCost(itemId, spentCharges);
    if (!chargesAvailable) return undiscounted;
    const discounted = getContextualProductionCost(itemId, productionCostContext);
    if (discounted < undiscounted) chargesAvailable = false;
    return discounted;
  };

  let turns = 0;
  let progress = city.productionProgress;
  for (let index = 0; index <= city.productionQueue.length; index++) {
    const itemId = city.productionQueue[index] ?? 'caravan';
    const cost = priceInQueue(itemId);
    const itemTurns = Math.max(1, Math.ceil((cost - progress) / productionPerTurn));
    turns += itemTurns;
    if (itemId === 'caravan') return turns;
    progress = itemId.startsWith('legendary:') ? 0 : resolveCompletionCarry(
      progress + itemTurns * productionPerTurn - cost, productionPerTurn, undefined,
    ).kept;
  }
  return turns;
}

export function estimateCaravanReadyTurns(state: GameState, majorCivId: string, cityId: string): number {
  const city = state.cities[cityId];
  const civ = state.civilizations[majorCivId];
  if (!city || city.owner !== majorCivId || !civ) return Number.POSITIVE_INFINITY;

  const availableResources = getCivAvailableResources(state, majorCivId);
  const trainable = getTrainableUnitsForCity(
    city,
    civ.techState.completed,
    state.map,
    civ.civType,
    availableResources,
    cityFollowsOwnFaith(state, city),
  ).some(unit => unit.type === 'caravan');
  const queued = city.productionQueue.includes('caravan');
  if (!trainable && !queued) return Number.POSITIVE_INFINITY;

  const productionPerTurn = Math.max(1, estimateCityBuildOutput(state, cityId));
  return queueTurnsThroughCaravan(state, cityId, productionPerTurn);
}

function hasRouteCapacity(state: GameState, cityId: string): boolean {
  const used = (state.marketplace?.tradeRoutes ?? []).filter(route => route.fromCityId === cityId).length;
  const buildings = state.cities[cityId]?.buildings ?? [];
  const capacity = Math.min(5, 1
    + Number(buildings.includes('caravanserai'))
    + Number(buildings.includes('marketplace'))
    + Number(buildings.includes('bank'))
    + Number(buildings.includes('stock_exchange')));
  return capacity > used;
}

function idleCaravanCanReachDestination(state: GameState, majorCivId: string, destinationId: string): boolean {
  return requireIndex(state.civilizations, majorCivId).units
    .map(unitId => state.units[unitId])
    .filter(unit => unit?.type === 'caravan' && !unit.committedToRouteId)
    .some(caravan => Boolean(caravan && canEstablishRoute(state, caravan, destinationId).ok));
}

export function canPursueMinorCivTradeRoute(
  state: GameState,
  majorCivId: string,
  minorCivId: string,
  duration: number,
): boolean {
  const civ = state.civilizations[majorCivId];
  const minorCiv = state.minorCivs[minorCivId];
  const destination = minorCiv ? state.cities[minorCiv.cityId] : undefined;
  if (!civ || !minorCiv || !destination || minorCiv.isDestroyed) return false;
  if (!civ.techState.completed.includes('trade-routes')) return false;
  if (!hasDiscoveredMinorCiv(state, majorCivId, minorCivId)) return false;
  if (isMinorCivAtWar(state, majorCivId, minorCivId)) return false;
  if ((minorCiv.diplomacy.relationships[majorCivId] ?? 0) < 0) return false;

  if (idleCaravanCanReachDestination(state, majorCivId, destination.id)) return true;

  for (const cityId of civ.cities) {
    const city = state.cities[cityId];
    if (!city || !hasRouteCapacity(state, cityId)) continue;
    const landmassConnection = areTaggedLandmassesConnected(state.map, city.position, destination.position);
    if (landmassConnection === false) continue;
    if (landmassConnection === undefined
      && !findPath(city.position, destination.position, state.map, 'land')) continue;
    if (estimateCaravanReadyTurns(state, majorCivId, cityId) + 1 <= duration) return true;
  }
  return false;
}

function eligibleHostileUnits(
  state: GameState,
  majorCivId: string,
  issuerPosition: HexCoord,
  radius: number,
) {
  const visibility = state.civilizations[majorCivId]?.visibility;
  if (!visibility) return [];
  return Object.values(state.units)
    .filter(unit => isQuestHostileOwner(state, majorCivId, unit.owner))
    .filter(unit => mapDistance(state.map, unit.position, issuerPosition) <= radius)
    .filter(unit => getVisibility(visibility, unit.position) === 'visible')
    .sort((left, right) => mapDistance(state.map, left.position, issuerPosition) - mapDistance(state.map, right.position, issuerPosition)
      || left.id.localeCompare(right.id));
}

function getIssuerContext(context: QuestGenerationContext) {
  const { state, minorCivId, majorCivId } = context;
  const minorCiv = state.minorCivs[minorCivId];
  const issuerCity = minorCiv ? state.cities[minorCiv.cityId] : undefined;
  if (!minorCiv || !issuerCity || minorCiv.isDestroyed || !state.civilizations?.[majorCivId]) return null;
  return { minorCiv, issuerCity, duration: context.duration ?? 20, tuning: ERA_QUEST_TUNING[questEra(resolveCivilizationEra(state.civilizations[majorCivId]?.techState?.completed ?? []))] };
}

/**
 * A copy of the state in which one major civilization's quest records with one city-state can be written without
 * touching the input (#1934). It copies exactly what a quest transition writes, so everything else is shared:
 *
 * - the state itself and `idCounters` (a new quest id, a reward unit's id);
 * - the major civilization (`gold`; `units`, `techState` are replaced, never mutated);
 * - the city-state and its quest records: `activeQuests`, `chainStatusByCiv`, `questCooldownUntilByCiv`,
 *   `lastNotifiedStatusByCiv` and `diplomacy.relationships`.
 *
 * A record the city-state does not have stays absent. Anything else a transition changes (a reward unit in `units`,
 * a quest's own fields) it replaces with a new object. A whole-state `structuredClone` here cost three copies of the
 * world for every AI gift that completed a quest. It lives here, not in a module of its own, so that it adds no new
 * importer of the `@/core/types` compatibility barrel.
 */
export function withWritableQuestRecords(state: GameState, majorCivId: string, minorCivId: string): GameState {
  const next: GameState = { ...state };
  if (state.idCounters) next.idCounters = { ...state.idCounters };
  const civ = state.civilizations[majorCivId];
  if (civ) next.civilizations = { ...state.civilizations, [majorCivId]: { ...civ } };
  const minorCiv = state.minorCivs[minorCivId];
  if (minorCiv) next.minorCivs = { ...state.minorCivs, [minorCivId]: writableQuestRecords(minorCiv) };
  return next;
}

function writableQuestRecords(minorCiv: MinorCivState): MinorCivState {
  const copy: MinorCivState = { ...minorCiv };
  if (minorCiv.activeQuests) copy.activeQuests = { ...minorCiv.activeQuests };
  if (minorCiv.chainStatusByCiv) copy.chainStatusByCiv = { ...minorCiv.chainStatusByCiv };
  if (minorCiv.questCooldownUntilByCiv) copy.questCooldownUntilByCiv = { ...minorCiv.questCooldownUntilByCiv };
  if (minorCiv.lastNotifiedStatusByCiv) copy.lastNotifiedStatusByCiv = { ...minorCiv.lastNotifiedStatusByCiv };
  if (minorCiv.diplomacy) {
    copy.diplomacy = { ...minorCiv.diplomacy };
    if (minorCiv.diplomacy.relationships) copy.diplomacy.relationships = { ...minorCiv.diplomacy.relationships };
  }
  return copy;
}

function applyProgress(
  state: GameState,
  minorCivId: string,
  actorCivId: string,
  goldCost: number = 0,
): GameState {
  const nextState = withWritableQuestRecords(state, actorCivId, minorCivId);
  if (goldCost > 0) requireIndex(nextState.civilizations, actorCivId).gold -= goldCost;
  const activeQuests = requireIndex(nextState.minorCivs, minorCivId).activeQuests;
  activeQuests[actorCivId] = { ...requireIndex(activeQuests, actorCivId), progress: requireIndex(activeQuests, actorCivId).progress + 1 };
  return nextState;
}

const destroyCampHandler: QuestObjectiveHandler = {
  createTarget(context, option) {
    if (option.type !== 'destroy_camp') return null;
    const issuer = getIssuerContext(context);
    if (!issuer) return null;
    const visibility = requireIndex(context.state.civilizations, context.majorCivId).visibility;
    const camp = Object.values(context.state.barbarianCamps)
      .filter(candidate => mapDistance(context.state.map, candidate.position, issuer.issuerCity.position) <= option.radius)
      .filter(candidate => getVisibility(visibility, candidate.position) === 'visible')
      .sort((left, right) => mapDistance(context.state.map, left.position, issuer.issuerCity.position) - mapDistance(context.state.map, right.position, issuer.issuerCity.position)
        || left.id.localeCompare(right.id))[0];
    return camp ? { type: 'destroy_camp', campId: camp.id, position: { ...camp.position } } : null;
  },
  isFeasible(state, majorCivId, _minorCivId, quest) {
    if (quest.target.type !== 'destroy_camp') return false;
    if (state.barbarianCamps[quest.target.campId]) return true;
    const visibility = state.civilizations[majorCivId]?.visibility;
    return !visibility || getVisibility(visibility, quest.target.position) !== 'visible';
  },
  applyAction(state, minorCivId, quest, action) {
    return quest.target.type === 'destroy_camp'
      && action.type === 'camp_destroyed'
      && action.campId === quest.target.campId
      ? applyProgress(state, minorCivId, action.actorCivId)
      : null;
  },
  isComplete: quest => quest.progress >= 1,
  describe: () => 'Destroy a nearby barbarian camp',
};

const giftGoldHandler: QuestObjectiveHandler = {
  createTarget(context, option) {
    if (option.type !== 'gift_gold') return null;
    const issuer = getIssuerContext(context);
    if (!issuer) return null;
    const amount = roundUpToFive(issuer.tuning.baseGold * option.goldMultiplier);
    return canReachGoldRequirement(context.state, context.majorCivId, amount, issuer.duration)
      ? { type: 'gift_gold', amount }
      : null;
  },
  isFeasible(state, majorCivId, _minorCivId, quest, remainingTurns) {
    return quest.target.type === 'gift_gold'
      && canReachGoldRequirement(state, majorCivId, quest.target.amount, remainingTurns);
  },
  applyAction(state, minorCivId, quest, action) {
    return quest.target.type === 'gift_gold'
      && action.type === 'gift_gold'
      && action.minorCivId === minorCivId
      && action.amount === quest.target.amount
      && (state.civilizations[action.actorCivId]?.gold ?? 0) >= quest.target.amount
      ? applyProgress(state, minorCivId, action.actorCivId, quest.target.amount)
      : null;
  },
  isComplete: quest => quest.progress >= 1,
  describe: (_state, _playerId, quest) => quest.target.type === 'gift_gold'
    ? `Gift ${quest.target.amount} gold`
    : 'Contribute gold',
};

const defeatUnitsHandler: QuestObjectiveHandler = {
  createTarget(context, option) {
    if (option.type !== 'defeat_units') return null;
    const issuer = getIssuerContext(context);
    if (!issuer) return null;
    const eligible = eligibleHostileUnits(context.state, context.majorCivId, issuer.issuerCity.position, option.radius);
    if (eligible.length === 0) return null;
    return {
      type: 'defeat_units',
      count: Math.min(option.fixedCount ?? issuer.tuning.militaryCount, eligible.length),
      nearPosition: { ...issuer.issuerCity.position },
      radius: option.radius,
      cityId: issuer.issuerCity.id,
    };
  },
  isFeasible: (_state, _majorCivId, _minorCivId, quest) => quest.target.type === 'defeat_units',
  applyAction(state, minorCivId, quest, action) {
    return quest.target.type === 'defeat_units'
      && action.type === 'unit_defeated'
      && isQuestHostileOwner(state, action.actorCivId, action.defeatedOwnerId)
      && mapDistance(state.map, action.position, quest.target.nearPosition) <= quest.target.radius
      ? applyProgress(state, minorCivId, action.actorCivId)
      : null;
  },
  isComplete: quest => quest.target.type === 'defeat_units' && quest.progress >= quest.target.count,
  describe(state, playerId, quest) {
    if (quest.target.type !== 'defeat_units') return 'Defeat nearby hostile units';
    const cityId = quest.cityId ?? quest.target.cityId;
    if (cityId && hasDiscoveredCity(state, playerId, cityId)) {
      return `Clear ${quest.target.count} units from ${state.cities[cityId]?.name ?? 'the target city'}`;
    }
    return `Clear ${quest.target.count} units near a foreign city`;
  },
};

const tradeRouteHandler: QuestObjectiveHandler = {
  createTarget(context, option) {
    if (option.type !== 'trade_route') return null;
    const issuer = getIssuerContext(context);
    if (!issuer) return null;
    return canPursueMinorCivTradeRoute(context.state, context.majorCivId, context.minorCivId, issuer.duration)
      ? { type: 'trade_route', minorCivId: context.minorCivId }
      : null;
  },
  isFeasible(state, majorCivId, minorCivId, quest, remainingTurns) {
    return quest.target.type === 'trade_route'
      && canPursueMinorCivTradeRoute(state, majorCivId, minorCivId, remainingTurns);
  },
  applyAction(state, minorCivId, quest, action) {
    return quest.target.type === 'trade_route'
      && action.type === 'trade_route_created'
      && state.cities[action.fromCityId]?.owner === action.actorCivId
      && state.minorCivs[minorCivId]?.cityId === action.toCityId
      ? applyProgress(state, minorCivId, action.actorCivId)
      : null;
  },
  isComplete: quest => quest.progress >= 1,
  describe(state, playerId, quest) {
    return quest.target.type === 'trade_route' && hasDiscoveredMinorCiv(state, playerId, quest.target.minorCivId)
      ? 'Establish a trade route to this city-state'
      : 'Establish a trade route to a discovered city-state';
  },
};

const sponsorFestivalHandler: QuestObjectiveHandler = {
  createTarget(context, option) {
    if (option.type !== 'sponsor_festival') return null;
    const issuer = getIssuerContext(context);
    if (!issuer) return null;
    return hasAccessibleLuxury(context.state, context.majorCivId)
      && canReachGoldRequirement(context.state, context.majorCivId, issuer.tuning.festivalGold, issuer.duration)
      ? { type: 'sponsor_festival', amount: issuer.tuning.festivalGold, requiresLuxury: true }
      : null;
  },
  isFeasible(state, majorCivId, _minorCivId, quest, remainingTurns) {
    return quest.target.type === 'sponsor_festival'
      && hasAccessibleLuxury(state, majorCivId)
      && canReachGoldRequirement(state, majorCivId, quest.target.amount, remainingTurns);
  },
  applyAction(state, minorCivId, quest, action) {
    return quest.target.type === 'sponsor_festival'
      && action.type === 'sponsor_festival'
      && action.minorCivId === minorCivId
      && (state.civilizations[action.actorCivId]?.gold ?? 0) >= quest.target.amount
      && hasAccessibleLuxury(state, action.actorCivId)
      ? applyProgress(state, minorCivId, action.actorCivId, quest.target.amount)
      : null;
  },
  isComplete: quest => quest.progress >= 1,
  describe: (_state, _playerId, quest) => quest.target.type === 'sponsor_festival'
    ? `Sponsor a cultural festival for ${quest.target.amount} gold using a luxury resource`
    : 'Sponsor a cultural festival',
};

export const QUEST_OBJECTIVE_HANDLERS = {
  destroy_camp: destroyCampHandler,
  gift_gold: giftGoldHandler,
  defeat_units: defeatUnitsHandler,
  trade_route: tradeRouteHandler,
  sponsor_festival: sponsorFestivalHandler,
} satisfies Record<QuestType, QuestObjectiveHandler>;

export function createQuestTarget(
  context: QuestGenerationContext,
  option: QuestObjectiveOption,
): QuestTarget | null {
  return QUEST_OBJECTIVE_HANDLERS[option.type].createTarget(context, option);
}

export function isQuestTargetFeasible(
  state: GameState,
  majorCivId: string,
  minorCivId: string,
  quest: Quest,
  remainingTurns: number,
): boolean {
  return QUEST_OBJECTIVE_HANDLERS[quest.type].isFeasible(state, majorCivId, minorCivId, quest, remainingTurns);
}

export function applyQuestObjectiveAction(
  state: GameState,
  minorCivId: string,
  quest: Quest,
  action: QuestAction,
): GameState | null {
  return QUEST_OBJECTIVE_HANDLERS[quest.type].applyAction(state, minorCivId, quest, action);
}

export function isQuestObjectiveComplete(quest: Quest): boolean {
  return QUEST_OBJECTIVE_HANDLERS[quest.type].isComplete(quest);
}

export function describeQuestObjectiveForPlayer(state: GameState, playerId: string, quest: Quest): string {
  return QUEST_OBJECTIVE_HANDLERS[quest.type].describe(state, playerId, quest);
}
