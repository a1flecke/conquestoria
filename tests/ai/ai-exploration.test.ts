import { describe, expect, it } from 'vitest';
import { computeAdministrativeExploreLeash, findLandFrontier, getIdleExplorerUnitIds } from '@/ai/ai-exploration';
import { hexKey } from '@/systems/hex-utils';
import { planHomeGuardStations } from '@/ai/ai-home-guard';
import { EXPANSION_SEARCH_RADIUS } from '@/ai/ai-expansion-sites';
import { createEmptyMajorCivPlanPortfolio } from '@/core/opponent-ai-state';
import { createEmptyMajorCivPortfolio } from '@/ai/ai-plan-portfolio';
import type { City, Civilization, GameMap, GameState, HexCoord, Unit } from '@/core/types';
import type { PreparedMajorCivPlan } from '@/ai/ai-prepared-turn';

const CIV_ID = 'ai-1';

function civ(unitIds: string[]): Civilization {
  return {
    id: CIV_ID,
    name: 'Test', color: '#ff0000', isHuman: false, civType: 'generic',
    cities: [], units: unitIds,
    techState: { completed: [], current: null, progress: 0 },
    gold: 0,
    visibility: { tiles: {} },
    score: 0,
    diplomacy: {
      relationships: {}, atWarWith: [], treatyRequestsSent: [], treatyRequestsReceived: [],
      vassalage: {
        overlord: null, vassals: [], protectionScore: 100,
        protectionTimers: [], peakCities: 0, peakMilitary: 0,
      },
    },
  } as unknown as Civilization;
}

function unit(id: string, type: Unit['type'], overrides: Partial<Unit> = {}): Unit {
  return {
    id, type, owner: CIV_ID, position: { q: 0, r: 0 },
    movementPointsLeft: 2, health: 100, experience: 0,
    hasMoved: false, hasActed: false, isResting: false,
    ...overrides,
  } as unknown as Unit;
}

function prepared(overrides: Partial<{
  assignmentsByPlanId: Record<string, string[]>;
  recoveryUnitIds: string[];
  upgradeRoutesByUnitId: Record<string, { cityId: string; createdTurn: number }>;
}> = {}): PreparedMajorCivPlan {
  const portfolio = { ...createEmptyMajorCivPortfolio(), ...createEmptyMajorCivPlanPortfolio() };
  return {
    civId: CIV_ID,
    perception: {} as PreparedMajorCivPlan['perception'],
    portfolio: {
      ...portfolio,
      upgradeRoutesByUnitId: overrides.upgradeRoutesByUnitId ?? {},
    },
    assignments: {
      portfolio,
      assignmentsByPlanId: overrides.assignmentsByPlanId ?? {},
      recoveryUnitIds: overrides.recoveryUnitIds ?? [],
      forceDemands: [],
      rejectedByUnitId: {},
    },
    forceDemands: [],
    traces: [],
    nationalIntent: {
      current: 'develop', previous: null, selectedTurn: 0, reconsiderAfterTurn: 0,
      shockActive: false, shockFreeStreak: 0, reasonCodes: [],
    },
  };
}

describe('planHomeGuardStations (#1704)', () => {
  function world(cityAt: Array<{ q: number; r: number }>, units: Unit[]): GameState {
    const cities = Object.fromEntries(cityAt.map((position, index) => [
      `city-${index}`, { id: `city-${index}`, owner: CIV_ID, position } as unknown as City,
    ]));
    const owner = civ(units.map(entry => entry.id));
    owner.cities = Object.keys(cities);
    return {
      civilizations: { [CIV_ID]: owner },
      cities,
      units: Object.fromEntries(units.map(entry => [entry.id, entry])),
      // All positions sit mid-map; a non-wrapping geometry keeps this fixture's
      // straight-line distance expectations.
      map: { width: 40, wrapsHorizontally: false },
    } as unknown as GameState;
  }
  const NONE = new Set<string>();

  it('sends the nearest free unit to each unguarded city, capital first, and keeps one roamer', () => {
    const state = world(
      [{ q: 0, r: 0 }, { q: 10, r: 0 }],
      [unit('near-capital', 'warrior', { position: { q: 1, r: 0 } }),
        unit('near-second', 'warrior', { position: { q: 9, r: 0 } }),
        unit('far', 'warrior', { position: { q: 20, r: 0 } })],
    );
    const plan = planHomeGuardStations(state, CIV_ID, NONE);
    expect(plan.orders).toEqual([
      { unitId: 'near-capital', cityId: 'city-0' },
      { unitId: 'near-second', cityId: 'city-1' },
    ]);
    expect(plan.stationedUnitIds).toEqual([]);
  });

  it('never stations the last free unit: something must keep exploring', () => {
    const state = world([{ q: 0, r: 0 }], [unit('only', 'warrior', { position: { q: 3, r: 0 } })]);
    expect(planHomeGuardStations(state, CIV_ID, NONE).orders).toEqual([]);
  });

  it('leaves a lone unit free to explore even when it stands in its city', () => {
    const state = world([{ q: 0, r: 0 }], [unit('only', 'warrior', { position: { q: 0, r: 0 } })]);
    expect(planHomeGuardStations(state, CIV_ID, NONE)).toEqual({ stationedUnitIds: [], orders: [] });
  });

  it('treats a unit standing in a city as its guard and sends nobody else there', () => {
    const state = world(
      [{ q: 0, r: 0 }],
      [unit('home', 'warrior', { position: { q: 0, r: 0 } }), unit('roamer', 'warrior', { position: { q: 4, r: 0 } }),
        unit('spare', 'warrior', { position: { q: 5, r: 0 } })],
    );
    const plan = planHomeGuardStations(state, CIV_ID, NONE);
    expect(plan.stationedUnitIds).toEqual(['home']);
    expect(plan.orders).toEqual([]);
  });

  it('ignores workers, units a plan has claimed, and keeps a unit already walking to the city', () => {
    const state = world(
      [{ q: 0, r: 0 }],
      [unit('worker', 'worker', { position: { q: 1, r: 0 } }),
        unit('claimed', 'warrior', { position: { q: 1, r: 0 } }),
        unit('walking', 'warrior', { position: { q: 6, r: 0 }, automation: { mode: 'journey', destination: { q: 0, r: 0 } } }),
        unit('closer', 'warrior', { position: { q: 2, r: 0 } })],
    );
    const plan = planHomeGuardStations(state, CIV_ID, new Set(['claimed']));
    expect(plan.orders).toEqual([{ unitId: 'walking', cityId: 'city-0' }]);
  });
});

describe('getIdleExplorerUnitIds', () => {
  it('leaves loaded units to their transport even if they have movement', () => {
    const units = { warrior: unit('warrior', 'warrior', { transportId: 'ship' }) };
    expect(getIdleExplorerUnitIds(civ(['warrior']), units, prepared())).toEqual([]);
  });

  it('does not treat a unit on a journey as idle (#1704)', () => {
    const units = { warrior: unit('warrior', 'warrior', { automation: { mode: 'journey', destination: { q: 3, r: 0 } } }) };
    expect(getIdleExplorerUnitIds(civ(['warrior']), units, prepared())).toEqual([]);
  });

  it('includes an idle combat-capable unit with movement left', () => {
    const units = { warrior: unit('warrior', 'warrior') };
    const result = getIdleExplorerUnitIds(civ(['warrior']), units, prepared());
    expect(result).toEqual(['warrior']);
  });

  it('excludes a based aircraft: it flies missions, it does not walk away from its base (#1331)', () => {
    const units = {
      jet: unit('jet', 'jet_fighter', { airBase: { kind: 'city', cityId: 'city-1' } }),
      warrior: unit('warrior', 'warrior'),
    };
    expect(getIdleExplorerUnitIds(civ(['jet', 'warrior']), units, prepared())).toEqual(['warrior']);
  });

  it('excludes a unit claimed by any plan this round', () => {
    const units = { warrior: unit('warrior', 'warrior') };
    const result = getIdleExplorerUnitIds(
      civ(['warrior']),
      units,
      prepared({ assignmentsByPlanId: { 'defend:city-1': ['warrior'] } }),
    );
    expect(result).toEqual([]);
  });

  it('excludes a unit retreating to heal', () => {
    const units = { warrior: unit('warrior', 'warrior', { health: 20 }) };
    const result = getIdleExplorerUnitIds(
      civ(['warrior']),
      units,
      prepared({ recoveryUnitIds: ['warrior'] }),
    );
    expect(result).toEqual([]);
  });

  it('excludes a unit mid-upgrade-route', () => {
    const units = { warrior: unit('warrior', 'warrior') };
    const result = getIdleExplorerUnitIds(
      civ(['warrior']),
      units,
      prepared({ upgradeRoutesByUnitId: { warrior: { cityId: 'city-1', createdTurn: 1 } } }),
    );
    expect(result).toEqual([]);
  });

  it('excludes a non-combat unit', () => {
    // strength 0: settlers, workers, missionaries all have their own dedicated
    // administrative or plan-driven dispatch and must never be diverted here.
    const units = {
      settler: unit('settler', 'settler'),
      worker: unit('worker', 'worker'),
    };
    const result = getIdleExplorerUnitIds(civ(['settler', 'worker']), units, prepared());
    expect(result).toEqual([]);
  });

  it('excludes a unit that has already acted', () => {
    const units = { warrior: unit('warrior', 'warrior', { hasActed: true }) };
    const result = getIdleExplorerUnitIds(civ(['warrior']), units, prepared());
    expect(result).toEqual([]);
  });

  it('excludes a unit with no movement left', () => {
    const units = { warrior: unit('warrior', 'warrior', { movementPointsLeft: 0 }) };
    const result = getIdleExplorerUnitIds(civ(['warrior']), units, prepared());
    expect(result).toEqual([]);
  });

  it('excludes a unit already auto-exploring, even with unspent movement', () => {
    // turn-manager.ts's per-civ turn-start loop already re-issues this unit's move
    // every round on its own (the same mechanism the player's auto-explore button
    // drives). Reprocessing it here too would move it twice in the same round
    // whenever its chosen destination didn't consume its full movement budget.
    const units = {
      warrior: unit('warrior', 'warrior', {
        automation: { mode: 'auto-explore', startedTurn: 1, lastTargets: [] },
      }),
    };
    const result = getIdleExplorerUnitIds(civ(['warrior']), units, prepared());
    expect(result).toEqual([]);
  });

  it('returns multiple eligible units, one civ can send more than one to explore', () => {
    const units = {
      warrior: unit('warrior', 'warrior'),
      scout: unit('scout', 'scout'),
    };
    const result = getIdleExplorerUnitIds(civ(['warrior', 'scout']), units, prepared());
    expect(result.sort()).toEqual(['scout', 'warrior']);
  });
});

function city(id: string, position: { q: number; r: number }): City {
  return { id, position, owner: CIV_ID } as unknown as City;
}

function stateWith(overrides: {
  civId?: string;
  isHuman?: boolean;
  units: Record<string, Unit>;
  cities?: Record<string, City>;
  cityIds?: string[];
}): GameState {
  const civId = overrides.civId ?? CIV_ID;
  return {
    civilizations: {
      [civId]: { ...civ([]), id: civId, isHuman: overrides.isHuman ?? false, cities: overrides.cityIds ?? [] },
    },
    units: overrides.units,
    cities: overrides.cities ?? {},
    map: { width: 40, height: 40, wrapsHorizontally: false, tiles: {}, rivers: [] },
  } as unknown as GameState;
}

describe('computeAdministrativeExploreLeash', () => {
  // #1066 follow-up: `findNearestUnexploredTile`'s bounded BFS gives an idle combat unit
  // real multi-hop lookahead, which lets it wander far enough from its own civilization
  // that `ai-tactics.ts`'s `supportRemainsCohesive` check can never be satisfied again once
  // a war plan needs it (see the design doc's §7.4). This leash bounds ONLY the AI's own
  // administrative idle-explorer case to a sane radius of home; a human player's own
  // auto-explore button must never receive one.
  it('returns null for a human-owned unit', () => {
    const units = { scout: unit('scout', 'scout') };
    const state = stateWith({ isHuman: true, units, cities: { c1: city('c1', { q: 0, r: 0 }) }, cityIds: ['c1'] });
    expect(computeAdministrativeExploreLeash(state, 'scout')).toBeNull();
  });

  it('returns null for an AI civ with no owned city', () => {
    const units = { scout: unit('scout', 'scout') };
    const state = stateWith({ units });
    expect(computeAdministrativeExploreLeash(state, 'scout')).toBeNull();
  });

  it('anchors to the nearest owned city and uses EXPANSION_SEARCH_RADIUS', () => {
    const units = { guard: unit('guard', 'warrior', { position: { q: 10, r: 0 } }) };
    const state = stateWith({
      units,
      cities: { far: city('far', { q: 0, r: 0 }), near: city('near', { q: 9, r: 0 }) },
      cityIds: ['far', 'near'],
    });
    expect(computeAdministrativeExploreLeash(state, 'guard')).toEqual({
      anchor: { q: 9, r: 0 },
      maxDistance: EXPANSION_SEARCH_RADIUS,
    });
  });

  it('gives an AI scout no leash: it is the civ pathfinder, not a soldier a plan must regroup (#1866)', () => {
    const units = { scout: unit('scout', 'scout', { position: { q: 10, r: 0 } }) };
    const state = stateWith({ units, cities: { c1: city('c1', { q: 0, r: 0 }) }, cityIds: ['c1'] });
    expect(computeAdministrativeExploreLeash(state, 'scout')).toBeNull();
  });

  it('returns null for an unknown unit id', () => {
    const state = stateWith({ units: {}, cities: { c1: city('c1', { q: 0, r: 0 }) }, cityIds: ['c1'] });
    expect(computeAdministrativeExploreLeash(state, 'missing')).toBeNull();
  });
});

describe('findLandFrontier (#1866)', () => {
  /** A known map from rows of terrain letters: g grassland, o ocean, . unknown (absent). Row r, column q. */
  function knownMap(rows: string[], wraps = false): { map: GameMap; unexplored: (coord: HexCoord) => boolean } {
    const tiles: GameMap['tiles'] = {};
    const width = rows[0]!.length;
    rows.forEach((row, r) => [...row].forEach((cell, q) => {
      if (cell === '.') return;
      tiles[hexKey({ q, r })] = {
        coord: { q, r }, terrain: cell === 'o' ? 'ocean' : 'grassland', elevation: 'lowland', resource: null,
        improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
    }));
    const map = { width, height: rows.length, wrapsHorizontally: wraps, tiles, rivers: [] } as unknown as GameMap;
    return { map, unexplored: coord => tiles[hexKey(coord)] === undefined };
  }

  it('returns null when every land tile reachable from the origins has only explored neighbours', () => {
    const { map, unexplored } = knownMap(['oooo', 'oggo', 'oooo']);
    expect(findLandFrontier(map, [{ q: 1, r: 1 }], unexplored)).toBeNull();
  });

  it('returns the nearest known land tile with an unexplored neighbour', () => {
    const { map, unexplored } = knownMap(['gggg.', 'ooooo']);
    expect(findLandFrontier(map, [{ q: 0, r: 0 }], unexplored)).toEqual({ q: 3, r: 0 });
  });

  it('ignores a frontier across water', () => {
    const { map, unexplored } = knownMap(['ggoog.', 'ggoogg', 'ggoogg']);
    expect(findLandFrontier(map, [{ q: 0, r: 1 }], unexplored)).toBeNull();
  });

  it('follows horizontal wrap', () => {
    // (0,1)'s western neighbour wraps to the unexplored (4,1); without wrap nothing on column 0 borders it.
    const { map, unexplored } = knownMap(['gooog', 'gooo.', 'goooo'], true);
    expect(findLandFrontier(map, [{ q: 0, r: 2 }], unexplored)).toEqual({ q: 0, r: 1 });
    const flat = knownMap(['gooog', 'gooo.', 'goooo'], false);
    expect(findLandFrontier(flat.map, [{ q: 0, r: 2 }], flat.unexplored)).toBeNull();
  });

  it('returns an origin that is itself a frontier', () => {
    const { map, unexplored } = knownMap(['g.', 'gg']);
    expect(findLandFrontier(map, [{ q: 0, r: 0 }], unexplored)).toEqual({ q: 0, r: 0 });
  });
});
