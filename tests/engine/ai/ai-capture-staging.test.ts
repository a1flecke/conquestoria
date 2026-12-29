import type { WorkingState } from '@/core/working-state';
import { owned, ownedAll } from '../../helpers/owned-state';
import { describe, expect, it } from 'vitest';
import { captureRallyPoint, captureStagingPoint, stagedUnitIds, CAPTURE_STAGING_RADIUS } from '@/engine/ai/ai-capture-staging';
import { createNewGame } from '@/engine/setup/game-state';
import type { AIStrategicPlan, HexCoord } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { aimAt, type PlanOverrides } from '../../helpers/ai-plan-fixture';

const AI = 'ai-1';
const HUMAN = 'player';

function landState(): WorkingState {
  const state = createNewGame({ civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Staging', seed: 'staging' });
  state.units = {};
  state.cities = {};
  owned(state, 'map').wrapsHorizontally = false;
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    tile.terrain = 'grassland';
    tile.regionKey = 'continent-0';
    tile.owner = null;
  }
  for (const civ of ownedAll(state.civilizations)) {
    civ.units = [];
    civ.cities = [];
  }
  return state;
}

function addCity(state: WorkingState, id: string, owner: string, position: HexCoord): void {
  const city = foundCity(owner, position, state.map, state.idCounters);
  city.id = id;
  state.cities[id] = city;
  owned(state.civilizations, owner).cities.push(id);
}

function addUnit(state: WorkingState, id: string, position: HexCoord, type: 'warrior' | 'archer' = 'warrior'): void {
  state.units[id] = { ...createUnit(type, AI, position, state.idCounters), id };
  owned(state.civilizations, AI).units.push(id);
}

function capturePlan(target: HexCoord, overrides: PlanOverrides = {}): AIStrategicPlan {
  const { objective, target: aim = { kind: 'city', id: 'enemy-city', lastKnownPosition: target }, ...details } = overrides;
  return {
    id: 'plan', actorId: AI, ...aimAt(aim, objective),
    theaterId: 'local:test', phase: 'mobilizing', reasonCodes: ['continue-active-war'], commitment: 0.7,
    createdTurn: 1, reconsiderAfterTurn: 4, expiresAfterTurn: 13, lastProgressTurn: 1,
    requiredRoles: { frontline: 2, capture: 1 }, assignedUnitIds: [],
    ...details,
  };
}

describe('captureStagingPoint (#1934)', () => {
  it('is the own city nearest the target on the target\'s landmass', () => {
    const state = landState();
    addCity(state, 'far', AI, { q: 0, r: 2 });
    addCity(state, 'near', AI, { q: 6, r: 2 });
    addCity(state, 'enemy-city', HUMAN, { q: 14, r: 2 });

    expect(captureStagingPoint(state, capturePlan({ q: 14, r: 2 }))).toEqual({ q: 6, r: 2 });
  });

  it('skips an own city on another landmass', () => {
    const state = landState();
    addCity(state, 'home', AI, { q: 0, r: 2 });
    addCity(state, 'island', AI, { q: 10, r: 2 });
    owned(state, 'map').tiles[hexKey({ q: 10, r: 2 })]!.regionKey = 'island-1';
    addCity(state, 'enemy-city', HUMAN, { q: 14, r: 2 });

    expect(captureStagingPoint(state, capturePlan({ q: 14, r: 2 }))).toEqual({ q: 0, r: 2 });
  });

  it('has none across water, or for another objective', () => {
    const state = landState();
    addCity(state, 'home', AI, { q: 0, r: 2 });
    owned(state, 'map').tiles[hexKey({ q: 14, r: 2 })]!.regionKey = 'island-1';

    expect(captureStagingPoint(state, capturePlan({ q: 14, r: 2 }))).toBeUndefined();
    expect(captureStagingPoint(state, capturePlan({ q: 6, r: 2 }, { objective: 'raid' }))).toBeUndefined();
    expect(captureStagingPoint(state, capturePlan({ q: 6, r: 2 }, {
      objective: 'expand', target: { kind: 'region', id: 'site', anchor: { q: 6, r: 2 } },
    }))).toBeUndefined();
  });
});

describe('stagedUnitIds (#1934)', () => {
  it('keeps the land units within the staging radius', () => {
    const state = landState();
    const stage = { q: 6, r: 2 };
    addUnit(state, 'at-stage', stage);
    addUnit(state, 'edge', { q: 6 + CAPTURE_STAGING_RADIUS, r: 2 });
    addUnit(state, 'ahead', { q: 12, r: 2 });

    expect(stagedUnitIds(state, stage, ['at-stage', 'edge', 'ahead', 'gone'])).toEqual(['at-stage', 'edge']);
  });
});

describe('captureRallyPoint (#1934)', () => {
  function rallyState(): WorkingState {
    const state = landState();
    addCity(state, 'home', AI, { q: 0, r: 2 });
    addCity(state, 'enemy-city', HUMAN, { q: 14, r: 2 });
    return state;
  }
  const plan = () => capturePlan({ q: 14, r: 2 }, { requiredRoles: { frontline: 2 } });

  it('lets a complete force that is together go on from wherever it stands', () => {
    const state = rallyState();
    addUnit(state, 'a', { q: 11, r: 2 });
    addUnit(state, 'b', { q: 11 - 2 * CAPTURE_STAGING_RADIUS, r: 2 });

    expect(captureRallyPoint(state, plan(), ['a', 'b'])).toBeUndefined();
  });

  it('gathers a scattered force at the staging city', () => {
    const state = rallyState();
    addUnit(state, 'a', { q: 12, r: 2 });
    addUnit(state, 'b', { q: 12 - 2 * CAPTURE_STAGING_RADIUS - 1, r: 2 });

    expect(captureRallyPoint(state, plan(), ['a', 'b'])).toEqual({ q: 0, r: 2 });
  });

  it('gathers a force still short of its roles, even a lone unit', () => {
    const state = rallyState();
    addUnit(state, 'a', { q: 12, r: 2 });

    expect(captureRallyPoint(state, plan(), ['a'])).toEqual({ q: 0, r: 2 });
  });
});
