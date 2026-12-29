import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { City, Unit } from '@/core/types';
import { assignNetworkIntentsForAI } from '@/engine/ai/ai-network-intents';

function city(id: string, owner: string, q: number): City {
  return {
    id, name: id, owner, position: { q, r: 0 }, population: 2, food: 0, foodNeeded: 10,
    buildings: [], productionQueue: [], productionProgress: 0, ownedTiles: [], workedTiles: [],
    focus: 'balanced', maturity: 'village', unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
  };
}

function cyber(): Unit {
  return { id: 'ai-cyber', type: 'cyber_unit', owner: 'ai-1', position: { q: 1, r: 0 }, movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false };
}

describe('AI network intents', () => {
  it('assigns a legal Exploit only when the target city is earned intel, otherwise leaves the Cyber Unit on Hold', () => {
    const state = createNewGame(undefined, 'ai-network-intent', 'small');
    state.units = {
      'ai-cyber': cyber(),
      'ai-settler': { ...cyber(), id: 'ai-settler', type: 'settler', position: { q: 0, r: 0 } },
    };
    state.cities = { target: city('target', 'player', 2) };
    state.civilizations['ai-1'] = {
      ...fixtureValue(state.civilizations['ai-1']), units: ['ai-cyber', 'ai-settler'], cities: [],
      techState: { ...fixtureValue(state.civilizations['ai-1']).techState, completed: ['quantum-computing'] },
      diplomacy: { ...fixtureValue(state.civilizations['ai-1']).diplomacy, atWarWith: ['player'] },
      knownCivilizations: ['player'],
    };
    state.civilizations.player = {
      ...fixtureValue(state.civilizations.player),
      cities: ['target'],
      diplomacy: { ...fixtureValue(state.civilizations.player).diplomacy, atWarWith: ['ai-1'] },
    };

    const unknown = assignNetworkIntentsForAI(state, 'ai-1', { knownCityIds: new Set() });
    expect(fixtureValue(unknown.autonomyByCiv!['ai-1']).plans).toEqual({});

    const known = assignNetworkIntentsForAI(state, 'ai-1', { knownCityIds: new Set(['target']) });
    expect(Object.values(fixtureValue(known.autonomyByCiv!['ai-1']).plans)).toEqual([
      expect.objectContaining({ definitionId: 'exploit', target: { kind: 'city', cityId: 'target' } }),
    ]);

    const nanPopState = createNewGame(undefined, 'ai-network-nan-pop', 'small');
    nanPopState.opponentChallenge = 'veteran';
    nanPopState.units = {
      'ai-cyber': cyber(),
      'ai-settler': { ...cyber(), id: 'ai-settler', type: 'settler', position: { q: 0, r: 0 } },
    };
    nanPopState.cities = {
      'target-nan': { ...city('target-nan', 'player', 2), population: Number.NaN },
      'target-live': { ...city('target-live', 'player', 1), position: { q: 1, r: 1 }, population: 5 },
    };
    nanPopState.civilizations['ai-1'] = {
      ...fixtureValue(nanPopState.civilizations['ai-1']), units: ['ai-cyber', 'ai-settler'], cities: [],
      techState: { ...fixtureValue(nanPopState.civilizations['ai-1']).techState, completed: ['quantum-computing'] },
      diplomacy: { ...fixtureValue(nanPopState.civilizations['ai-1']).diplomacy, atWarWith: ['player'] },
      knownCivilizations: ['player'],
    };
    nanPopState.civilizations.player = {
      ...fixtureValue(nanPopState.civilizations.player),
      cities: ['target-nan', 'target-live'],
      diplomacy: { ...fixtureValue(nanPopState.civilizations.player).diplomacy, atWarWith: ['ai-1'] },
    };
    const assigned = assignNetworkIntentsForAI(nanPopState, 'ai-1', { knownCityIds: new Set(['target-nan', 'target-live']) });
    expect(Object.values(fixtureValue(assigned.autonomyByCiv!['ai-1']).plans)).toEqual([
      expect.objectContaining({ definitionId: 'exploit', target: { kind: 'city', cityId: 'target-live' } }),
    ]);
  });
});
