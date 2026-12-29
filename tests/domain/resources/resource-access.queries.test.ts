import type { WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect, expectTypeOf } from 'vitest';
import { resolveOutpostFounding, getActiveResourceSourceCount, getCivAvailableResources } from '@/domain/resources/resource-access.queries';
import { isResourceTileDeniedByHostileOccupation } from '@/domain/resources/resource-sources.queries';
import { performEstablishOutpost } from '@/domain/units/outpost.commands';
import type { GameState } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { completeCivs } from '../../helpers/complete-civs';

// Minimal GameState builder — only the fields getCivAvailableResources reads.
function makeTechState(completed: string[] = []) {
  return {
    completed,
    currentResearch: null,
    researchQueue: [],
    researchProgress: 0,
    trackPriorities: {} as never,
  };
}

function makeState(overrides: {
  tileResource?: string | null;
  tileImprovement?: string;
  tileImprovementTurnsLeft?: number;
  tileTerrain?: string;
  tileIsCity?: boolean;
  completed?: string[];
  civMissing?: boolean;
  cityMissing?: boolean;
}): WorkingState {
  const {
    tileResource = null,
    tileImprovement = 'none',
    tileImprovementTurnsLeft = 0,
    tileTerrain = 'grassland',
    tileIsCity = false,
    completed = [],
    civMissing = false,
    cityMissing = false,
  } = overrides;

  const cityPos = { q: 3, r: 3 };
  const tileCoord = tileIsCity ? cityPos : { q: 4, r: 3 };

  const tiles: Record<string, unknown> = {
    '3,3': {
      coord: cityPos,
      terrain: 'grassland',
      elevation: 'lowland',
      resource: null,
      improvement: 'none',
      improvementTurnsLeft: 0,
      hasRiver: false,
      wonder: null,
      owner: null,
    },
  };

  if (!tileIsCity) {
    tiles['4,3'] = {
      coord: tileCoord,
      terrain: tileTerrain,
      elevation: 'lowland',
      resource: tileResource,
      improvement: tileImprovement,
      improvementTurnsLeft: tileImprovementTurnsLeft,
      hasRiver: false,
      wonder: null,
      owner: null,
    };
  } else {
    // Overwrite city tile with resource data
    tiles['3,3'] = {
      coord: cityPos,
      terrain: tileTerrain,
      elevation: 'lowland',
      resource: tileResource,
      improvement: tileImprovement,
      improvementTurnsLeft: tileImprovementTurnsLeft,
      hasRiver: false,
      wonder: null,
      owner: null,
    };
  }

  const ownedTiles = tileIsCity ? [cityPos] : [cityPos, tileCoord];

  return completeCivs({
    map: { width: 10, height: 10, tiles, wrapsHorizontally: false, rivers: [] },
    cities: cityMissing ? {} : {
      'city-1': {
        id: 'city-1',
        name: 'TestCity',
        owner: 'player',
        position: cityPos,
        ownedTiles,
        population: 1,
        food: 0,
        production: 0,
        gold: 0,
        buildings: [],
        productionQueue: [],
        workedTiles: [],
        specialistSlots: [],
        garrisonUnitId: null,
        hp: 100,
        maxHp: 100,
      } as unknown as never,
    },
    civilizations: civMissing ? {} : {
      'player': {
        id: 'player',
        cities: ['city-1'],
        techState: makeTechState(completed),
      } as unknown as never,
    },
  } as unknown as WorkingState);
}

describe('getCivAvailableResources', () => {
  it('optionally denies an improved resource occupied by a hostile world unit', () => {
    const state = makeState({
      tileResource: 'silk',
      tileImprovement: 'plantation',
      tileImprovementTurnsLeft: 0,
      completed: ['irrigation'],
    });
    state.units = {
      raider: {
        id: 'raider',
        type: 'warrior',
        owner: 'barbarian',
        position: { q: 4, r: 3 },
      } as never,
    };

    expect(isResourceTileDeniedByHostileOccupation(state, 'player', { q: 4, r: 3 })).toBe(true);
    expect(getCivAvailableResources(state, 'player').has('silk')).toBe(false);

    delete state.units.raider;
    expect(getCivAvailableResources(state, 'player').has('silk')).toBe(true);
  });

  it('does not deny resources for cargo, neutral, or friendly occupants', () => {
    const state = makeState({
      tileResource: 'silk',
      tileImprovement: 'plantation',
      tileImprovementTurnsLeft: 0,
      completed: ['irrigation'],
    });
    state.units = {
      friendly: {
        id: 'friendly',
        type: 'warrior',
        owner: 'player',
        position: { q: 4, r: 3 },
      } as never,
      neutral: {
        id: 'neutral',
        type: 'warrior',
        owner: 'ai-1',
        position: { q: 4, r: 3 },
      } as never,
      cargo: {
        id: 'cargo',
        type: 'warrior',
        owner: 'barbarian',
        position: { q: 4, r: 3 },
        transportId: 'transport',
      } as never,
    };

    expect(isResourceTileDeniedByHostileOccupation(state, 'player', { q: 4, r: 3 })).toBe(false);
  });

  it('does not deny an unimproved or city-center resource', () => {
    const unimproved = makeState({
      tileResource: 'silk',
      tileImprovement: 'none',
      completed: ['irrigation'],
    });
    unimproved.units = {
      raider: {
        id: 'raider',
        type: 'warrior',
        owner: 'barbarian',
        position: { q: 4, r: 3 },
      } as never,
    };
    expect(isResourceTileDeniedByHostileOccupation(
      unimproved,
      'player',
      { q: 4, r: 3 },
    )).toBe(false);

    const cityCenter = makeState({
      tileResource: 'horses',
      tileIsCity: true,
      completed: ['animal-husbandry'],
    });
    cityCenter.units = {
      raider: {
        id: 'raider',
        type: 'warrior',
        owner: 'barbarian',
        position: { q: 3, r: 3 },
      } as never,
    };
    expect(getCivAvailableResources(cityCenter, 'player').has('horses')).toBe(true);
  });

  it('returns empty set for unknown civId', () => {
    const state = makeState({});
    const result = getCivAvailableResources(state, 'ghost-civ');
    expect(result.size).toBe(0);
  });

  it('returns empty set when tile has no resource', () => {
    const state = makeState({ tileResource: null, completed: ['irrigation'] });
    const result = getCivAvailableResources(state, 'player');
    expect(result.size).toBe(0);
  });

  it('returns empty set when civ lacks the required tech', () => {
    // silk requires 'irrigation' — without it, not available
    const state = makeState({
      tileResource: 'silk',
      tileImprovement: 'plantation',
      tileImprovementTurnsLeft: 0,
      completed: [],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('silk')).toBe(false);
  });

  it('returns empty set when tech is known but improvement is wrong type', () => {
    // silk requires plantation, but tile has mine
    const state = makeState({
      tileResource: 'silk',
      tileImprovement: 'mine',
      tileImprovementTurnsLeft: 0,
      completed: ['irrigation'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('silk')).toBe(false);
  });

  it('returns empty set when tech is known and correct improvement but still under construction', () => {
    const state = makeState({
      tileResource: 'silk',
      tileImprovement: 'plantation',
      tileImprovementTurnsLeft: 2,
      completed: ['irrigation'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('silk')).toBe(false);
  });

  it('returns empty set when tech is known but no improvement at all on off-center tile', () => {
    const state = makeState({
      tileResource: 'silk',
      tileImprovement: 'none',
      tileImprovementTurnsLeft: 0,
      completed: ['irrigation'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('silk')).toBe(false);
  });

  it('returns resource when tech is known and completed improvement exists on off-center tile', () => {
    const state = makeState({
      tileResource: 'silk',
      tileImprovement: 'plantation',
      tileImprovementTurnsLeft: 0,
      completed: ['irrigation'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('silk')).toBe(true);
  });

  it('grants resource on city-center tile with tech alone (no improvement needed)', () => {
    // tile IS the city center — improvement gate does not apply
    const state = makeState({
      tileResource: 'horses',
      tileImprovement: 'none',
      tileImprovementTurnsLeft: 0,
      tileTerrain: 'plains',
      tileIsCity: true,
      completed: ['animal-husbandry'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('horses')).toBe(true);
  });

  it('does NOT grant city-center resource without the required tech', () => {
    const state = makeState({
      tileResource: 'horses',
      tileImprovement: 'none',
      tileImprovementTurnsLeft: 0,
      tileTerrain: 'plains',
      tileIsCity: true,
      completed: [],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('horses')).toBe(false);
  });

  it('handles stone (mountain/quarry combination)', () => {
    const state = makeState({
      tileResource: 'stone',
      tileImprovement: 'quarry',
      tileImprovementTurnsLeft: 0,
      tileTerrain: 'mountain',
      completed: ['gathering'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('stone')).toBe(true);
  });

  it('handles furs (camp on forest)', () => {
    const state = makeState({
      tileResource: 'furs',
      tileImprovement: 'camp',
      tileImprovementTurnsLeft: 0,
      tileTerrain: 'forest',
      completed: ['foraging'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('furs')).toBe(true);
  });

  it('handles multiple resources across multiple tiles', () => {
    // Build a state manually with two off-center resource tiles
    const state: GameState = completeCivs({
      map: {
        width: 10,
        height: 10,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '3,3': { coord: { q: 3, r: 3 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: null },
          '4,3': { coord: { q: 4, r: 3 }, terrain: 'grassland', elevation: 'lowland', resource: 'silk', improvement: 'plantation', improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: null },
          '5,3': { coord: { q: 5, r: 3 }, terrain: 'plains',    elevation: 'lowland', resource: 'horses', improvement: 'pasture', improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: null },
        },
      } as unknown as never,
      cities: {
        'city-1': {
          id: 'city-1',
          name: 'TestCity',
          owner: 'player',
          position: { q: 3, r: 3 },
          ownedTiles: [{ q: 3, r: 3 }, { q: 4, r: 3 }, { q: 5, r: 3 }],
          population: 1,
          food: 0,
          production: 0,
          gold: 0,
          buildings: [],
          productionQueue: [],
          workedTiles: [],
          specialistSlots: [],
          garrisonUnitId: null,
          hp: 100,
          maxHp: 100,
        } as unknown as never,
      },
      civilizations: {
        'player': {
          id: 'player',
          cities: ['city-1'],
          techState: makeTechState(['irrigation', 'animal-husbandry']),
        } as unknown as never,
      },
    } as unknown as GameState);

    const result = getCivAvailableResources(state, 'player');
    expect(result.has('silk')).toBe(true);
    expect(result.has('horses')).toBe(true);
    expect(result.size).toBe(2);
  });
});

describe('getActiveResourceSourceCount', () => {
  function makeIronSourceState(): WorkingState {
    const state = makeState({
      tileResource: 'iron',
      tileImprovement: 'mine',
      completed: ['bronze-working'],
    });
    const cityBPosition = { q: 6, r: 3 };
    const cityBIronPosition = { q: 7, r: 3 };
    const outpostPosition = { q: 10, r: 3 };
    state.cities['city-a'] = {
      ...state.cities['city-1'],
      id: 'city-a',
      name: 'Rome',
    } as never;
    state.cities['city-b'] = {
      ...state.cities['city-1'],
      id: 'city-b',
      name: 'Thebes',
      position: cityBPosition,
      ownedTiles: [cityBPosition, cityBIronPosition],
    } as never;
    delete state.cities['city-1'];
    owned(state.civilizations, 'player').cities = ['city-a', 'city-b'];
    owned(state, 'map').tiles['6,3'] = {
      ...state.map.tiles['3,3'], coord: cityBPosition,
    } as never;
    owned(state, 'map').tiles['7,3'] = {
      ...state.map.tiles['4,3'], coord: cityBIronPosition,
    } as never;
    owned(state, 'map').tiles['10,3'] = {
      ...state.map.tiles['4,3'],
      coord: outpostPosition,
      improvement: 'resource_outpost',
      owner: 'player',
    } as never;
    return state;
  }

  it('counts active physical sources by empire or host city without marketplace access', () => {
    const state = makeIronSourceState();

    expect(getActiveResourceSourceCount(state, 'player', 'iron', {
      scope: 'host-city', cityId: 'city-a',
    })).toBe(1);
    expect(getActiveResourceSourceCount(state, 'player', 'iron', {
      scope: 'host-city', cityId: 'city-b',
    })).toBe(1);
    expect(getActiveResourceSourceCount(state, 'player', 'iron', { scope: 'empire' })).toBe(3);

    const withMarketplaceIron = makeState({ completed: ['bronze-working'] });
    withMarketplaceIron.marketplace = {
      purchasedResources: [{ civId: 'player', resource: 'iron', expiresOnTurn: 10 }],
    } as never;
    expect(getActiveResourceSourceCount(
      withMarketplaceIron, 'player', 'iron', { scope: 'empire' },
    )).toBe(0);
  });

  it('excludes a physically improved source under hostile occupation', () => {
    const state = makeIronSourceState();
    state.units = {
      raider: {
        id: 'raider', type: 'warrior', owner: 'barbarian', position: { q: 4, r: 3 },
      } as never,
    };

    expect(getActiveResourceSourceCount(state, 'player', 'iron', { scope: 'empire' })).toBe(2);
  });
});

describe('stone on mountain resource accessibility (issue #280)', () => {
  it('stone on a mountain tile is accessible when tile is owned, has a completed quarry, and tech is researched', () => {
    const state = makeState({
      tileResource: 'stone',
      tileTerrain: 'mountain',
      tileImprovement: 'quarry',
      tileImprovementTurnsLeft: 0,
      completed: ['gathering'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('stone')).toBe(true);
  });

  it('stone on a mountain tile is NOT accessible without a completed quarry', () => {
    const state = makeState({
      tileResource: 'stone',
      tileTerrain: 'mountain',
      tileImprovement: 'none',
      tileImprovementTurnsLeft: 0,
      completed: ['gathering'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('stone')).toBe(false);
  });

  it('stone on a hills tile is accessible when tile is owned, has a completed quarry, and tech is researched', () => {
    const state = makeState({
      tileResource: 'stone',
      tileTerrain: 'hills',
      tileImprovement: 'quarry',
      tileImprovementTurnsLeft: 0,
      completed: ['gathering'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('stone')).toBe(true);
  });
});

describe('outpost pass (Pillar 2)', () => {
  function makeStateWithOutpost(opts: {
    outpostOwner: string;
    resourceId: string;
    improvementTurnsLeft: number;
    playerTech: string[];
    outpostImprovement?: string;
  }): GameState {
    const outpostTile = {
      coord: { q: 10, r: 10 },
      terrain: 'hills',
      elevation: 'lowland',
      resource: opts.resourceId,
      improvement: opts.outpostImprovement ?? 'resource_outpost',
      improvementTurnsLeft: opts.improvementTurnsLeft,
      owner: opts.outpostOwner,
      hasRiver: false,
      wonder: null,
    };

    return completeCivs({
      map: {
        width: 20, height: 20,
        wrapsHorizontally: false,
        rivers: [],
        tiles: {
          '3,3': { coord: { q: 3, r: 3 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', improvementTurnsLeft: 0, owner: null, hasRiver: false, wonder: null },
          '10,10': outpostTile,
        },
      },
      cities: {
        'city-player': {
          id: 'city-player', name: 'PlayerCity', owner: 'player',
          position: { q: 3, r: 3 },
          ownedTiles: [{ q: 3, r: 3 }],
          population: 1, food: 0, production: 0, gold: 0,
          buildings: [], productionQueue: [], workedTiles: [], specialistSlots: [],
          garrisonUnitId: null, hp: 100, maxHp: 100,
        },
        'city-ai1': {
          id: 'city-ai1', name: 'AI1City', owner: 'ai-1',
          position: { q: 5, r: 5 },
          ownedTiles: [{ q: 5, r: 5 }],
          population: 1, food: 0, production: 0, gold: 0,
          buildings: [], productionQueue: [], workedTiles: [], specialistSlots: [],
          garrisonUnitId: null, hp: 100, maxHp: 100,
        },
      },
      civilizations: {
        'player': {
          id: 'player',
          cities: ['city-player'],
          techState: { completed: opts.playerTech, currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} },
        },
        'ai-1': {
          id: 'ai-1',
          cities: ['city-ai1'],
          techState: { completed: opts.playerTech, currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} },
        },
      },
    } as unknown as GameState);
  }

  it('grants the resource when outpost is complete (improvementTurnsLeft === 0)', () => {
    const state = makeStateWithOutpost({
      outpostOwner: 'player',
      resourceId: 'iron',
      improvementTurnsLeft: 0,
      playerTech: ['bronze-working'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('iron')).toBe(true);
  });

  it('does NOT grant the resource when outpost is still in progress (improvementTurnsLeft > 0)', () => {
    const state = makeStateWithOutpost({
      outpostOwner: 'player',
      resourceId: 'iron',
      improvementTurnsLeft: 1,
      playerTech: ['bronze-working'],
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('iron')).toBe(false);
  });

  it('does NOT grant the resource when outpost is pillaged (improvement = none)', () => {
    const state = makeStateWithOutpost({
      outpostOwner: 'player',
      resourceId: 'iron',
      improvementTurnsLeft: 0,
      playerTech: ['bronze-working'],
      outpostImprovement: 'none',
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('iron')).toBe(false);
  });

  it('does NOT grant the resource to a different civ', () => {
    const state = makeStateWithOutpost({
      outpostOwner: 'player',
      resourceId: 'iron',
      improvementTurnsLeft: 0,
      playerTech: ['bronze-working'],
    });
    const result = getCivAvailableResources(state, 'ai-1');
    expect(result.has('iron')).toBe(false);
  });

  it('does NOT grant the resource when the owning civ lacks the required tech', () => {
    const state = makeStateWithOutpost({
      outpostOwner: 'player',
      resourceId: 'iron',
      improvementTurnsLeft: 0,
      playerTech: [], // no bronze-working
    });
    const result = getCivAvailableResources(state, 'player');
    expect(result.has('iron')).toBe(false);
  });

});

// ── performEstablishOutpost tests ────────────────────────────────────────────

function makeStateWithExpedition(opts: {
  resource: string | null;
  improvement: string;
  tileInCityTerritory: boolean;
  civTechs: string[];
}): { state: GameState; unitId: string } {
  const civId = 'player';
  const pos = { q: 5, r: 5 };
  const tileKey = hexKey(pos);
  const cityPos = { q: 3, r: 3 };

  const resourceTile: Record<string, unknown> = {
    coord: pos,
    terrain: 'hills',
    elevation: 'flat',
    resource: opts.resource,
    improvement: opts.improvement,
    improvementTurnsLeft: 0,
    owner: opts.tileInCityTerritory ? civId : null,
    hasRiver: false,
    wonder: null,
  };

  const ownedTiles = opts.tileInCityTerritory
    ? [cityPos, pos]
    : [cityPos];

  const unitId = 'unit-test-expedition';

  const state = completeCivs({
    map: {
      width: 20, height: 20, wrapsHorizontally: false, rivers: [],
      tiles: {
        '3,3': {
          coord: cityPos, terrain: 'grassland', elevation: 'lowland',
          resource: null, improvement: 'none', improvementTurnsLeft: 0,
          owner: null, hasRiver: false, wonder: null,
        },
        [tileKey]: resourceTile,
      },
    },
    cities: {
      'city-1': {
        id: 'city-1', name: 'TestCity', owner: civId, position: cityPos,
        ownedTiles,
        population: 1, food: 0, production: 0, gold: 0,
        buildings: [], productionQueue: [], workedTiles: [], specialistSlots: [],
        garrisonUnitId: null, hp: 100, maxHp: 100,
      },
    },
    civilizations: {
      [civId]: {
        id: civId, cities: ['city-1'],
        techState: {
          completed: opts.civTechs,
          currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {},
        },
        units: [unitId],
      },
    },
    units: {
      [unitId]: {
        id: unitId, type: 'expedition', owner: civId, position: { ...pos },
        movementPointsLeft: 3, health: 100, experience: 0,
        hasMoved: false, hasActed: false, isResting: false,
      },
    },
  } as unknown as GameState);

  return { state, unitId };
}

describe('performEstablishOutpost', () => {
  it('requires the acting civilization in the founding intent', () => {
    expectTypeOf<{ unitId: string }>().not.toExtend<Parameters<typeof performEstablishOutpost>[1]>();
  });

  it.each([
    [{ hasActed: true }, 'already-acted'],
    [{ transportId: 'ship' }, 'unavailable-expedition'],
    [{ health: 0 }, 'unavailable-expedition'],
    [{ health: Number.NaN }, 'unavailable-expedition'],
    [{ owner: 'ai-1' }, 'unavailable-expedition'],
  ])('refuses an unavailable expedition %j', (unavailable, reason) => {
    const { state, unitId } = makeStateWithExpedition({
      resource: 'iron', improvement: 'none', tileInCityTerritory: false, civTechs: ['bronze-working'],
    });
    const intent = { civId: 'player', unitId };
    expect(resolveOutpostFounding(state, intent).ok).toBe(true);
    Object.assign(fixtureValue(state.units[unitId]), unavailable);
    expect(resolveOutpostFounding(state, intent)).toEqual({ ok: false, reason });
    const result = performEstablishOutpost(state, intent);
    expect(result).toMatchObject({ ok: false, reason });
    expect(result.state).toBe(state);
  });

  it('sets tile.improvement = resource_outpost, improvementTurnsLeft = 2, owner = civId; removes unit', () => {
    const { state, unitId } = makeStateWithExpedition({
      resource: 'iron',
      improvement: 'none',
      tileInCityTerritory: false,
      civTechs: ['bronze-working'],
    });
    const result = performEstablishOutpost(state, { civId: 'player', unitId });
    expect(result.ok).toBe(true);
    const newState = result.state;
    const tile = newState.map.tiles[hexKey({ q: 5, r: 5 })];
    expect(fixtureValue(tile).improvement).toBe('resource_outpost');
    expect(fixtureValue(tile).improvementTurnsLeft).toBe(2);
    expect(fixtureValue(tile).owner).toBe('player');
    expect(newState.units[unitId]).toBeUndefined();
    expect(fixtureValue(newState.civilizations.player).units).not.toContain(unitId);
  });

  it('is unavailable when tile is already in civ city territory', () => {
    const { state, unitId } = makeStateWithExpedition({
      resource: 'iron',
      improvement: 'none',
      tileInCityTerritory: true,
      civTechs: ['bronze-working'],
    });
    expect(resolveOutpostFounding(state, { civId: 'player', unitId }).ok).toBe(false);
  });

  it('is unavailable when tile has no resource', () => {
    const { state, unitId } = makeStateWithExpedition({
      resource: null,
      improvement: 'none',
      tileInCityTerritory: false,
      civTechs: ['foraging'],
    });
    expect(resolveOutpostFounding(state, { civId: 'player', unitId }).ok).toBe(false);
  });

  it('is unavailable when civ lacks the enabling tech', () => {
    const { state, unitId } = makeStateWithExpedition({
      resource: 'iron',
      improvement: 'none',
      tileInCityTerritory: false,
      civTechs: [],
    });
    expect(resolveOutpostFounding(state, { civId: 'player', unitId }).ok).toBe(false);
  });

  it('is unavailable when tile already has an improvement', () => {
    const { state, unitId } = makeStateWithExpedition({
      resource: 'iron',
      improvement: 'mine',         // tile already improved — outpost blocked
      tileInCityTerritory: false,
      civTechs: ['bronze-working'],
    });
    expect(resolveOutpostFounding(state, { civId: 'player', unitId }).ok).toBe(false);
  });

  it('is unavailable on a resource tile inside another civ\'s territory, and the executor refuses it too', () => {
    const { state, unitId } = makeStateWithExpedition({
      resource: 'iron',
      improvement: 'none',
      tileInCityTerritory: false,
      civTechs: ['bronze-working'],
    });
    const key = hexKey({ q: 5, r: 5 });
    const rivalState = {
      ...state,
      map: { ...state.map, tiles: { ...state.map.tiles, [key]: { ...state.map.tiles[key], owner: 'ai-1' } } },
    } as GameState;
    expect(resolveOutpostFounding(rivalState, { civId: 'player', unitId }).ok).toBe(false);
    const result = performEstablishOutpost(rivalState, { civId: 'player', unitId });
    expect(result).toMatchObject({ ok: false, reason: 'claimed' });
    expect(result.state).toBe(rivalState);
  });

  it('can re-establish an abandoned outpost that no civilization holds, but not one that is still held', () => {
    const { state, unitId } = makeStateWithExpedition({
      resource: 'iron',
      improvement: 'resource_outpost',
      tileInCityTerritory: false,
      civTechs: ['bronze-working'],
    });
    const key = hexKey({ q: 5, r: 5 });
    const abandoned = {
      ...state,
      map: { ...state.map, tiles: { ...state.map.tiles, [key]: { ...state.map.tiles[key], owner: null } } },
    } as GameState;
    expect(resolveOutpostFounding(abandoned, { civId: 'player', unitId }).ok).toBe(true);
    expect(performEstablishOutpost(abandoned, { civId: 'player', unitId }).state.map.tiles[key]).toMatchObject({
      improvement: 'resource_outpost', improvementTurnsLeft: 2, owner: 'player',
    });

    const held = {
      ...state,
      map: { ...state.map, tiles: { ...state.map.tiles, [key]: { ...state.map.tiles[key], owner: 'player' } } },
    } as GameState;
    expect(resolveOutpostFounding(held, { civId: 'player', unitId }).ok).toBe(false);
  });

  it('returns a new state object (immutability)', () => {
    const { state, unitId } = makeStateWithExpedition({
      resource: 'iron',
      improvement: 'none',
      tileInCityTerritory: false,
      civTechs: ['bronze-working'],
    });
    const newState = performEstablishOutpost(state, { civId: 'player', unitId }).state;
    expect(newState).not.toBe(state);
  });

  it('sets improvementOwner so processImprovements can log completion to the civ', () => {
    const { state, unitId } = makeStateWithExpedition({
      resource: 'iron',
      improvement: 'none',
      tileInCityTerritory: false,
      civTechs: ['bronze-working'],
    });
    const newState = performEstablishOutpost(state, { civId: 'player', unitId }).state;
    const tile = newState.map.tiles[hexKey({ q: 5, r: 5 })];
    expect(fixtureValue(tile).improvementOwner).toBe('player');
  });
});

describe('#1516 MR19 — the instant access market is retired', () => {
  it('a legacy purchased entry no longer grants availability; the ordered migration owns it', () => {
    const state = completeCivs({
      turn: 10,
      map: { width: 10, height: 10, tiles: {}, wrapsHorizontally: false, rivers: [] },
      cities: {},
      civilizations: {
        player: {
          id: 'player',
          cities: [],
          techState: { completed: ['irrigation'], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} },
        },
      },
      marketplace: {
        tradeRoutes: [],
        purchasedResources: [{ civId: 'player', resource: 'silk', expiresOnTurn: 15 }],
      },
    } as unknown as GameState);

    expect(getCivAvailableResources(state, 'player').has('silk')).toBe(false);
  });

  it('ignores stale city IDs owned by another civ and blocks outpost founding for eliminated civs', () => {
    const state = makeState({
      tileResource: 'iron',
      tileImprovement: 'mine',
      completed: ['bronze-working'],
    });
    owned(state.cities, 'city-1').owner = 'ai-1';
    expect(getCivAvailableResources(state, 'player').has('iron')).toBe(false);

    const { state: outpostState, unitId } = makeStateWithExpedition({
      resource: 'iron',
      improvement: 'none',
      tileInCityTerritory: false,
      civTechs: ['bronze-working'],
    });
    owned(outpostState.civilizations, 'player').isEliminated = true;
    expect(resolveOutpostFounding(outpostState, { civId: 'player', unitId }).ok).toBe(false);
  });
});

