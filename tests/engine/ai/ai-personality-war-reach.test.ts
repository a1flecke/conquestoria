import { owned, ownedAll } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import {
  getWarTravelTurnLimit,
  hasReadyAmphibiousCapture,
  PERSONALITY_WAR_MAX_TRAVEL_TURNS,
  REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS,
} from '@/engine/ai/ai-amphibious-routing';
import { choosePrimaryObjective, scoreObjectiveCandidate, type AIObjectiveCandidate } from '@/engine/ai/ai-objective-scoring';
import { createNewGame } from '@/engine/setup/game-state';
import type { AIPlanReason, AIStrategicPlan, GameState } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';

/**
 * #1866: a war the civ's personality wants may reach further than any other new war, and further still once the rival
 * has refused or ignored a tribute demand (the warning before a distant war). On the traced late-era map
 * every rival city was 14 turns away; the quadratic travel penalty sank those captures below zero and the 12-turn
 * declaration cap would have refused them anyway, so a warlike civ never went to war.
 */

function capture(travelTurns: number, reasons: AIPlanReason[], strategicValue = 75, expectedLossRatio = 0): AIObjectiveCandidate {
  return {
    objective: 'capture',
    target: { kind: 'city', id: `city-${travelTurns}`, lastKnownPosition: { q: travelTurns, r: 0 } },
    theaterId: 'region-1',
    travelTurns,
    strategicValue,
    expectedLossRatio,
    supplyDistance: travelTurns,
    explicitDistantReasons: reasons,
    requiredRoles: { capture: 1 },
  };
}

describe('personality war reach (#1866)', () => {
  it('scores a 10-turn personality war above zero, and an ordinary new war at the same range below it', () => {
    expect(scoreObjectiveCandidate(capture(10, ['personality-war']))).toBeGreaterThan(0);
    expect(scoreObjectiveCandidate(capture(10, []))).toBeLessThan(0);
    expect(scoreObjectiveCandidate(capture(10, ['continue-active-war'])))
      .toBeLessThan(scoreObjectiveCandidate(capture(10, ['personality-war'])));
  });

  it('still prefers a nearer war, and stops reaching past its limit', () => {
    expect(scoreObjectiveCandidate(capture(6, ['personality-war'])))
      .toBeGreaterThan(scoreObjectiveCandidate(capture(10, ['personality-war'])));
    expect(scoreObjectiveCandidate(capture(PERSONALITY_WAR_MAX_TRAVEL_TURNS + 1, ['personality-war'])))
      .toBeLessThan(0);
    expect(scoreObjectiveCandidate(capture(REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS + 1, ['refused-tribute'])))
      .toBeLessThan(0);
  });

  // The traced lh-standard-large miss: two AIs wanted war on a one-city rival 25-26 turns away, and the capture
  // scored about -544, because the linear allowance ran out of value at about 18 turns, well short of its 24.
  it('scores every trip a reach promises above zero, for a target that costs little', () => {
    for (let turns = 1; turns <= PERSONALITY_WAR_MAX_TRAVEL_TURNS; turns += 1) {
      expect(scoreObjectiveCandidate(capture(turns, ['personality-war'], 75, 0.5)), `${turns} turns`).toBeGreaterThan(0);
    }
    for (let turns = 1; turns <= REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS; turns += 1) {
      expect(scoreObjectiveCandidate(capture(turns, ['refused-tribute'], 75, 0.5)), `${turns} turns`).toBeGreaterThan(0);
    }
  });

  it('reaches further only after the rival refused or ignored a tribute demand', () => {
    expect(REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS).toBeGreaterThanOrEqual(26);
    expect(scoreObjectiveCandidate(capture(20, ['personality-war']))).toBeLessThan(0);
    expect(scoreObjectiveCandidate(capture(20, ['refused-tribute']))).toBeGreaterThan(0);
    expect(scoreObjectiveCandidate(capture(10, ['refused-tribute'])))
      .toBeGreaterThan(scoreObjectiveCandidate(capture(20, ['refused-tribute'])));
  });

  it('lets a distant personality war win the primary slot over a modest local plan', () => {
    const local: AIObjectiveCandidate = {
      ...capture(3, []), objective: 'secure-resource', target: { kind: 'resource', resource: 'iron', position: { q: 3, r: 0 } }, strategicValue: 40,
    };
    const result = choosePrimaryObjective({
      actorId: 'ai-1', turn: 150,
      candidates: [local, capture(10, ['personality-war'])],
      availableRoles: { capture: 2 },
    });
    expect(result.plan).toMatchObject({ target: { id: 'city-10' } });
    expect(result.plan?.reasonCodes).toContain('personality-war');
  });

  // #1934: before the era a tribute demand is legal there is no warning to give, so a rival the civ overmatches by the
  // margin a demand would need (`overmatched-rival`) gets the warned war's reach. lh-standard-large's idle one-city
  // human sat 23-26 turns from the AIs that wanted it, unpressed for 170 rounds, until they reached the Iron Age.
  it('scores an early war on an overmatched rival like a warned one', () => {
    for (let turns = 1; turns <= REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS; turns += 1) {
      expect(scoreObjectiveCandidate(capture(turns, ['overmatched-rival'], 67, 0.2)), `${turns} turns`).toBeGreaterThan(0);
    }
    expect(scoreObjectiveCandidate(capture(REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS + 1, ['overmatched-rival'])))
      .toBeLessThan(0);
  });

  it('gives only a war over a refused tribute demand the longer declaration reach', () => {
    expect(getWarTravelTurnLimit({ reasonCodes: ['overmatched-rival'] })).toBe(REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS);
    expect(getWarTravelTurnLimit({ reasonCodes: ['refused-tribute'] })).toBe(REFUSED_TRIBUTE_WAR_MAX_TRAVEL_TURNS);
    expect(getWarTravelTurnLimit({ reasonCodes: ['personality-war'] })).toBe(PERSONALITY_WAR_MAX_TRAVEL_TURNS);
    expect(PERSONALITY_WAR_MAX_TRAVEL_TURNS).toBe(12);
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
      owned(state, 'map').wrapsHorizontally = false;
      for (const [key, tile] of Object.entries(owned(state, 'map').tiles)) {
        const [, r] = key.split(',').map(Number);
        tile.terrain = r === 0 ? 'grassland' : 'coast';
        tile.elevation = 'lowland';
        tile.owner = null;
        tile.resource = null;
        tile.improvement = 'none';
        tile.wonder = null;
      }
      for (const civ of ownedAll(state.civilizations)) { civ.units = []; civ.cities = []; }
      const captor = { ...createUnit('swordsman', AI, { q: 0, r: 0 }, state.idCounters), id: 'captor' };
      state.units.captor = captor;
      owned(state.civilizations, AI).units.push('captor');
      const city = foundCity(RIVAL, { q: DISTANCE, r: 0 }, state.map, state.idCounters);
      city.id = 'rival-city';
      state.cities[city.id] = city;
      owned(state.civilizations, RIVAL).cities.push(city.id);
      fixtureValue(owned(state, 'map').tiles[hexKey(city.position)]).owner = RIVAL;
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

    it('accepts a 14-turn march for a war over a refused tribute demand', () => {
      const { state, plan } = setup(['refused-tribute']);
      expect(hasReadyAmphibiousCapture(state, state.map, plan, RIVAL, crossing)).toBe(true);
    });

    it('refuses the same march for any other war', () => {
      for (const reason of ['continue-active-war', 'personality-war'] as const) {
        const { state, plan } = setup([reason]);
        expect(hasReadyAmphibiousCapture(state, state.map, plan, RIVAL, crossing), reason).toBe(false);
      }
    });
  });
});
