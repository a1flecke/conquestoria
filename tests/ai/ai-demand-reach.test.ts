import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/core/game-state';
import { hexKey } from '@/systems/hex-utils';
import { restrictLandDemandsToStagingLandmass } from '@/ai/ai-demand-reach';
import type { AIForceDemand } from '@/ai/ai-unit-assignment';

const MAINLAND = { q: 2, r: 2 };
const ISLAND = { q: 10, r: 6 };
const ISLAND_TARGET = { q: 11, r: 6 };

function islandMap() {
  const map = structuredClone(owned(createNewGame(undefined, 'demand-reach', 'small'), 'map'));
  map.wrapsHorizontally = false;
  for (const [coord, regionKey] of [[MAINLAND, 'continent-0'], [ISLAND, 'island-1'], [ISLAND_TARGET, 'island-1']] as const) {
    map.tiles[hexKey(coord)] = { ...map.tiles[hexKey(coord)]!, terrain: 'plains', regionKey };
  }
  return map;
}

function rangedDemand(missingByPlanId: Record<string, number>): AIForceDemand {
  const missing = Object.values(missingByPlanId).reduce((sum, value) => sum + value, 0);
  return {
    role: 'ranged', desired: 2, assigned: 2 - missing, missing, priority: 560,
    sourcePlanIds: Object.keys(missingByPlanId), missingByPlanId,
  };
}

const cities = [{ id: 'mainland', position: MAINLAND }, { id: 'island', position: ISLAND }];

describe('restrictLandDemandsToStagingLandmass (#1934)', () => {
  it('bars the cities on another landmass than every short plan from training its land units', () => {
    const [restricted] = restrictLandDemandsToStagingLandmass(
      [rangedDemand({ 'defend-mainland': 0, 'defend-island': 1 })],
      new Map([['defend-mainland', [MAINLAND]], ['defend-island', [ISLAND_TARGET]]]),
      cities,
      islandMap(),
    );

    expect(fixtureValue(restricted).landUnitExcludedCityIds).toEqual(['mainland']);
  });

  it('accepts a city that reaches the plan’s embark tile, though not its target', () => {
    const [restricted] = restrictLandDemandsToStagingLandmass(
      [rangedDemand({ overseas: 1 })],
      new Map([['overseas', [ISLAND_TARGET, MAINLAND]]]),
      cities,
      islandMap(),
    );

    expect(fixtureValue(restricted).landUnitExcludedCityIds).toBeUndefined();
  });

  it('leaves a demand with no recorded per-plan shortfall unrestricted', () => {
    const seeded: AIForceDemand = {
      role: 'frontline', desired: 1, assigned: 0, missing: 1, priority: 60, sourcePlanIds: ['home-guard'],
    };

    expect(restrictLandDemandsToStagingLandmass([seeded], new Map(), cities, islandMap())).toEqual([seeded]);
  });

  it('treats a landmass the map has not tagged as reachable, rather than guessing', () => {
    const map = islandMap();
    delete map.tiles[hexKey(ISLAND_TARGET)]!.regionKey;
    const [restricted] = restrictLandDemandsToStagingLandmass(
      [rangedDemand({ 'defend-island': 1 })],
      new Map([['defend-island', [ISLAND_TARGET]]]),
      cities,
      map,
    );

    expect(fixtureValue(restricted).landUnitExcludedCityIds).toBeUndefined();
  });
});
