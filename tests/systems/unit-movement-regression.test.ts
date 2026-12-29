import { fixtureValue } from '../helpers/fixture-value';
import { completeCivs } from '../helpers/complete-civs';
import { describe, it, expect } from 'vitest';
import { executeUnitMove } from '@/domain/units/movement.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { getMovementCost } from '@/domain/units/movement-cost.queries';
import type { GameState, HexCoord, TerrainType } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('Unit Movement Regression', () => {
  it('should correctly subtract total path cost for multi-tile moves', () => {
    const startPos: HexCoord = { q: 0, r: 0 };
    const intermediatePos: HexCoord = { q: 1, r: 0 };
    const destPos: HexCoord = { q: 2, r: 0 }; // 2 tiles away from start

    const terrainType: TerrainType = 'plains';
    const tileCost = getMovementCost(terrainType);

    const state: Partial<GameState> = {
      turn: 1,
      units: {
        'unit-1': createUnit('warrior', 'player', startPos, mkC()),
      },
      civilizations: {
        'player': {
          id: 'player',
          name: 'Zulu',
          civType: 'zulu',
          color: 'red',
          units: ['unit-1'],
          cities: [],
          isHuman: true,
          score: 0,
          gold: 0,
          visibility: { tiles: {
            [hexKey(startPos)]: 'visible',
            [hexKey(intermediatePos)]: 'visible',
            [hexKey(destPos)]: 'visible',
          } },
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: { military: 'medium', economy: 'medium', science: 'medium', civics: 'medium', exploration: 'medium', agriculture: 'medium', medicine: 'medium', philosophy: 'medium', arts: 'medium', maritime: 'medium', metallurgy: 'medium', construction: 'medium', communication: 'medium', espionage: 'medium', spirituality: 'medium' } },
          diplomacy: { relationships: {}, atWarWith: [], treaties: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 0, protectionTimers: [], peakCities: 0, peakMilitary: 0 }, events: [] },
        }
      },
      map: {
        width: 10,
        height: 10,
        wrapsHorizontally: false,
        tiles: {
          [hexKey(startPos)]: { coord: startPos, terrain: terrainType, elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          [hexKey(intermediatePos)]: { coord: intermediatePos, terrain: terrainType, elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          [hexKey(destPos)]: { coord: destPos, terrain: terrainType, elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
        rivers: [],
      },
      cities: {},
      tribalVillages: {},
    };

    const unitBefore = state.units!['unit-1'];
    const initialMovementPoints = fixtureValue(unitBefore).movementPointsLeft;
    expect(initialMovementPoints).toBe(2);

    const moveResult = executeUnitMove(completeCivs(state as GameState), 'unit-1', destPos, { actor: 'player', civId: 'player' });

    expect(moveResult.ok).toBe(true);
    if (!moveResult.ok) return;
    const unitAfter = moveResult.state.units!['unit-1'];
    const expectedPathCost = 2 * tileCost;

    expect(fixtureValue(unitAfter).movementPointsLeft).toBe(initialMovementPoints - expectedPathCost);
    expect(fixtureValue(unitAfter).position).toEqual(destPos);
    expect(fixtureValue(unitAfter).hasMoved).toBe(true);
  });

  it('should correctly subtract path cost for a single-tile move', () => {
    const startPos: HexCoord = { q: 0, r: 0 };
    const destPos: HexCoord = { q: 1, r: 0 }; // 1 tile away from start

    const terrainType: TerrainType = 'plains';
    const tileCost = getMovementCost(terrainType);

    const state: Partial<GameState> = {
      turn: 1,
      units: {
        'unit-1': createUnit('warrior', 'player', startPos, mkC()),
      },
      civilizations: {
        'player': {
          id: 'player',
          name: 'Zulu',
          civType: 'zulu',
          color: 'red',
          units: ['unit-1'],
          cities: [],
          isHuman: true,
          score: 0,
          gold: 0,
          visibility: { tiles: {
            [hexKey(startPos)]: 'visible',
            [hexKey(destPos)]: 'visible',
          } },
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: { military: 'medium', economy: 'medium', science: 'medium', civics: 'medium', exploration: 'medium', agriculture: 'medium', medicine: 'medium', philosophy: 'medium', arts: 'medium', maritime: 'medium', metallurgy: 'medium', construction: 'medium', communication: 'medium', espionage: 'medium', spirituality: 'medium' } },
          diplomacy: { relationships: {}, atWarWith: [], treaties: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 0, protectionTimers: [], peakCities: 0, peakMilitary: 0 }, events: [] },
        }
      },
      map: {
        width: 10,
        height: 10,
        wrapsHorizontally: false,
        tiles: {
          [hexKey(startPos)]: { coord: startPos, terrain: terrainType, elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          [hexKey(destPos)]: { coord: destPos, terrain: terrainType, elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
        rivers: [],
      },
      cities: {},
      tribalVillages: {},
    };

    const unitBefore = state.units!['unit-1'];
    const initialMovementPoints = fixtureValue(unitBefore).movementPointsLeft;
    expect(initialMovementPoints).toBe(2);

    const moveResult = executeUnitMove(completeCivs(state as GameState), 'unit-1', destPos, { actor: 'player', civId: 'player' });

    expect(moveResult.ok).toBe(true);
    if (!moveResult.ok) return;
    const unitAfter = moveResult.state.units!['unit-1'];
    const expectedPathCost = 1 * tileCost;

    expect(fixtureValue(unitAfter).movementPointsLeft).toBe(initialMovementPoints - expectedPathCost);
    expect(fixtureValue(unitAfter).position).toEqual(destPos);
    expect(fixtureValue(unitAfter).hasMoved).toBe(true);
  });
});
