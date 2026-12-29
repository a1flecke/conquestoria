// #1693 Grand Contests: a small real game (three major civilizations) for contest tests.
import type { WorkingState } from '@/core/working-state';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { ActiveGrandContest, GameEvents, GameState, GrandContestEntrant, GrandContestId } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';

/** Every tech up to era 8: unlocks both era-8 contests (Grand Exhibition and World Harvest Fair). */
export const ERA_8_TECHS = TECH_TREE.filter(t => t.era <= 8).map(t => t.id);
/** Era 8 without Refrigeration: unlocks the Grand Exhibition alone. */
export const EXHIBITION_ONLY_TECHS = ERA_8_TECHS.filter(id => id !== 'refrigeration');

export function createContestGame(seed = 'grand-contest-fixture'): WorkingState {
  const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 2, seed, gameTitle: 'Contest' });
  state.settings = { ...state.settings, grandContests: 'on' };
  state.grandContests = { active: {}, history: {}, awards: [], nextOpenAfterTurn: 0 };
  return state;
}

export function majorIds(state: GameState): string[] {
  return Object.keys(state.civilizations).sort();
}

export function setTechs(state: WorkingState, civId: string, completed: readonly string[]): void {
  state.civilizations[civId] = {
    ...state.civilizations[civId]!,
    techState: { ...state.civilizations[civId]!.techState, completed: [...completed] },
  };
}

export function setGold(state: WorkingState, civId: string, gold: number): void {
  state.civilizations[civId] = { ...state.civilizations[civId]!, gold };
}

export function giveCapital(state: WorkingState, civId: string, position = { q: 2, r: 2 }): string {
  const city = foundCity(civId, position, state.map, state.idCounters);
  state.cities = { ...state.cities, [city.id]: city };
  state.civilizations[civId] = { ...state.civilizations[civId]!, cities: [city.id, ...state.civilizations[civId]!.cities] };
  return city.id;
}

export function entrant(civId: string, wealth: number, donated: number, joinedTurn = 1): GrandContestEntrant {
  return { civId, wealth, donated, joinedTurn, lastDonationTurn: donated > 0 ? joinedTurn : null };
}

export function setActiveContest(
  state: WorkingState,
  contestId: GrandContestId,
  options: { edition?: number; closesAfterTurn: number; entrants?: GrandContestEntrant[] },
): ActiveGrandContest {
  const edition = options.edition ?? 1;
  const contest: ActiveGrandContest = {
    id: `${contestId}#${edition}`, contestId, edition, openedTurn: options.closesAfterTurn - 10,
    closesAfterTurn: options.closesAfterTurn,
    entrants: Object.fromEntries((options.entrants ?? []).map(e => [e.civId, e])),
    published: {},
  };
  state.grandContests = { ...state.grandContests!, active: { [contest.id]: contest } };
  return contest;
}

type ContestEventName = 'grand-contest:opened' | 'grand-contest:donated' | 'grand-contest:closing-soon' | 'grand-contest:closed';

export function recordContestEvents(bus: EventBus): Array<{ type: ContestEventName; payload: GameEvents[ContestEventName] }> {
  const seen: Array<{ type: ContestEventName; payload: GameEvents[ContestEventName] }> = [];
  const names: ContestEventName[] = ['grand-contest:opened', 'grand-contest:donated', 'grand-contest:closing-soon', 'grand-contest:closed'];
  for (const type of names) bus.on(type, payload => seen.push({ type, payload }));
  return seen;
}

/**
 * Puts `civId` at Economic Legacy stage 2 (one city, two foreign trade routes, net income 320), or stage 1 with a
 * single partner, so its Goals Hub shows the stage-3 treasury target.
 */
export function withEconomicStage(state: WorkingState, civId: string, partners: 1 | 2): GameState {
  const [rivalA, rivalB] = Object.keys(state.civilizations).filter(id => id !== civId);
  const city = foundCity(civId, { q: 2, r: 2 }, state.map, state.idCounters);
  state.cities = { ...state.cities, [city.id]: city };
  state.civilizations[civId] = { ...state.civilizations[civId]!, cities: [...state.civilizations[civId]!.cities, city.id] };
  state.marketplace = {
    ...(state.marketplace ?? { prices: {}, trends: {}, tradeRoutes: [] }),
    tradeRoutes: [
      { id: 'r1', fromCityId: city.id, toCityId: city.id, goldPerTrip: 30, turnsPerTrip: 3, foreignCivId: rivalA },
      { id: 'r2', fromCityId: city.id, toCityId: city.id, goldPerTrip: 30, turnsPerTrip: 3, foreignCivId: partners === 2 ? rivalB : rivalA },
    ],
  };
  state.economyStatusByCiv = {
    ...(state.economyStatusByCiv ?? {}),
    [civId]: {
      turn: state.turn, grossGoldIncome: 350, buildingMaintenance: 20, unitMaintenance: 10, netGoldPerTurn: 320,
      unpaidMaintenance: 0, strainLevel: 'none',
    },
  };
  return state;
}
