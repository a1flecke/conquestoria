import type { WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { describe, expect, it } from 'vitest';
import { CAPTURE_FORCE_MAX_FRONTLINE, captureForce, type CaptureForceInput } from '@/engine/ai/ai-capture-force';
import { createNewGame } from '@/engine/setup/game-state';
import { OPPONENT_CHALLENGE_PROFILES } from '@/domain/civs/opponent-challenge.catalog';
import type { HexCoord } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import type { PerceivedCity, PerceivedUnit } from '@/domain/visibility/actor-perception.types';

const AI = 'ai-1';
const HUMAN = 'player';
const CITY_AT: HexCoord = { q: 8, r: 4 };

function cityState(): { state: WorkingState; city: PerceivedCity & { position: HexCoord } } {
  const state = createNewGame({ civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Force', seed: 'capture-force' });
  state.opponentChallenge = 'standard';
  state.units = {};
  state.cities = {};
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    tile.terrain = 'grassland';
    tile.owner = null;
  }
  const real = foundCity(HUMAN, CITY_AT, state.map, state.idCounters);
  state.cities[real.id] = real;
  const city: PerceivedCity & { position: HexCoord } = { id: real.id, owner: HUMAN, position: CITY_AT, confidence: 'visible', observedTurn: state.turn, defense: 'open', hpBand: 'healthy' };
  return { state, city };
}

const garrison = (type: PerceivedUnit['type']): PerceivedUnit => ({
  id: 'garrison', owner: HUMAN, type, position: CITY_AT, lastSeenTurn: 1, confidence: 'visible', healthBand: 'healthy',
});

/** The roles the plan must fill; `ownTypes` defaults to a civ with no army yet. */
const captureForceRoles = (input: Omit<CaptureForceInput, 'ownTypes'> & Partial<Pick<CaptureForceInput, 'ownTypes'>>) =>
  captureForce({ ownTypes: [], ...input }).requiredRoles;

describe('captureForce (#1934)', () => {
  it('sends more than two warriors against a warrior holding a city', () => {
    // lh-hotseat-medium: two warriors fought one in its city for 240 rounds. Each attack cost about 32 health for 17.
    const { state, city } = cityState();

    const roles = captureForceRoles({ state, civId: AI, city, garrison: garrison('warrior'), trainableTypes: ['warrior'] });

    expect(roles.capture).toBe(1);
    expect(roles.frontline).toBeGreaterThan(2);
    expect(roles.frontline).toBeLessThanOrEqual(CAPTURE_FORCE_MAX_FRONTLINE);
  });

  it('asks the same force at every difficulty, one every tier can field', () => {
    const { state, city } = cityState();
    const asked = (['explorer', 'standard', 'veteran'] as const).map(challenge => {
      state.opponentChallenge = challenge;
      return captureForceRoles({ state, civId: AI, city, garrison: garrison('warrior'), trainableTypes: ['warrior'] });
    });

    expect(new Set(asked.map(roles => JSON.stringify(roles))).size).toBe(1);
    expect(Math.min(...Object.values(OPPONENT_CHALLENGE_PROFILES).map(profile => profile.maxPrimaryForce)))
      .toBe(CAPTURE_FORCE_MAX_FRONTLINE);
  });

  it('keeps the minimum force when the attacker clearly outclasses the garrison', () => {
    const { state, city } = cityState();

    expect(captureForceRoles({ state, civId: AI, city, garrison: garrison('warrior'), trainableTypes: ['warrior', 'swordsman'] }))
      .toEqual({ frontline: 2, capture: 1 });
  });

  it('asks only for a captor at an open city with no garrison seen', () => {
    const { state, city } = cityState();

    expect(captureForceRoles({ state, civId: AI, city, garrison: undefined, trainableTypes: ['warrior'] })).toEqual({ capture: 1 });
  });

  it('keeps the old fixed force when it cannot price the fight', () => {
    const { state, city } = cityState();

    expect(captureForceRoles({ state, civId: AI, city: { ...city, defense: 'fortified' }, garrison: undefined, trainableTypes: ['warrior'] }))
      .toEqual({ frontline: 2, capture: 1 });
    expect(captureForceRoles({ state, civId: AI, city, garrison: garrison(null), trainableTypes: ['warrior'] }))
      .toEqual({ frontline: 2, capture: 1 });
    expect(captureForceRoles({ state, civId: AI, city, garrison: garrison('warrior'), trainableTypes: [] }))
      .toEqual({ frontline: 2, capture: 1 });
  });

  describe('counts what the garrison heals and who will really fight (#2210)', () => {
    const warriorsAndArcher = { trainableTypes: ['warrior', 'archer'] as const, ownTypes: ['warrior', 'warrior', 'warrior'] as const };

    it('brings ranged support when its infantry alone cannot outpace the healing', () => {
      // lh-hotseat-medium: waves of four warriors wore one warrior in its city to about 50 and it healed 20 a round,
      // for the whole war. Archers strike from two tiles away and take nothing back.
      const { state, city } = cityState();
      // #2342: warriors now outpace a warrior's healing, so the case needs a sturdier garrison.
      const force = captureForce({ state, civId: AI, city, garrison: garrison('swordsman'), ...warriorsAndArcher });
      expect(force).toEqual({ requiredRoles: { frontline: CAPTURE_FORCE_MAX_FRONTLINE, capture: 1 }, supportRoles: { ranged: 2 } });
    });

    it('asks for none it cannot train, and none when its infantry is enough', () => {
      const { state, city } = cityState();
      expect(captureForce({ state, civId: AI, city, garrison: garrison('warrior'), trainableTypes: ['warrior'], ownTypes: ['warrior', 'warrior'] }).supportRoles)
        .toBeUndefined();
      expect(captureForce({
        state, civId: AI, city, garrison: garrison('warrior'), trainableTypes: ['swordsman', 'archer'], ownTypes: ['swordsman', 'swordsman'],
      }).supportRoles).toBeUndefined();
    });

    it('prices the units it owns, not the best it could train', () => {
      const { state, city } = cityState();
      const price = (ownTypes: CaptureForceInput['ownTypes']) =>
        captureForceRoles({ state, civId: AI, city, garrison: garrison('warrior'), trainableTypes: ['warrior', 'swordsman'], ownTypes }).frontline;
      expect(price(['warrior', 'warrior', 'warrior'])).toBeGreaterThan(price([]) ?? 0);
      // One good unit among poor ones does not carry the assault.
      expect(price(['swordsman', 'warrior', 'warrior'])).toBe(price(['warrior', 'warrior', 'warrior']));
      expect(price(['swordsman', 'swordsman', 'warrior'])).toBe(price([]));
    });

    it('still brings siege to a healthy walled city with a garrison', () => {
      const { state, city } = cityState();
      const walled = { ...city, defense: 'fortified' as const };
      const supportFor = (trainableTypes: CaptureForceInput['trainableTypes']) =>
        captureForce({ state, civId: AI, city: walled, garrison: garrison('warrior'), trainableTypes, ownTypes: ['swordsman', 'swordsman'] }).supportRoles;
      expect(supportFor(['swordsman', 'archer', 'catapult'])).toEqual({ siege: 1 });
      expect(supportFor(['swordsman', 'archer'])).toEqual({ ranged: 1 });
    });
  });
});
