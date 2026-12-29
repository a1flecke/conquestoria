import { hexKey } from '@/kernel/hex-utils';
import type { GameState } from '@/core/types';
import { workingStateOf } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { CRISIS_FORCE_OWNER } from '@/kernel/owner-kind';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { registerCrisisForce } from '@/systems/crisis-force-system';
import { getHerdAvoidanceScore, getHerdRoutePresentationForViewer, planHerdRoute, commitHerdRouteForTurn } from '@/systems/stampede-route-system';
import { hexDistance } from '@/kernel/deterministic-hex-plane';

function routeState() {
  const state = createNewGame('rome', 'stampede-route', 'small');
  const target = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
  state.cities[target.id] = target;
  owned(state.civilizations, 'player').cities = [target.id];
  for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
  for (const coord of [{ q: 1, r: 0 }, { q: 2, r: 0 }, { q: 0, r: 1 }]) {
    owned(state, 'map').tiles[`${coord.q},${coord.r}`] = { ...draftOf(fixtureValue(state.map.tiles[`${coord.q},${coord.r}`])), coord, terrain: 'plains' };
  }
  state.units['herd-1'] = {
    ...Object.values(state.units)[0]!, id: 'herd-1', owner: CRISIS_FORCE_OWNER,
    position: { q: 1, r: 0 }, movementPointsLeft: 2,
  };
  return workingStateOf(registerCrisisForce(state, {
    id: 'stampede-1', targetCivId: 'player', severity: 'standard', createdTurn: state.turn, unitIds: ['herd-1'],
  }));
}

describe('stampede route system', () => {
  it('plans two deterministic outward land steps', () => {
    const state = routeState();

    const route = planHerdRoute(state, 'stampede-1', 'herd-1');
    expect(route).toEqual(planHerdRoute(state, 'stampede-1', 'herd-1'));
    expect(route).toMatchObject({ unitId: 'herd-1', committedTurn: state.turn });
    expect(route.steps).toHaveLength(2);
    expect(hexDistance(route.steps[0]!, { q: 0, r: 0 })).toBeGreaterThan(1);
  });

  it('can commit an outward step occupied by a hostile defender for canonical trample combat', () => {
    const state = routeState();
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'ocean';
    owned(state, 'map').tiles['1,0'] = { ...draftOf(state.map.tiles['1,0']!), terrain: 'plains' };
    owned(state, 'map').tiles['2,0'] = { ...draftOf(state.map.tiles['2,0']!), terrain: 'plains' };
    state.units.screen = {
      ...Object.values(state.units).find(unit => unit.type === 'warrior')!,
      id: 'screen', owner: 'player', position: { q: 2, r: 0 },
    };

    expect(planHerdRoute(state, 'stampede-1', 'herd-1').steps[0]).toEqual({ q: 2, r: 0 });
  });

  it('does not route into a legacy stack even when one blocker is hostile', () => {
    const state = routeState();
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'ocean';
    owned(state, 'map').tiles['1,0'] = { ...draftOf(state.map.tiles['1,0']!), terrain: 'plains' };
    owned(state, 'map').tiles['2,0'] = { ...draftOf(state.map.tiles['2,0']!), terrain: 'plains' };
    const template = Object.values(state.units).find(unit => unit.type === 'warrior')!;
    state.units.hostile = { ...template, id: 'hostile', owner: 'player', position: { q: 2, r: 0 } };
    state.units.stacked = { ...template, id: 'stacked', owner: 'player-2', position: { q: 2, r: 0 } };

    expect(planHerdRoute(state, 'stampede-1', 'herd-1').steps).toEqual([]);
  });

  it('never plans a second occupied step after a possible trample', () => {
    const state = routeState();
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'ocean';
    for (const key of ['1,0', '2,0', '3,0']) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'plains' };
    const template = Object.values(state.units).find(unit => unit.type === 'warrior')!;
    state.units.first = { ...template, id: 'first', owner: 'player', position: { q: 2, r: 0 } };
    state.units.second = { ...template, id: 'second', owner: 'player', position: { q: 3, r: 0 } };

    const route = planHerdRoute(state, 'stampede-1', 'herd-1');
    expect(route.steps[0]).toEqual({ q: 2, r: 0 });
    expect(route.steps[1]).not.toEqual({ q: 3, r: 0 });
  });

  it('caps Fort, Citadel, and fortified-screen avoidance at six', () => {
    const state = routeState();
    owned(state, 'map').tiles['2,0'] = { ...draftOf(state.map.tiles['2,0']!), improvement: 'fort', improvementTurnsLeft: 0 };
    state.units.screen = { ...Object.values(state.units).find(unit => unit.type === 'warrior')!, id: 'screen', owner: 'player', position: { q: 2, r: 1 }, isFortified: true };
    state.units.screen2 = { ...state.units.screen, id: 'screen2', position: { q: 1, r: 1 } };

    expect(getHerdAvoidanceScore(state, { q: 2, r: 0 })).toBe(6);
  });

  it('exposes committed routes only to the visible target viewer', () => {
    const state = routeState();
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['1,0'] = 'visible';
    state.civilizations['player-2'] = { ...fixtureValue(state.civilizations.player), id: 'player-2', visibility: { tiles: {} } };
    const committed = commitHerdRouteForTurn(state, 'stampede-1', 'herd-1');
    for (const step of committed.crisisForces!['stampede-1']!.herdRoutes!['herd-1']!.steps) {
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[`${step.q},${step.r}`] = 'visible';
    }

    expect(getHerdRoutePresentationForViewer(committed, 'player').routes).toHaveLength(1);
    expect(getHerdRoutePresentationForViewer(committed, 'player-2').routes).toEqual([]);
  });

  it('does not reveal a committed route tile the target has not earned vision of', () => {
    const state = routeState();
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['1,0'] = 'visible';
    const committed = commitHerdRouteForTurn(state, 'stampede-1', 'herd-1');

    expect(getHerdRoutePresentationForViewer(committed, 'player').routes).toEqual([]);
  });

  it('ignores dead and air-based units in herd avoidance and route legality', () => {
    const state = routeState();
    const template = Object.values(state.units).find(unit => unit.type === 'warrior')!;
    state.units['dead-fort'] = { ...template, id: 'dead-fort', owner: 'player', position: { q: 2, r: 1 }, isFortified: true, health: 0 };
    state.units['air-fort'] = { ...template, id: 'air-fort', owner: 'player', position: { q: 1, r: 1 }, isFortified: true, airBase: { kind: 'city', cityId: 'c1' } };
    expect(getHerdAvoidanceScore(state, { q: 2, r: 0 })).toBe(0);

    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'ocean';
    owned(state, 'map').tiles['1,0'] = { ...draftOf(state.map.tiles['1,0']!), terrain: 'plains' };
    owned(state, 'map').tiles['2,0'] = { ...draftOf(state.map.tiles['2,0']!), terrain: 'plains' };
    state.units['dead-blocker'] = { ...template, id: 'dead-blocker', owner: 'player', position: { q: 2, r: 0 }, health: 0 };
    state.units['air-blocker'] = { ...template, id: 'air-blocker', owner: 'player', position: { q: 2, r: 0 }, airBase: { kind: 'city', cityId: 'c1' } };
    expect(planHerdRoute(state, 'stampede-1', 'herd-1').steps[0]).toEqual({ q: 2, r: 0 });
  });
});

describe('a herd boxed in (#2312)', () => {
  it('walks back out of a pocket and round to open country instead of pacing in it', () => {
    const state = routeState();
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'ocean';
    // A corridor that leads away from the city and ends, and the real way out beside it, which first turns back.
    const pocket = ['1,0', '2,0', '3,0'];
    const wayOut = ['1,1', '0,2', '0,3', '0,4', '0,5', '0,6', '0,7'];
    for (const key of [...pocket, ...wayOut]) owned(state, 'map').tiles[key]!.terrain = 'plains';
    owned(state.units, 'herd-1').position = { q: 3, r: 0 };

    let current: GameState = state;
    const visited: string[] = [];
    for (let turn = 0; turn < 8; turn++) {
      const last = planHerdRoute(current, 'stampede-1', 'herd-1').steps.at(-1);
      if (!last) break;
      visited.push(hexKey(last));
      current = { ...current, turn: current.turn + 1, units: { ...current.units, 'herd-1': { ...current.units['herd-1']!, position: last } } };
    }

    expect(visited.some(key => hexDistance(current.map.tiles[key]!.coord, { q: 0, r: 0 }) >= 5)).toBe(true);
    expect(new Set(visited.slice(0, 4)).size).toBe(Math.min(4, visited.length));
  });

  it('ignores non-finite turns on commit and hides routes for eliminated viewers or dead herd units', () => {
    const state = routeState();
    const nanTurn = { ...state, turn: Number.NaN };
    expect(commitHerdRouteForTurn(nanTurn, 'stampede-1', 'herd-1')).toBe(nanTurn);

    const committed = commitHerdRouteForTurn(state, 'stampede-1', 'herd-1');
    const deadUnitState: GameState = {
      ...committed,
      units: { ...committed.units, 'herd-1': { ...committed.units['herd-1']!, health: 0 } },
    };
    expect(getHerdRoutePresentationForViewer(deadUnitState, 'player').routes).toEqual([]);

    const elimViewerState: GameState = {
      ...committed,
      civilizations: {
        ...committed.civilizations,
        player: { ...committed.civilizations.player!, isEliminated: true },
      },
    };
    expect(getHerdRoutePresentationForViewer(elimViewerState, 'player').routes).toEqual([]);
  });
});
