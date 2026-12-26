import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState, HexCoord } from '@/core/types';
import { getCapitalCityId } from '@/systems/capital-system';
import {
  resolveMajorCityCapture,
  transferCapturedCityOwnership,
} from '@/systems/city-capture-system';
import { eliminateCivilization } from '@/systems/civilization-elimination-system';
import { foundCity } from '@/systems/city-system';
import { foundCityInState } from '@/systems/city-founding-system';
import { hexKey } from '@/kernel/hex-utils';
import {
  conquestMinorCiv,
  peacefullyAbsorbMinorCiv,
} from '@/systems/minor-civ-system';
import { applyCitySiegeOutcome } from '@/systems/city-siege-system';
import { canFoundCityAt } from '@/systems/city-territory-system';
import { applyCityStep } from '@/engine/setup/scenario-steps/city-step';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import {
  createBreakawayFromCity,
  tryReabsorbBreakaway,
} from '@/systems/breakaway-system';
import { assertCityRosters } from '../helpers/save-state-invariants';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

// #997 — every city-lifecycle transition must leave `city.owner` and the
// major-civ `cities` rosters in agreement. The invariant itself is owned by
// `assertCityRosters` (tests/helpers/save-state-invariants.ts), also run by
// the save-compat matrix and the AI-playability fixture. This file proves each
// real production transition preserves it: valid state in, transition,
// still-valid state out plus the expected roster contents. There is no
// liberation path on current main (no `liberat*` transition exists in src),
// so none is covered here.

const mkCounters = () => ({ nextUnitId: 100, nextCityId: 100, nextCampId: 100, nextQuestId: 100 });

function placeCity(state: WorkingState, id: string, owner: string, position: HexCoord): void {
  const city = {
    ...foundCity(owner, position, state.map, mkCounters()),
    id,
    name: id,
    owner,
    position: { ...position },
  };
  state.cities[id] = city;
  owned(state.civilizations, owner).cities.push(id);
  for (const coord of city.ownedTiles) {
    const tile = owned(state, 'map').tiles[hexKey(coord)];
    if (tile) tile.owner = owner;
  }
}

/** Fresh game with exactly two major-owned cities: `c-player` and `c-ai`. */
function twoCityState(seed: string): { state: WorkingState; playerCityId: string; aiCityId: string } {
  const state = createNewGame(undefined, seed, 'small');
  // Fresh majors hold no cities (only settlers); leave minor-civ cities alone —
  // wiping `state.cities` would orphan every minorCiv.cityId pointer.
  ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 0;
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 0;
  placeCity(state, 'c-player', 'player', { q: 1, r: 0 });
  placeCity(state, 'c-ai', 'ai-1', { q: 5, r: 4 });
  assertCityRosters(state);
  return { state, playerCityId: 'c-player', aiCityId: 'c-ai' };
}

describe('#997 founding keeps owner and roster in agreement', () => {
  it('foundCityInState rosters the new city exactly once under its founder', () => {
    const state = createNewGame(undefined, '997-founding', 'small');
    const settlerId = fixtureValue(state.civilizations.player).units
      .find(unitId => state.units[unitId]?.type === 'settler')!;
    const { state: next, cityId } = foundCityInState(state, settlerId, new EventBus());

    expect(fixtureValue(next.cities[cityId]).owner).toBe('player');
    expect(fixtureValue(next.civilizations.player).cities.filter(id => id === cityId)).toHaveLength(1);
    expect(() => assertCityRosters(next)).not.toThrow();
  });

  it('a scenario city step rosters the new city under its civ', () => {
    const { state } = twoCityState('997-scenario-step');
    const position = Object.values(state.map.tiles)
      .map(tile => tile.coord)
      .find(coord => canFoundCityAt(state, coord))!;
    const next = applyCityStep(state, { kind: 'city', civId: 'player', position });
    const placedId = fixtureValue(next.civilizations.player).cities[fixtureValue(next.civilizations.player).cities.length - 1];

    expect(fixtureValue(next.cities[fixtureValue(placedId)]).owner).toBe('player');
    expect(() => assertCityRosters(next)).not.toThrow();
  });
});

describe('#997 capture keeps owner and roster in agreement', () => {
  it('occupying a city moves it across rosters exactly once', () => {
    const { state, aiCityId } = twoCityState('997-capture-occupy');
    const next = resolveMajorCityCapture(state, aiCityId, 'player', 'occupy', state.turn).state;

    expect(fixtureValue(next.cities[aiCityId]).owner).toBe('player');
    expect(fixtureValue(next.civilizations.player).cities.filter(id => id === aiCityId)).toHaveLength(1);
    expect(fixtureValue(next.civilizations['ai-1']).cities).not.toContain(aiCityId);
    expect(() => assertCityRosters(next)).not.toThrow();
  });

  it('razing a city deletes it and scrubs the loser roster', () => {
    const { state, aiCityId } = twoCityState('997-capture-raze');
    const next = resolveMajorCityCapture(state, aiCityId, 'player', 'raze', state.turn).state;

    expect(next.cities[aiCityId]).toBeUndefined();
    expect(fixtureValue(next.civilizations['ai-1']).cities).not.toContain(aiCityId);
    expect(fixtureValue(next.civilizations.player).cities).not.toContain(aiCityId);
    expect(() => assertCityRosters(next)).not.toThrow();
  });

  it('transferCapturedCityOwnership moves the roster entry without duplicating it', () => {
    const { state, aiCityId } = twoCityState('997-transfer');
    const next = transferCapturedCityOwnership(state, aiCityId, 'player', state.turn);

    expect(fixtureValue(next.cities[aiCityId]).owner).toBe('player');
    expect(fixtureValue(next.civilizations.player).cities.filter(id => id === aiCityId)).toHaveLength(1);
    expect(fixtureValue(next.civilizations['ai-1']).cities).not.toContain(aiCityId);
    expect(() => assertCityRosters(next)).not.toThrow();
  });

  it('capturing a capital hands capital status to the next owned city; the captor capital is untouched', () => {
    const { state } = twoCityState('997-capital');
    placeCity(state, 'c-ai-second', 'ai-1', { q: 6, r: 5 });
    // ai-1 roster is now ['c-ai', 'c-ai-second']: c-ai is the capital.
    expect(getCapitalCityId(state, 'ai-1')).toBe('c-ai');
    const playerCapitalBefore = getCapitalCityId(state, 'player');

    const next = resolveMajorCityCapture(state, 'c-ai', 'player', 'occupy', state.turn).state;

    expect(fixtureValue(next.civilizations['ai-1']).cities).toEqual(['c-ai-second']);
    expect(getCapitalCityId(next, 'ai-1')).toBe('c-ai-second');
    expect(getCapitalCityId(next, 'player')).toBe(playerCapitalBefore);
    expect(() => assertCityRosters(next)).not.toThrow();
  });
});

describe('#997 breakaway and reabsorption keep owner and roster in agreement', () => {
  it('createBreakawayFromCity moves the city into the new civ roster', () => {
    const { state, aiCityId } = twoCityState('997-breakaway');
    const next = createBreakawayFromCity(state, aiCityId, new EventBus());
    const breakawayId = `breakaway-${aiCityId}`;

    expect(fixtureValue(next.cities[aiCityId]).owner).toBe(breakawayId);
    expect(fixtureValue(next.civilizations[breakawayId]).cities).toEqual([aiCityId]);
    expect(fixtureValue(next.civilizations['ai-1']).cities).not.toContain(aiCityId);
    expect(() => assertCityRosters(next)).not.toThrow();
  });

  it('tryReabsorbBreakaway returns every breakaway city to the origin roster and removes the civ', () => {
    const { state, aiCityId } = twoCityState('997-reabsorb');
    const seceded = createBreakawayFromCity(state, aiCityId, new EventBus());
    const breakawayId = `breakaway-${aiCityId}`;
    owned(seceded.civilizations, 'ai-1').gold = 500;
    ownedDiplomacy(owned(seceded.civilizations, 'ai-1')).relationships[breakawayId] = 80;
    owned(owned(seceded.civilizations, breakawayId), 'breakaway').reunification = 60;

    const next = tryReabsorbBreakaway(seceded, 'ai-1', breakawayId);

    expect(fixtureValue(next.cities[aiCityId]).owner).toBe('ai-1');
    expect(fixtureValue(next.civilizations['ai-1']).cities).toContain(aiCityId);
    expect(next.civilizations[breakawayId]).toBeUndefined();
    expect(() => assertCityRosters(next)).not.toThrow();
  });

  it('recapturing a breakaway city restores the origin roster entry exactly once', () => {
    const { state, aiCityId } = twoCityState('997-reconquer');
    const seceded = createBreakawayFromCity(state, aiCityId, new EventBus());
    const next = resolveMajorCityCapture(seceded, aiCityId, 'ai-1', 'occupy', seceded.turn).state;

    expect(fixtureValue(next.cities[aiCityId]).owner).toBe('ai-1');
    expect(fixtureValue(next.civilizations['ai-1']).cities.filter(id => id === aiCityId)).toHaveLength(1);
    expect(() => assertCityRosters(next)).not.toThrow();
  });
});

describe('#997 minor-civ conquest and absorption keep owner and roster in agreement', () => {
  function freshMinor(state: GameState): string {
    const mcId = Object.keys(state.minorCivs).find(id => !fixtureValue(state.minorCivs[id]).isDestroyed)!;
    assertCityRosters(state);
    return mcId;
  }

  it('conquestMinorCiv transfers the city into the conqueror roster', () => {
    const state = createNewGame(undefined, '997-conquest', 'small');
    const mcId = freshMinor(state);
    const mcCityId = fixtureValue(state.minorCivs[mcId]).cityId;
    ownedDiplomacy(fixtureValue(state.minorCivs[mcId])).atWarWith = ['player'];

    const { state: next, conquered } = conquestMinorCiv(state, mcId, 'player');

    expect(conquered).toBe(true);
    expect(fixtureValue(next.cities[mcCityId]).owner).toBe('player');
    expect(fixtureValue(next.civilizations.player).cities).toContain(mcCityId);
    expect(fixtureValue(next.minorCivs[mcId]).isDestroyed).toBe(true);
    expect(() => assertCityRosters(next)).not.toThrow();
  });

  it('peacefullyAbsorbMinorCiv transfers the city into the new owner roster', () => {
    const state = createNewGame(undefined, '997-absorb', 'small');
    const mcId = freshMinor(state);
    const mcCityId = fixtureValue(state.minorCivs[mcId]).cityId;

    const { state: next, absorbed } = peacefullyAbsorbMinorCiv(state, mcId, 'ai-1');

    expect(absorbed).toBe(true);
    expect(fixtureValue(next.cities[mcCityId]).owner).toBe('ai-1');
    expect(fixtureValue(next.civilizations['ai-1']).cities).toContain(mcCityId);
    expect(fixtureValue(next.minorCivs[mcId]).isDestroyed).toBe(true);
    expect(() => assertCityRosters(next)).not.toThrow();
  });
});

describe('#997 destruction and elimination keep owner and roster in agreement', () => {
  it('applyCitySiegeOutcome destroyed removes the city and its roster entry', () => {
    const { state, aiCityId } = twoCityState('997-siege');
    const next = applyCitySiegeOutcome(state, aiCityId, {
      hpLost: 100, newHp: 0, outcome: 'destroyed', goldLost: 0,
    });

    expect(next.cities[aiCityId]).toBeUndefined();
    expect(fixtureValue(next.civilizations['ai-1']).cities).not.toContain(aiCityId);
    expect(() => assertCityRosters(next)).not.toThrow();
  });

  it('capturing the last city of a unitless civ eliminates it with empty rosters', () => {
    const { state, aiCityId } = twoCityState('997-eliminate');
    for (const unitId of fixtureValue(state.civilizations['ai-1']).units) delete state.units[unitId];
    owned(state.civilizations, 'ai-1').units = [];

    const next = resolveMajorCityCapture(state, aiCityId, 'player', 'occupy', state.turn).state;

    expect(fixtureValue(next.civilizations['ai-1']).isEliminated).toBe(true);
    expect(fixtureValue(next.civilizations['ai-1']).cities).toEqual([]);
    expect(Object.values(next.cities).some(city => city.owner === 'ai-1')).toBe(false);
    expect(() => assertCityRosters(next)).not.toThrow();
  });

  it('eliminateCivilization on an assetless civ leaves empty rosters', () => {
    const { state } = twoCityState('997-eliminate-direct');
    const stripped: GameState = {
      ...state,
      cities: Object.fromEntries(Object.entries(state.cities).filter(([, city]) => city.owner !== 'ai-1')),
      units: Object.fromEntries(Object.entries(state.units).filter(([, unit]) => unit.owner !== 'ai-1')),
      civilizations: {
        ...state.civilizations,
        'ai-1': { ...fixtureValue(state.civilizations['ai-1']), cities: [], units: [] },
      },
    };
    const result = eliminateCivilization(stripped, 'ai-1', 'player');

    expect(result.eliminated).toBe(true);
    if (result.eliminated) {
      expect(fixtureValue(result.state.civilizations['ai-1']).cities).toEqual([]);
      expect(() => assertCityRosters(result.state)).not.toThrow();
    }
  });
});

describe('#997 save/load preserves owner-roster agreement', () => {
  it('normalizeLoadedState after a capture leaves a valid roster', () => {
    const { state, aiCityId } = twoCityState('997-load');
    const captured = resolveMajorCityCapture(state, aiCityId, 'player', 'occupy', state.turn).state;
    const reloaded = normalizeLoadedState(captured);

    expect(fixtureValue(reloaded.cities[aiCityId]).owner).toBe('player');
    expect(() => assertCityRosters(reloaded)).not.toThrow();
  });
});
