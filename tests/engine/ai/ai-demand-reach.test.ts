import { draftOf } from '@/kernel/immutability';
import { fullyKnown } from '../../helpers/known-map';
import { demandSource, shortOf } from '../../helpers/force-demand';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { hexKey } from '@/kernel/hex-utils';
import { hasServiceableShortage, restrictLandDemandsToReach } from '@/engine/ai/ai-demand-reach';
import { mergePreparedForceDemands } from '@/engine/ai/ai-demand-seeds';
import type { AIForceDemand } from '@/engine/ai/ai-unit-assignment';

const MAINLAND = { q: 2, r: 2 };
const ISLAND = { q: 10, r: 6 };
const ISLAND_TARGET = { q: 11, r: 6 };

function islandMap() {
  const map = structuredClone(owned(createNewGame(undefined, 'demand-reach', 'small'), 'map'));
  map.wrapsHorizontally = false;
  for (const [coord, regionKey] of [[MAINLAND, 'continent-0'], [ISLAND, 'island-1'], [ISLAND_TARGET, 'island-1']] as const) {
    map.tiles[hexKey(coord)] = { ...map.tiles[hexKey(coord)]!, terrain: 'plains', regionKey };
  }
  return draftOf(fullyKnown(map));
}

function rangedDemand(missingByPlanId: Record<string, number>): AIForceDemand {
  const missing = Object.values(missingByPlanId).reduce((sum, value) => sum + value, 0);
  return {
    role: 'ranged', desired: 2, assigned: 2 - missing, missing, priority: 560,
    shortfallBySource: Object.entries(missingByPlanId).flatMap(([planId, short]) => shortOf([planId], short)),
  };
}

const cities = [{ id: 'mainland', position: MAINLAND }, { id: 'island', position: ISLAND }];

describe('restrictLandDemandsToReach (#1934)', () => {
  it('bars the cities on another landmass than every short plan from training its land units', () => {
    const [restricted] = restrictLandDemandsToReach(
      [rangedDemand({ 'defend-mainland': 0, 'defend-island': 1 })],
      new Map([['defend-mainland', [MAINLAND]], ['defend-island', [ISLAND_TARGET]]]),
      cities,
      islandMap(),
    );

    expect(fixtureValue(restricted).landUnitExcludedCityIds).toEqual(['mainland']);
  });

  it('accepts a city that reaches the plan’s embark tile, though not its target', () => {
    const [restricted] = restrictLandDemandsToReach(
      [rangedDemand({ overseas: 1 })],
      new Map([['overseas', [ISLAND_TARGET, MAINLAND]]]),
      cities,
      islandMap(),
    );

    expect(fixtureValue(restricted).landUnitExcludedCityIds).toBeUndefined();
  });

  it('leaves a demand with no recorded per-plan shortfall unrestricted', () => {
    const seeded: AIForceDemand = {
      role: 'frontline', desired: 1, assigned: 0, missing: 1, priority: 60, shortfallBySource: shortOf(['home-guard']),
    };

    expect(restrictLandDemandsToReach([seeded], new Map(), cities, islandMap())).toEqual([seeded]);
  });

  it('treats a landmass the map has not tagged as reachable, rather than guessing', () => {
    const map = islandMap();
    delete map.tiles[hexKey(ISLAND_TARGET)]!.regionKey;
    const [restricted] = restrictLandDemandsToReach(
      [rangedDemand({ 'defend-island': 1 })],
      new Map([['defend-island', [ISLAND_TARGET]]]),
      cities,
      map,
    );

    expect(fixtureValue(restricted).landUnitExcludedCityIds).toBeUndefined();
  });
});

/** A one-row corridor: `home` and `front` are own cities, a third civ's land lies between `home` and the target. */
function corridorMap(borderOwner: string | null) {
  const map = structuredClone(owned(createNewGame(undefined, 'demand-reach', 'small'), 'map'));
  map.wrapsHorizontally = false;
  for (const tile of Object.values(map.tiles)) {
    tile.terrain = tile.coord.r === 5 && tile.coord.q >= 2 && tile.coord.q <= 9 ? 'plains' : 'ocean';
    tile.owner = null;
    tile.regionKey = 'corridor';
  }
  map.tiles['5,5']!.owner = borderOwner;
  return draftOf(fullyKnown(map));
}
const HOME = { id: 'home', position: { q: 2, r: 5 } };
const FRONT = { id: 'front', position: { q: 7, r: 5 } };
const TARGET = { q: 9, r: 5 };

function demandFor(role: AIForceDemand['role'], missingByPlanId: Record<string, number>): AIForceDemand {
  return { ...rangedDemand(missingByPlanId), role };
}

describe('restrictLandDemandsToReach across closed borders (#1934)', () => {
  const closed = () => new Set(['neighbour']);
  const staging = new Map([['capture', [TARGET]]]);

  it('bars a city whose soldiers a closed border keeps from the plan, and leaves one beyond it free', () => {
    const [restricted] = restrictLandDemandsToReach(
      [demandFor('frontline', { capture: 1 })], staging, [HOME, FRONT], corridorMap('neighbour'), closed);

    expect(fixtureValue(restricted).landUnitExcludedCityIds).toEqual(['home']);
    expect(hasServiceableShortage(fixtureValue(restricted))).toBe(true);
  });

  it('bars nobody once the border opens', () => {
    const [restricted] = restrictLandDemandsToReach(
      [demandFor('frontline', { capture: 1 })], staging, [HOME], corridorMap('neighbour'), () => new Set());

    expect(fixtureValue(restricted).landUnitExcludedCityIds).toBeUndefined();
  });

  it('does not apply an army border to a settler', () => {
    const [restricted] = restrictLandDemandsToReach(
      [demandFor('settlement', { capture: 1 })], staging, [HOME], corridorMap('neighbour'), closed);

    expect(fixtureValue(restricted).landUnitExcludedCityIds).toBeUndefined();
  });

  it('marks a shortage no city can serve, so it does not stand in for a home guard', () => {
    const [restricted] = restrictLandDemandsToReach(
      [demandFor('frontline', { capture: 1 })], staging, [HOME], corridorMap('neighbour'), closed);

    expect(fixtureValue(restricted).landUnitExcludedCityIds).toEqual(['home']);
    expect(hasServiceableShortage(fixtureValue(restricted))).toBe(false);
  });

  it('asks only for the shortfall of the plans a city can serve', () => {
    const [restricted] = restrictLandDemandsToReach(
      [demandFor('frontline', { capture: 1, 'defend-home': 1 })],
      new Map([['capture', [TARGET]], ['defend-home', [HOME.position]]]),
      [HOME], corridorMap('neighbour'), closed);

    expect(fixtureValue(restricted)).toMatchObject({ missing: 1 });
    expect(fixtureValue(restricted).landUnitExcludedCityIds).toBeUndefined();
  });

  it('keeps the restriction when a satisfied seed joins it, and asks only for the seed when a short one does', () => {
    const [restricted] = restrictLandDemandsToReach(
      [demandFor('frontline', { capture: 1 })], staging, [HOME], corridorMap('neighbour'), closed);
    const seed = { role: 'frontline' as const, source: demandSource('home-guard'), priority: 60 };

    const [satisfied] = mergePreparedForceDemands([fixtureValue(restricted)], [{ ...seed, desired: 3, assigned: 3 }]);
    expect(fixtureValue(satisfied).landUnitExcludedCityIds).toEqual(['home']);
    const [short] = mergePreparedForceDemands([fixtureValue(restricted)], [{ ...seed, desired: 3, assigned: 2 }]);
    expect(fixtureValue(short)).toMatchObject({ missing: 1 });
    expect(fixtureValue(short).landUnitExcludedCityIds).toBeUndefined();
  });
});
