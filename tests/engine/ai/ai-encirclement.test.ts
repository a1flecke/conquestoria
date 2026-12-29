import type { WorkingState } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import { owned, ownedAll, ownedDiplomacy } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { getEncirclingRoute } from '@/engine/ai/ai-encirclement';
import { createOperationalRouting } from '@/engine/ai/ai-operational-routing';
import { rankUnitTacticalActions } from '@/engine/ai/ai-tactics';
import { createNewGame } from '@/engine/setup/game-state';
import type { AIStrategicPlan, GameState, HexCoord } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { aimAt, type PlanOverrides } from '../../helpers/ai-plan-fixture';

const AI = 'ai-1';
const HUMAN = 'player';
const CITY: HexCoord = { q: 6, r: 6 };

/** #2210: a garrisoned city on open ground, reached from the west, with the AI at war with its owner. */
function siege(): WorkingState {
  const state = createNewGame({
    civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Encirclement', seed: 'ai-encirclement', opponentChallenge: 'veteran',
  });
  state.units = {};
  state.cities = {};
  owned(state, 'map').wrapsHorizontally = false;
  owned(state, 'map').rivers = [];
  for (const tile of Object.values(state.map.tiles)) {
    Object.assign(tile, { terrain: 'grassland', elevation: 'lowland', owner: null, improvement: 'none', resource: null, hasRiver: false });
  }
  for (const civ of ownedAll(state.civilizations)) {
    civ.units = [];
    civ.cities = [];
  }
  ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [HUMAN];
  ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [AI];
  owned(owned(state.civilizations, AI), 'visibility').tiles = Object.fromEntries(
    Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
  const city = foundCity(HUMAN, CITY, state.map, state.idCounters);
  city.id = 'target';
  state.cities.target = city;
  owned(state.civilizations, HUMAN).cities.push('target');
  place(state, 'garrison', HUMAN, CITY);
  return state;
}

function place(state: WorkingState, id: string, owner: string, position: HexCoord): void {
  state.units[id] = { ...createUnit('warrior', owner, position, state.idCounters), id };
  owned(state.civilizations, owner).units.push(id);
}

function capture(unitIds: string[], overrides: PlanOverrides = {}): AIStrategicPlan {
  const { objective, target = { kind: 'city', id: 'target', lastKnownPosition: CITY }, ...details } = overrides;
  return {
    id: 'siege-plan', actorId: AI, ...aimAt(target, objective),
    theaterId: 'test', phase: 'attacking', reasonCodes: ['continue-active-war'], commitment: 0.7,
    createdTurn: 0, reconsiderAfterTurn: 10, expiresAfterTurn: 40, lastProgressTurn: 0,
    requiredRoles: { frontline: 2, capture: 1 }, assignedUnitIds: unitIds, ...details,
  };
}

function bestAction(state: GameState, plan: AIStrategicPlan, unitId: string) {
  return fixtureValue(rankUnitTacticalActions({ state, actorId: AI, plan, assignedUnitIds: plan.assignedUnitIds }, unitId)[0]).action;
}

describe('a siege surrounds the city instead of queueing behind the first attacker (#2210)', () => {
  it('sends the second attacker to a free tile beside the city when a friend holds the end of its way', () => {
    const state = siege();
    place(state, 'first', AI, { q: 5, r: 6 });
    place(state, 'second', AI, { q: 4, r: 6 });
    const action = bestAction(state, capture(['first', 'second']), 'second');
    expect(action.kind).toBe('move');
    if (action.kind !== 'move') return;
    // One step nearer a free side of the city, not onto the friend and not away from the fight.
    expect(hexKey(action.destination)).not.toBe('5,6');
    expect(mapDistance(state.map, action.destination, CITY)).toBeLessThanOrEqual(2);

    owned(state.units, 'second').position = { q: 4, r: 7 };
    const close = bestAction(state, capture(['first', 'second']), 'second');
    expect(close.kind).toBe('move');
    if (close.kind !== 'move') return;
    expect(mapDistance(state.map, close.destination, CITY)).toBe(1);
    expect(hexKey(close.destination)).not.toBe('5,6');
  });

  it('waits behind the friend when the city really has one approach', () => {
    const state = siege();
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (mapDistance(state.map, tile.coord, CITY) === 1 && hexKey(tile.coord) !== '5,6') tile.terrain = 'ocean';
    }
    place(state, 'first', AI, { q: 5, r: 6 });
    place(state, 'second', AI, { q: 4, r: 6 });
    expect(bestAction(state, capture(['first', 'second']), 'second').kind).toBe('hold');
  });

  it('is asked for only by a land attacker whose own way in is taken', () => {
    const state = siege();
    place(state, 'first', AI, { q: 5, r: 6 });
    place(state, 'second', AI, { q: 4, r: 6 });
    const plan = capture(['first', 'second']);
    const second = fixtureValue(state.units.second);
    const route = (candidate: AIStrategicPlan, unit = second) =>
      getEncirclingRoute(state, candidate, unit, createOperationalRouting());
    expect(route(plan)?.at(-1)).toEqual(CITY);
    // Beside the city already, it attacks from where it stands.
    expect(route(plan, fixtureValue(state.units.first))).toBeNull();
    expect(route(capture(['first', 'second'], { objective: 'defend' }))).toBeNull();
    // With the way in free, the ordinary route stands.
    owned(state.units, 'first').position = { q: 2, r: 6 };
    expect(route(plan)).toBeNull();
    // A dead friendly unit on the approach tile does not block the direct route either.
    owned(state.units, 'first').position = { q: 5, r: 6 };
    owned(state.units, 'first').health = 0;
    expect(route(plan)).toBeNull();
  });

  it('never walks far round: a free side only a long march away is left to the friend in front', () => {
    const state = siege();
    // A channel west of the city with one crossing: the open side is reached only by walking round its end.
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (tile.coord.q === 5 && hexKey(tile.coord) !== '5,6' && tile.coord.r > 0) tile.terrain = 'ocean';
    }
    place(state, 'first', AI, { q: 5, r: 6 });
    place(state, 'second', AI, { q: 4, r: 6 });
    expect(getEncirclingRoute(state, capture(['first', 'second']), fixtureValue(state.units.second), createOperationalRouting()))
      .toBeNull();
  });
});
