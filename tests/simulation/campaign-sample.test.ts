import { workingStateOf } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState } from '@/core/types';
import { foundCityInState } from '@/systems/city-founding-system';
import { buildCampaignRoundSample, emptyCivCounters } from './campaign-sample';

function sampleFor(state: GameState, civId: string) {
  const counters = new Map([[civId, { ...emptyCivCounters(), attacksMade: 4, attacksLost: 1 }]]);
  const sample = buildCampaignRoundSample(0, state, 0, 0, counters);
  return sample.civs.find(civ => civ.civId === civId)!;
}

function unitOfType(state: GameState, civId: string, type: string) {
  return state.civilizations[civId]!.units.map(id => state.units[id]!).find(unit => unit.type === type)!;
}

describe('campaign sample: AI Quality Scorecard fields (#1934)', () => {
  it('lists city-founding units by id before the settler founds, and none after', () => {
    const state = createNewGame(undefined, 'scorecard-sample-settler', 'small');
    const settler = unitOfType(state, 'player', 'settler');
    expect(sampleFor(state, 'player').settlerUnitIds).toEqual([settler.id]);

    const founded = foundCityInState(state, settler.id, new EventBus()).state;
    expect(sampleFor(founded, 'player').settlerUnitIds).toEqual([]);
  });

  it('marks a city undefended once its only land combat unit leaves the tile', () => {
    const start = createNewGame(undefined, 'scorecard-sample-defense', 'small');
    const settler = unitOfType(start, 'player', 'settler');
    const { state, cityId } = foundCityInState(start, settler.id, new EventBus());
    const city = state.cities[cityId]!;
    const warrior = unitOfType(state, 'player', 'warrior');

    const garrisoned = workingStateOf(state);
    garrisoned.units[warrior.id] = { ...warrior, position: { ...city.position } };
    expect(sampleFor(garrisoned, 'player').undefendedCityIds).toEqual([]);

    const away = workingStateOf(state);
    away.units[warrior.id] = { ...warrior, position: { q: city.position.q + 1, r: city.position.r } };
    expect(sampleFor(away, 'player').undefendedCityIds).toEqual([cityId]);
  });

  it('carries the cumulative attack counters through to the sample', () => {
    const state = createNewGame(undefined, 'scorecard-sample-attacks', 'small');
    expect(sampleFor(state, 'player')).toMatchObject({ attacksMade: 4, attacksLost: 1 });
  });
});
