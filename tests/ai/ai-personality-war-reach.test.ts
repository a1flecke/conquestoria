import { describe, expect, it } from 'vitest';
import {
  getWarTravelTurnLimit,
  hasReadyAmphibiousCapture,
  PERSONALITY_WAR_MAX_TRAVEL_TURNS,
} from '@/ai/ai-amphibious-routing';
import { choosePrimaryObjective, scoreObjectiveCandidate, type AIObjectiveCandidate } from '@/ai/ai-objective-scoring';
import { createNewGame } from '@/core/game-state';
import type { AIPlanReason, AIStrategicPlan, GameState } from '@/core/types';
import { foundCity } from '@/systems/city-system';
import { hexKey } from '@/systems/hex-utils';
import { createUnit } from '@/systems/unit-lifecycle';

/**
 * #1866: a war the civ's personality wants may reach further than any other new war. On the traced late-era map
 * every rival city was 14 turns away; the quadratic travel penalty sank those captures below zero and the 12-turn
 * declaration cap would have refused them anyway, so a warlike civ never went to war.
 */

function capture(travelTurns: number, reasons: AIPlanReason[], strategicValue = 75): AIObjectiveCandidate {
  return {
    objective: 'capture',
    target: { kind: 'city', id: `city-${travelTurns}`, lastKnownPosition: { q: travelTurns, r: 0 } },
    theaterId: 'region-1',
    travelTurns,
    strategicValue,
    expectedLossRatio: 0,
    supplyDistance: travelTurns,
    explicitDistantReasons: reasons,
    requiredRoles: { capture: 1 },
  };
}

describe('personality war reach (#1866)', () => {
  it('scores a 14-turn personality war above zero, and an ordinary new war at the same range below it', () => {
    expect(scoreObjectiveCandidate(capture(14, ['personality-war']))).toBeGreaterThan(0);
    expect(scoreObjectiveCandidate(capture(14, []))).toBeLessThan(0);
    expect(scoreObjectiveCandidate(capture(14, ['continue-active-war'])))
      .toBeLessThan(scoreObjectiveCandidate(capture(14, ['personality-war'])));
  });

  it('still prefers a nearer war, and stops reaching past its limit', () => {
    expect(scoreObjectiveCandidate(capture(8, ['personality-war'])))
      .toBeGreaterThan(scoreObjectiveCandidate(capture(14, ['personality-war'])));
    expect(scoreObjectiveCandidate(capture(PERSONALITY_WAR_MAX_TRAVEL_TURNS + 1, ['personality-war'])))
      .toBeLessThan(0);
  });

  it('lets a distant personality war win the primary slot over a modest local plan', () => {
    const local: AIObjectiveCandidate = {
      ...capture(3, []), objective: 'secure-resource', target: { kind: 'region', id: 'outpost', anchor: { q: 3, r: 0 } }, strategicValue: 40,
    };
    const result = choosePrimaryObjective({
      actorId: 'ai-1', turn: 150,
      candidates: [local, capture(14, ['personality-war'])],
      availableRoles: { capture: 2 },
    });
    expect(result.plan).toMatchObject({ target: { id: 'city-14' } });
    expect(result.plan?.reasonCodes).toContain('personality-war');
  });

  it('gives only a personality war the longer declaration reach', () => {
    expect(getWarTravelTurnLimit({ reasonCodes: ['personality-war'] })).toBe(PERSONALITY_WAR_MAX_TRAVEL_TURNS);
    expect(getWarTravelTurnLimit({ reasonCodes: ['continue-active-war'] })).toBe(12);
    expect(getWarTravelTurnLimit({ reasonCodes: [] })).toBe(12);
  });

  describe('declaration gate', () => {
    const AI = 'ai-1';
    const RIVAL = 'player';
    const DISTANCE = 28; // a swordsman walks 2 tiles a turn: 14 turns, the traced distance, between the two reaches

    function setup(reasonCodes: AIPlanReason[]): { state: GameState; plan: AIStrategicPlan } {
      const state = createNewGame({
        civType: 'egypt', mapSize: 'small', opponentCount: 1,
        gameTitle: 'Reach', seed: 'personality-reach', opponentChallenge: 'veteran',
      });
      expect(state.map.width).toBeGreaterThan(DISTANCE);
      state.units = {};
      state.cities = {};
      state.map.wrapsHorizontally = false;
      for (const [key, tile] of Object.entries(state.map.tiles)) {
        const [, r] = key.split(',').map(Number);
        tile.terrain = r === 0 ? 'grassland' : 'coast';
        tile.elevation = 'lowland';
        tile.owner = null;
        tile.resource = null;
        tile.improvement = 'none';
        tile.wonder = null;
      }
      for (const civ of Object.values(state.civilizations)) { civ.units = []; civ.cities = []; }
      const captor = { ...createUnit('swordsman', AI, { q: 0, r: 0 }, state.idCounters), id: 'captor' };
      state.units.captor = captor;
      state.civilizations[AI].units.push('captor');
      const city = foundCity(RIVAL, { q: DISTANCE, r: 0 }, state.map, state.idCounters);
      city.id = 'rival-city';
      state.cities[city.id] = city;
      state.civilizations[RIVAL].cities.push(city.id);
      state.map.tiles[hexKey(city.position)].owner = RIVAL;
      const plan: AIStrategicPlan = {
        id: 'plan', actorId: AI, objective: 'capture',
        target: { kind: 'city', id: city.id, lastKnownPosition: city.position },
        theaterId: 'region-1', phase: 'advancing', reasonCodes,
        commitment: 0.7, createdTurn: 1, reconsiderAfterTurn: 5, expiresAfterTurn: 80,
        lastProgressTurn: 1, requiredRoles: { capture: 1, transport: 1 }, assignedUnitIds: ['captor'],
      };
      return { state, plan };
    }

    const crossing = {
      targetRegionKey: 'region-1', embarkTile: { q: 0, r: 0 }, disembarkTile: { q: DISTANCE, r: 0 }, navalDistance: 0,
    };

    it('accepts a 14-turn march for a personality war', () => {
      const { state, plan } = setup(['personality-war']);
      expect(hasReadyAmphibiousCapture(state, state.map, plan, RIVAL, crossing)).toBe(true);
    });

    it('refuses the same march for any other war', () => {
      const { state, plan } = setup(['continue-active-war']);
      expect(hasReadyAmphibiousCapture(state, state.map, plan, RIVAL, crossing)).toBe(false);
    });
  });
});
