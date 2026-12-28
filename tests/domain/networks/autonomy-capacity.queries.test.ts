import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { getAutonomyCapacity, getAutonomyLoad } from '@/domain/networks/autonomy-capacity.queries';
import { owned, ownedAutonomy } from '../../helpers/owned-state';

describe('autonomy capacity', () => {
  it('is unavailable before the first Era 13 technology and grants base Capacity 2 after activation', () => {
    const state = createNewGame('rome', 'autonomy-capacity', 'small');

    expect(getAutonomyCapacity(state, 'player')).toEqual({ unrestricted: 0, restricted: {} });
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['quantum-computing'];
    expect(getAutonomyCapacity(state, 'player')).toEqual({ unrestricted: 2, restricted: {} });
    expect(getAutonomyLoad(state, 'player')).toEqual({ total: 0, unrestricted: 0, byCategory: {} });
  });

  it('caps precursor Capacity and applies diminishing Network Operations Centers', () => {
    const state = createNewGame('rome', 'autonomy-capacity-sources', 'small');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['quantum-computing', 'quantum-networking'];
    const playerCities = Object.values(state.cities).filter(city => city.owner === 'player');
    const sourceCities = Array.from({ length: 5 }, (_, index) => ({
      ...playerCities[0]!,
      id: `network-city-${index}`,
      owner: 'player',
      buildings: index < 4
        ? ['data_center', 'network_operations_center']
        : ['network_operations_center'],
    }));
    state.cities = Object.fromEntries(sourceCities.map(city => [city.id, city]));
    owned(state.civilizations, 'player').cities = sourceCities.map(city => city.id);

    expect(getAutonomyCapacity(state, 'player')).toEqual({ unrestricted: 14, restricted: {} });
  });

  it('adds General-Purpose AI Capacity and only grants Digital Personhood Capacity while integrated', () => {
    const state = createNewGame('rome', 'autonomy-era13-capacity', 'small');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['quantum-computing', 'general-purpose-ai', 'digital-personhood'];
    ownedAutonomy(state, 'player').posture = 'safeguarded';

    expect(getAutonomyCapacity(state, 'player')).toEqual({ unrestricted: 4, restricted: {} });

    ownedAutonomy(state, 'player').posture = 'integrated';
    expect(getAutonomyCapacity(state, 'player')).toEqual({ unrestricted: 5, restricted: {} });
  });

  it('uses definition Load rather than plan count and ignores completed plans', () => {
    const state = createNewGame('rome', 'autonomy-load', 'small');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['quantum-computing'];
    ownedAutonomy(state, 'player').plans = {
      fabrication: { id: 'fabrication', ownerCivId: 'player', definitionId: 'fabrication-sprint', source: { kind: 'city', cityId: 'city-1' }, target: { kind: 'city', cityId: 'city-1' }, status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null },
      exploit: { id: 'exploit', ownerCivId: 'player', definitionId: 'exploit', sourceUnitId: 'unit-1', target: { kind: 'city', cityId: 'city-2' }, status: 'completed', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null },
    };

    expect(getAutonomyLoad(state, 'player')).toEqual({ total: 2, unrestricted: 2, byCategory: { infrastructure: 2 } });
  });

  it('counts Survey Grid at one Load plus each linked unit and adds temporary Surge Load', () => {
    const state = createNewGame('rome', 'autonomy-variable-load', 'small');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['quantum-computing'];
    ownedAutonomy(state, 'player').plans = {
      survey: { id: 'survey', ownerCivId: 'player', definitionId: 'survey-grid', source: { kind: 'city', cityId: 'city-1' }, target: { kind: 'city', cityId: 'city-1' }, linkedUnitIds: ['unit-1', 'unit-2'], status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null },
      fabrication: { id: 'fabrication', ownerCivId: 'player', definitionId: 'fabrication-sprint', source: { kind: 'city', cityId: 'city-1' }, target: { kind: 'city', cityId: 'city-1' }, surgeResolutionTurn: state.turn, status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null },
    };

    expect(getAutonomyLoad(state, 'player')).toMatchObject({ total: 7, unrestricted: 7, byCategory: { infrastructure: 7 } });
  });

  it('returns zero autonomy load for an eliminated civilization', () => {
    const state = createNewGame('rome', 'autonomy-load-elim', 'small');
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['quantum-computing'];
    ownedAutonomy(state, 'player').plans = {
      fabrication: { id: 'fabrication', ownerCivId: 'player', definitionId: 'fabrication-sprint', source: { kind: 'city', cityId: 'city-1' }, target: { kind: 'city', cityId: 'city-1' }, status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null },
    };
    owned(state.civilizations, 'player').isEliminated = true;
    expect(getAutonomyLoad(state, 'player')).toEqual({ total: 0, unrestricted: 0, byCategory: {} });
  });
});
