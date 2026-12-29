import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import {
  processAIUpgrades,
} from '@/engine/ai/ai-upgrades';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { createNewGame } from '@/engine/setup/game-state';
import { createEmptyMajorCivPlanPortfolio } from '@/domain/civs/empty-opponent-ai-state.catalog';
import type { GameState, HexCoord, UnitType } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { EventBus } from '@/kernel/event-bus';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { hexKey } from '@/kernel/hex-utils';
import * as pathfindingModule from '@/domain/units/pathfinding.queries';
import * as movement from '@/domain/units/movement.commands';
import * as movementValidationQueries from '@/domain/units/movement-validation.queries';
import { owned, ownedOpponentAI } from '../../helpers/owned-state';

const AI = 'ai-1';

function setup(challenge: 'explorer' | 'standard' | 'veteran' = 'veteran') {
  const state = createNewGame({
    civType: 'rome',
    mapSize: 'small',
    opponentCount: 1,
    gameTitle: 'AI upgrades',
    seed: `ai-upgrades-${challenge}`,
    opponentChallenge: challenge,
  });
  state.turn = 20;
  state.opponentChallenge = challenge;
  const civ = owned(state.civilizations, AI);
  state.units = {};
  state.cities = {};
  fixtureValue(civ).units = [];
  fixtureValue(civ).cities = [];
  fixtureValue(civ).gold = 500;
  owned(fixtureValue(civ), 'techState').completed = ['espionage-scouting', 'espionage-informants'];
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    tile.terrain = 'grassland';
    tile.owner = null;
  }
  const portfolio = createEmptyMajorCivPlanPortfolio();
  ownedOpponentAI(state).majorCivs[AI] = portfolio;
  return state;
}

function addCity(state: WorkingState, id: string, position: HexCoord) {
  const city = foundCity(AI, position, state.map, state.idCounters);
  city.id = id;
  state.cities[id] = city;
  owned(state.civilizations, AI).cities.push(id);
  fixtureValue(owned(state, 'map').tiles[hexKey(position)]).owner = AI;
  return city;
}

function addObsolete(
  state: WorkingState,
  id: string,
  position: HexCoord,
  overrides: Partial<ReturnType<typeof createUnit>> = {},
) {
  const unit = {
    ...createUnit('spy_scout', AI, position, state.idCounters),
    id,
    experience: 30,
    ...overrides,
  };
  state.units[id] = unit;
  owned(state.civilizations, AI).units.push(id);
  return unit;
}

function prepared(state: GameState) {
  const value = prepareMajorCivStrategicPlan(state, AI);
  value.portfolio = fixtureValue(state.opponentAI!.majorCivs[AI]);
  value.assignments.portfolio = value.portfolio;
  return value;
}

describe('AI modernization', () => {
  it('upgrades an obsolete veteran in a safe friendly city', () => {
    const state = setup();
    const city = addCity(state, 'safe-city', { q: 0, r: 0 });
    addObsolete(state, 'veteran', city.position);
    const before = structuredClone(state);

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(state).toEqual(before);
    expect(result.upgradedUnitIds).toEqual(['veteran']);
    expect(result.state.units.veteran).toMatchObject({
      type: 'spy_informant',
      health: 100,
      hasActed: true,
    });
    expect(fixtureValue(result.state.civilizations[AI]).gold).toBe(475);
  });

  it('preserves a recovery-reserved unit and its existing upgrade route', () => {
    const state = setup();
    const city = addCity(state, 'safe-city', { q: 0, r: 0 });
    addObsolete(state, 'veteran', city.position);
    fixtureValue(ownedOpponentAI(state).majorCivs[AI]).upgradeRoutesByUnitId.veteran = {
      cityId: city.id,
      createdTurn: state.turn - 1,
    };

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus(), {
      excludedUnitIds: new Set(['veteran']),
    });

    expect(result.upgradedUnitIds).toEqual([]);
    expect(result.routedUnitIds).toEqual([]);
    expect(fixtureValue(result.state.units.veteran).type).toBe('spy_scout');
    expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.veteran)
      .toEqual({ cityId: city.id, createdTurn: state.turn - 1 });
  });

  it('does not spend the emergency treasury reserve', () => {
    const state = setup();
    const city = addCity(state, 'safe-city', { q: 0, r: 0 });
    addObsolete(state, 'veteran', city.position);
    owned(state.civilizations, AI).gold = 25;

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(result.upgradedUnitIds).toEqual([]);
    expect(fixtureValue(result.state.civilizations[AI]).gold).toBe(25);
  });

  it.each([false, true])('does not send an exhausted unit to the move executor (persisted=%s)', persisted => {
    const state = setup();
    addCity(state, 'home', { q: 2, r: 0 });
    addObsolete(state, 'traveler', { q: 0, r: 0 }, { movementPointsLeft: 0, hasMoved: true });
    const routes = fixtureValue(ownedOpponentAI(state).majorCivs[AI]).upgradeRoutesByUnitId;
    if (persisted) routes.traveler = { cityId: 'home', createdTurn: 18 };
    const plan = prepared(state);
    const executor = vi.spyOn(movement, 'executeUnitMove');
    try {
      const result = processAIUpgrades(state, AI, plan, new EventBus());
      expect(result.routedUnitIds).toEqual([]);
      expect(executor).not.toHaveBeenCalled();
      expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId).toEqual(routes);
      owned(result.state.units, 'traveler').movementPointsLeft = 2;
      owned(result.state.units, 'traveler').hasMoved = false;
      const refreshed = processAIUpgrades(result.state, AI, plan, new EventBus());
      expect(refreshed.routedUnitIds).toEqual(['traveler']);
    } finally {
      executor.mockRestore();
    }
  });

  it('routes around a visible camp on the first step of an upgrade trip', () => {
    const state = setup();
    addCity(state, 'home', { q: 2, r: 0 });
    addObsolete(state, 'traveler', { q: 0, r: 0 });
    const position = { q: 1, r: 0 };
    owned(owned(state.civilizations, AI), 'visibility').tiles[hexKey(position)] = 'visible';
    state.barbarianCamps.camp = { id: 'camp', position, strength: 4, spawnCooldown: 3 };
    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());
    expect(result.routedUnitIds).toEqual(['traveler']);
    expect(fixtureValue(result.state.units.traveler).position).not.toEqual(position);
  });

  it('routes to the nearest safe reachable city with stable ID tie-breaking', () => {
    const state = setup();
    addCity(state, 'city-b', { q: 2, r: 0 });
    addCity(state, 'city-a', { q: 0, r: 2 });
    addObsolete(state, 'traveler', { q: 0, r: 0 });

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(fixtureValue(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.traveler).cityId)
      .toBe('city-a');
    expect(fixtureValue(result.state.units.traveler).position).not.toEqual({ q: 0, r: 0 });
    expect(fixtureValue(result.state.units.traveler).position).not.toEqual({ q: 0, r: 2 });
  });

  it('keeps a new trip for next turn when the unit cannot afford its first step now (#1934)', () => {
    // The first step was tried and refused, and the refusal dropped the trip: lh-standard-medium, three a campaign.
    const state = setup();
    addCity(state, 'city-a', { q: 0, r: 3 });
    addObsolete(state, 'traveler', { q: 0, r: 0 }, { movementPointsLeft: 0.5, hasMoved: true });
    const moves = vi.spyOn(movement, 'executeUnitMove');

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(fixtureValue(result.state.opponentAI?.majorCivs[AI]).upgradeRoutesByUnitId.traveler?.cityId).toBe('city-a');
    expect(fixtureValue(result.state.units.traveler).position).toEqual({ q: 0, r: 0 });
    expect(moves.mock.results.filter(call => call.type === 'return' && !call.value.ok)).toEqual([]);
    moves.mockRestore();
  });

  it('keeps a persisted trip when the unit cannot afford its next step now (#1934)', () => {
    const state = setup();
    addCity(state, 'city-a', { q: 0, r: 3 });
    addObsolete(state, 'traveler', { q: 0, r: 0 }, { movementPointsLeft: 0.5, hasMoved: true });
    fixtureValue(ownedOpponentAI(state).majorCivs[AI]).upgradeRoutesByUnitId.traveler = { cityId: 'city-a', createdTurn: 18 };

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(fixtureValue(result.state.opponentAI?.majorCivs[AI]).upgradeRoutesByUnitId.traveler)
      .toEqual({ cityId: 'city-a', createdTurn: 18 });
    expect(fixtureValue(result.state.units.traveler).position).toEqual({ q: 0, r: 0 });
  });

  it.each([['a new trip', false], ['a trip already under way', true]])('stops exploring for %s: the order walked it back every round (#1934)', (_name, underWay) => {
    const state = setup();
    addCity(state, 'city-a', { q: 0, r: 3 });
    addObsolete(state, 'traveler', { q: 0, r: 0 }, {
      automation: { mode: 'auto-explore', startedTurn: 10, lastTargets: [] },
    });
    if (underWay) {
      fixtureValue(ownedOpponentAI(state).majorCivs[AI]).upgradeRoutesByUnitId.traveler = { cityId: 'city-a', createdTurn: 18 };
    }

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(fixtureValue(result.state.opponentAI?.majorCivs[AI]).upgradeRoutesByUnitId.traveler).toBeDefined();
    expect(fixtureValue(result.state.units.traveler).automation).toBeUndefined();
  });

  it('sends no unit aboard a transport on an upgrade trip: it cannot walk until it lands (#1934)', () => {
    // lh-standard-medium: a cannon aboard a transport was given a trip, its first step refused, the trip dropped.
    const state = setup();
    addCity(state, 'city-a', { q: 0, r: 3 });
    const ship = { ...createUnit('transport', AI, { q: 0, r: 0 }, state.idCounters), id: 'ship', cargoUnitIds: ['traveler'] };
    state.units.ship = ship;
    owned(state.civilizations, AI).units.push('ship');
    addObsolete(state, 'traveler', { q: 0, r: 0 }, { transportId: 'ship' });
    const walks = vi.spyOn(movement, 'executeUnitMove');
    const asks = vi.spyOn(movementValidationQueries, 'resolveUnitMoveIntent');

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(fixtureValue(result.state.opponentAI?.majorCivs[AI]).upgradeRoutesByUnitId.traveler).toBeUndefined();
    for (const spy of [walks, asks]) {
      expect(spy.mock.calls.filter(call => call[1] === 'traveler')).toEqual([]);
      spy.mockRestore();
    }
  });

  it('retains a valid persisted route without oscillating destinations', () => {
    const state = setup();
    addCity(state, 'city-a', { q: 0, r: 2 });
    addCity(state, 'city-b', { q: 2, r: 0 });
    addObsolete(state, 'traveler', { q: 0, r: 0 });
    fixtureValue(ownedOpponentAI(state).majorCivs[AI]).upgradeRoutesByUnitId.traveler = {
      cityId: 'city-b',
      createdTurn: 18,
    };

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.traveler)
      .toEqual({ cityId: 'city-b', createdTurn: 18 });
  });

  describe('#1865 -- a persisted trip is followed only while it fits the follow-up limit', () => {
    // spy_scout has movementPoints 2: the follow-up limit of 9 rounds is 18 movement points, the
    // acceptance rule for a new trip is 6 rounds (12 points). On grassland a step costs 1.
    it('drops a trip whose remaining route exceeds 9 turns and re-plans to a near city the same turn', () => {
      const state = setup();
      addCity(state, 'far-city', { q: 0, r: 20 });
      addCity(state, 'near-city', { q: 2, r: 0 });
      addObsolete(state, 'traveler', { q: 0, r: 0 });
      fixtureValue(ownedOpponentAI(state).majorCivs[AI]).upgradeRoutesByUnitId.traveler = {
        cityId: 'far-city',
        createdTurn: 5,
      };

      const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

      expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.traveler)
        .toEqual({ cityId: 'near-city', createdTurn: 20 });
      expect(result.routedUnitIds).toEqual(['traveler']);
    });

    it('drops an over-long trip even when no other city is in reach', () => {
      const state = setup();
      addCity(state, 'far-city', { q: 0, r: 20 });
      addObsolete(state, 'traveler', { q: 0, r: 0 });
      fixtureValue(ownedOpponentAI(state).majorCivs[AI]).upgradeRoutesByUnitId.traveler = {
        cityId: 'far-city',
        createdTurn: 5,
      };

      const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

      expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId).toEqual({});
      expect(fixtureValue(result.state.units.traveler).position).toEqual({ q: 0, r: 0 });
    });

    it('keeps following a trip longer than the 6-turn acceptance rule but within 9 turns', () => {
      const state = setup();
      addCity(state, 'far-city', { q: 0, r: 16 });
      addCity(state, 'near-city', { q: 2, r: 0 });
      addObsolete(state, 'traveler', { q: 0, r: 0 });
      fixtureValue(ownedOpponentAI(state).majorCivs[AI]).upgradeRoutesByUnitId.traveler = {
        cityId: 'far-city',
        createdTurn: 5,
      };

      const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

      expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.traveler)
        .toEqual({ cityId: 'far-city', createdTurn: 5 });
      expect(result.routedUnitIds).toEqual(['traveler']);
    });
  });

  it('does not route when the destination is threatened, unreachable, too far, or the unit is plan-assigned', () => {
    const state = setup();
    addCity(state, 'far-city', { q: 15, r: 0 });
    addObsolete(state, 'traveler', { q: 0, r: 0 });
    const plan = prepared(state);
    plan.assignments.assignmentsByPlanId = { active: ['traveler'] };

    const result = processAIUpgrades(state, AI, plan, new EventBus());

    expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId)
      .toEqual({});
  });

  it('does not create a route through an illegal path', () => {
    const state = setup();
    addCity(state, 'safe-city', { q: 3, r: 0 });
    addObsolete(state, 'traveler', { q: 0, r: 0 });
    for (const key of Object.keys(state.map.tiles)) {
      if (key !== hexKey({ q: 0, r: 0 }) && key !== hexKey({ q: 3, r: 0 })) {
        delete owned(state, 'map').tiles[key];
      }
    }

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId)
      .toEqual({});
  });

  it('does not upgrade bomber to stealth_bomber in a city without stealth_airbase', () => {
    const state = setup();
    const city = addCity(state, 'safe-city', { q: 0, r: 0 });
    owned(owned(state.civilizations, AI), 'techState').completed.push('nuclear-weapons', 'stealth-technology');
    addObsolete(state, 'flyer', city.position, { type: 'bomber' as UnitType });

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(result.upgradedUnitIds).toEqual([]);
    expect(fixtureValue(result.state.units.flyer).type).toBe('bomber');
  });

  it('does not route a bomber toward a safe city that lacks stealth_airbase', () => {
    const state = setup();
    addCity(state, 'no-airbase-city', { q: 2, r: 0 });
    owned(owned(state.civilizations, AI), 'techState').completed.push('nuclear-weapons', 'stealth-technology');
    addObsolete(state, 'flyer', { q: 0, r: 0 }, { type: 'bomber' as UnitType });

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId).toEqual({});
    expect(result.routedUnitIds).toEqual([]);
  });

  it('routes a bomber toward a safe city that has stealth_airbase', () => {
    const state = setup();
    const city = addCity(state, 'airbase-city', { q: 2, r: 0 });
    city.buildings = [...city.buildings, 'stealth_airbase'];
    owned(owned(state.civilizations, AI), 'techState').completed.push('nuclear-weapons', 'stealth-technology');
    addObsolete(state, 'flyer', { q: 0, r: 0 }, { type: 'bomber' as UnitType });

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.flyer?.cityId)
      .toBe('airbase-city');
  });

  it('upgrades bomber to stealth_bomber once the city has stealth_airbase', () => {
    const state = setup();
    const city = addCity(state, 'safe-city', { q: 0, r: 0 });
    city.buildings = [...city.buildings, 'stealth_airbase'];
    owned(owned(state.civilizations, AI), 'techState').completed.push('nuclear-weapons', 'stealth-technology');
    addObsolete(state, 'flyer', city.position, { type: 'bomber' as UnitType });

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(result.upgradedUnitIds).toEqual(['flyer']);
    expect(fixtureValue(result.state.units.flyer).type).toBe('stealth_bomber');
  });

  it('does not gold-upgrade an archer into a crossbowman when the civ has no Copper', () => {
    const state = setup();
    const city = addCity(state, 'safe-city', { q: 0, r: 0 });
    owned(owned(state.civilizations, AI), 'techState').completed.push('archery', 'tactics');
    addObsolete(state, 'archer-1', city.position, { type: 'archer' as UnitType });

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(result.upgradedUnitIds).toEqual([]);
    expect(fixtureValue(result.state.units['archer-1']).type).toBe('archer');
  });

  it('clears a route after arrival and successful upgrade', () => {
    const state = setup();
    const city = addCity(state, 'safe-city', { q: 0, r: 0 });
    addObsolete(state, 'traveler', city.position);
    fixtureValue(ownedOpponentAI(state).majorCivs[AI]).upgradeRoutesByUnitId.traveler = {
      cityId: city.id,
      createdTurn: 18,
    };

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(result.upgradedUnitIds).toContain('traveler');
    expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.traveler)
      .toBeUndefined();
  });

  it.each([
    ['explorer', 1],
    ['standard', 2],
    ['veteran', 3],
  ] as const)('caps %s upgrades at %i per round', (challenge, cap) => {
    const state = setup(challenge);
    const city = addCity(state, 'safe-city', { q: 0, r: 0 });
    for (let index = 0; index < 4; index++) {
      addObsolete(state, `unit-${index}`, city.position);
    }

    const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

    expect(result.upgradedUnitIds).toHaveLength(cap);
  });

  describe('#1069 -- destination search skips guaranteed-out-of-range cities before pathfinding', () => {
    it('does not call findPath for a destination beyond the 6-round distance cap', () => {
      const state = setup();
      // spy_scout has movementPoints: 2, so the existing `rounds <= 6` cap allows at most
      // 12 hex steps. Distance from (0,0) to (15,0) is 15 (no wrap benefit on a small/30-wide
      // map: min(15, 30-15) = 15) -- guaranteed to fail `rounds <= 6` no matter what the real
      // path looks like.
      addCity(state, 'far-city', { q: 15, r: 0 });
      addObsolete(state, 'traveler', { q: 0, r: 0 });
      // `prepared(state)` runs its own strategic-planning pathfinding (objective scoring,
      // exploration) unrelated to upgrade routing -- spy only around processAIUpgrades itself.
      const plan = prepared(state);
      const findPathSpy = vi.spyOn(pathfindingModule, 'findPath');

      processAIUpgrades(state, AI, plan, new EventBus());

      expect(findPathSpy).not.toHaveBeenCalled();
      findPathSpy.mockRestore();
    });

    it('still routes to a nearby safe city when a farther one is also eligible, without pathfinding to the far one', () => {
      const state = setup();
      addCity(state, 'near-city', { q: 2, r: 0 });
      addCity(state, 'far-city', { q: 15, r: 0 });
      addObsolete(state, 'traveler', { q: 0, r: 0 });
      const plan = prepared(state);
      const findPathSpy = vi.spyOn(pathfindingModule, 'findPath');

      const result = processAIUpgrades(state, AI, plan, new EventBus());

      expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.traveler?.cityId)
        .toBe('near-city');
      const calledTargets = findPathSpy.mock.calls.map(call => call[1]);
      expect(calledTargets).not.toContainEqual({ q: 15, r: 0 });
      findPathSpy.mockRestore();
    });
  });
  describe('#1864 -- trip length is judged in movement points, not steps', () => {
    // spy_scout: movementPoints 2, hills cost 2 per step. 6 turns = 12 points, 9 turns = 18.
    function hillsEverywhere(state: GameState) {
      for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'hills';
    }

    it('refuses a new trip of 12 hill steps (24 points), which counted as 6 turns by steps', () => {
      const state = setup();
      hillsEverywhere(state);
      addCity(state, 'hill-city', { q: 0, r: 12 });
      addObsolete(state, 'traveler', { q: 0, r: 0 });

      const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

      expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId).toEqual({});
      expect(result.routedUnitIds).toEqual([]);
    });

    it('accepts a new trip of 6 hill steps (12 points)', () => {
      const state = setup();
      hillsEverywhere(state);
      addCity(state, 'hill-city', { q: 0, r: 6 });
      addObsolete(state, 'traveler', { q: 0, r: 0 });

      const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

      expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.traveler?.cityId)
        .toBe('hill-city');
    });

    it('prefers the city fewer turns away by cost over the one fewer steps away', () => {
      const state = setup();
      // Hills everywhere except a grassland strip east. The hill city is 3 steps away (6 points,
      // 3 turns); the plain city is 4 steps away (4 points, 2 turns). By steps both were 2 turns
      // and the shorter path, the hill city, won.
      hillsEverywhere(state);
      for (let q = 1; q <= 4; q++) fixtureValue(owned(state, 'map').tiles[hexKey({ q, r: 0 })]).terrain = 'grassland';
      addCity(state, 'hill-city', { q: 0, r: 3 });
      addCity(state, 'plain-city', { q: 4, r: 0 });
      addObsolete(state, 'traveler', { q: 0, r: 0 });

      const result = processAIUpgrades(state, AI, prepared(state), new EventBus());

      expect(fixtureValue(result.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.traveler?.cityId)
        .toBe('plain-city');
    });

    it('drops a persisted trip of 10 hill steps (20 points) and keeps one of 8 (16 points)', () => {
      const far = setup();
      hillsEverywhere(far);
      addCity(far, 'hill-city', { q: 0, r: 10 });
      addObsolete(far, 'traveler', { q: 0, r: 0 });
      fixtureValue(ownedOpponentAI(far).majorCivs[AI]).upgradeRoutesByUnitId.traveler = { cityId: 'hill-city', createdTurn: 5 };

      const dropped = processAIUpgrades(far, AI, prepared(far), new EventBus());
      expect(fixtureValue(dropped.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId).toEqual({});

      const near = setup();
      hillsEverywhere(near);
      addCity(near, 'hill-city', { q: 0, r: 8 });
      addObsolete(near, 'traveler', { q: 0, r: 0 });
      fixtureValue(ownedOpponentAI(near).majorCivs[AI]).upgradeRoutesByUnitId.traveler = { cityId: 'hill-city', createdTurn: 5 };

      const kept = processAIUpgrades(near, AI, prepared(near), new EventBus());
      expect(fixtureValue(kept.state.opponentAI!.majorCivs[AI]).upgradeRoutesByUnitId.traveler)
        .toEqual({ cityId: 'hill-city', createdTurn: 5 });
      expect(kept.routedUnitIds).toEqual(['traveler']);
    });
  });
});
