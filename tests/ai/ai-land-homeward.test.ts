import { describe, expect, it } from 'vitest';
import { owned, ownedDiplomacy } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { rankUnitTacticalActions } from '@/ai/ai-tactics';
import { createNewGame } from '@/core/game-state';
import type { AIStrategicPlan, GameState, HexCoord } from '@/core/types';
import { foundCity } from '@/systems/city-system';
import { hexKey } from '@/systems/hex-utils';
import { createUnit } from '@/systems/unit-lifecycle';

const AI = 'ai-1';
const HUMAN = 'player';

/** ai-1's city at (4,8) and a bay north of it: the only way home from the far shore runs round its west end. */
function acrossTheBay(): GameState {
  const state = createNewGame({
    civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Homeward', seed: 'ai-land-homeward', opponentChallenge: 'standard',
  });
  Object.assign(state, { units: {}, cities: {}, barbarianCamps: {}, minorCivs: {} });
  owned(state, 'map').wrapsHorizontally = false;
  owned(state, 'map').rivers = [];
  for (const tile of Object.values(state.map.tiles)) {
    const bay = tile.coord.q >= 3 && tile.coord.r >= 4 && tile.coord.r <= 5;
    Object.assign(tile, { terrain: bay ? 'coast' : 'grassland', elevation: 'lowland', owner: null, improvement: 'none', resource: null, hasRiver: false });
  }
  for (const civ of Object.values(state.civilizations)) {
    civ.units = [];
    civ.cities = [];
  }
  ownedDiplomacy(fixtureValue(state.civilizations[AI])).atWarWith = [HUMAN];
  ownedDiplomacy(fixtureValue(state.civilizations[HUMAN])).atWarWith = [AI];
  owned(state.civilizations[AI], 'visibility').tiles = Object.fromEntries(
    Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
  const home = foundCity(AI, { q: 4, r: 8 }, state.map, state.idCounters);
  home.id = 'home';
  state.cities.home = home;
  fixtureValue(state.civilizations[AI]).cities.push('home');
  return state;
}

function wounded(state: GameState, position: HexCoord): void {
  state.units.hurt = { ...createUnit('warrior', AI, position, state.idCounters), id: 'hurt', health: 20 };
  fixtureValue(state.civilizations[AI]).units = ['hurt'];
}

const plan: AIStrategicPlan = {
  id: 'siege', actorId: AI, objective: 'capture', target: { kind: 'city', id: 'far', lastKnownPosition: { q: 9, r: 1 } },
  theaterId: 'test', phase: 'attacking', reasonCodes: ['continue-active-war'], commitment: 0.7,
  createdTurn: 0, reconsiderAfterTurn: 10, expiresAfterTurn: 40, lastProgressTurn: 0,
  requiredRoles: { frontline: 1 }, assignedUnitIds: ['hurt'],
};

describe('a wounded land unit walks home (#2210)', () => {
  it('goes round the water between it and its city instead of standing on the shore for good', () => {
    // lh-hotseat-medium: ai-2's warrior stood beside the city it besieged for 70 rounds. Every tile nearer home as the
    // crow flies was sea, so its withdrawal found nowhere to go, and it held one side of the city shut.
    let state = acrossTheBay();
    wounded(state, { q: 6, r: 3 });
    const path: string[] = [];
    for (let round = 0; round < 14; round++) {
      const unit = fixtureValue(state.units.hurt);
      if (hexKey(unit.position) === '4,8') return;
      const best = fixtureValue(rankUnitTacticalActions({ state, actorId: AI, plan, assignedUnitIds: ['hurt'] }, 'hurt')[0]);
      expect(best.action.kind, `${path.join(' ')}: stuck`).toBe('withdraw');
      if (best.action.kind !== 'withdraw') return;
      path.push(hexKey(best.action.destination));
      state = { ...state, units: { ...state.units, hurt: { ...unit, position: { ...best.action.destination } } } };
    }
    throw new Error(`never reached home: ${path.join(' ')}`);
  });

  it('stays put to recover once it stands on its own land', () => {
    const state = acrossTheBay();
    wounded(state, { q: 4, r: 7 });
    fixtureValue(owned(state, 'map').tiles['4,7']).owner = AI;
    const best = fixtureValue(rankUnitTacticalActions({ state, actorId: AI, plan, assignedUnitIds: ['hurt'] }, 'hurt')[0]);
    expect(['rest', 'hold']).toContain(best.action.kind);
  });
});
