import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { getIdleCityIds } from '@/domain/cities/idle-cities.queries';
import { needsResearchChoice } from '@/domain/cities/research-queue.queries';
import { owned } from '../helpers/owned-state';

describe('end-turn gating', () => {
  it('detects when the player has no active research but valid options exist', () => {
    const state = createNewGame(undefined, 'end-turn-gating-seed', 'small');
    const playerId = state.currentPlayer;
    // #1692: research only accrues from cities, so nothing is asked before the first one exists.
    expect(needsResearchChoice(state, playerId)).toBe(false);

    const settlerId = fixtureValue(state.civilizations[playerId]).units.find(unitId => state.units[unitId]?.type === 'settler')!;
    const city = foundCity(playerId, fixtureValue(state.units[settlerId]).position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, playerId).cities.push(city.id);
    expect(needsResearchChoice(state, playerId)).toBe(true);
  });

  it('still reports blockers after only one of multiple idle choices is resolved', () => {
    const state = createNewGame(undefined, 'end-turn-multi-blocker-seed', 'small');
    const playerId = state.currentPlayer;
    const settlerId = fixtureValue(state.civilizations[playerId]).units.find(unitId => state.units[unitId]?.type === 'settler');
    expect(settlerId).toBeDefined();
    const basePosition = fixtureValue(state.units[settlerId!]).position;

    const firstCity = foundCity(playerId, basePosition, state.map, state.idCounters);
    const secondCity = foundCity(playerId, { q: basePosition.q + 2, r: basePosition.r }, state.map, state.idCounters);
    state.cities[firstCity.id] = firstCity;
    state.cities[secondCity.id] = secondCity;
    owned(state.civilizations, playerId).cities.push(firstCity.id, secondCity.id);

    expect(getIdleCityIds(state, playerId)).toHaveLength(2);
    expect(needsResearchChoice(state, playerId)).toBe(true);

    owned(owned(state.civilizations, playerId), 'techState').currentResearch = 'fire';

    expect(getIdleCityIds(state, playerId)).toHaveLength(2);
    expect(needsResearchChoice(state, playerId)).toBe(false);
  });
});
