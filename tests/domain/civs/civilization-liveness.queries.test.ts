import { createNewGame } from '@/engine/setup/game-state';
import type { WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { Civilization, GameState, UnitType } from '@/core/types';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { getCivilizationLiveness, getMajorCiv, requireMajorCiv } from '@/domain/civs/civilization-liveness.queries';
import { updateMajorCiv, withMajorCiv } from '@/domain/civs/major-civ-record.commands';
import { makeLivenessGame, withoutOwnedAssets } from '../../systems/helpers/civilization-liveness-fixture';
import { completeCivs } from '../../helpers/complete-civs';

function aiSettlerState(): { state: WorkingState; settlerId: string } {
  const state = makeLivenessGame();
  const settler = Object.values(state.units).find(unit =>
    unit.owner === 'ai-1' && unit.type === 'settler');
  if (!settler) throw new Error('Fixture requires an AI settler');
  return { state, settlerId: settler.id };
}

describe('getCivilizationLiveness', () => {
  it('reads authoritative city and settler ownership instead of their rosters', () => {
    const { state } = aiSettlerState();
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'ai-1').units = [];

    expect(getCivilizationLiveness(state, 'player'))
      .toEqual({ living: true, reason: 'city' });
    expect(getCivilizationLiveness(state, 'ai-1'))
      .toEqual({ living: true, reason: 'settler' });
  });

  it('treats an elimination marker as terminal even when entities remain', () => {
    const { state } = aiSettlerState();
    owned(state.civilizations, 'ai-1').isEliminated = true;

    expect(getCivilizationLiveness(state, 'ai-1'))
      .toEqual({ living: false, reason: 'eliminated' });
  });

  it('rejects military-only, dead-settler, unknown, and non-major actors', () => {
    const { state, settlerId } = aiSettlerState();
    state.units[settlerId] = { ...fixtureValue(state.units[settlerId]), type: 'warrior' };

    expect(getCivilizationLiveness(state, 'ai-1'))
      .toEqual({ living: false, reason: 'no-survival-assets' });

    const deadSettler = aiSettlerState();
    deadSettler.state.units[deadSettler.settlerId] = {
      ...fixtureValue(deadSettler.state.units[deadSettler.settlerId]),
      health: 0,
    };
    expect(getCivilizationLiveness(deadSettler.state, 'ai-1'))
      .toEqual({ living: false, reason: 'no-survival-assets' });

    expect(getCivilizationLiveness(state, 'missing-civ'))
      .toEqual({ living: false, reason: 'not-major' });
    expect(getCivilizationLiveness(state, 'barbarian'))
      .toEqual({ living: false, reason: 'not-major' });
  });

  it('treats incomplete legacy entity maps as having no survival assets', () => {
    const { state } = aiSettlerState();
    const incomplete = completeCivs({
      civilizations: state.civilizations,
    } as unknown as GameState);

    expect(getCivilizationLiveness(incomplete, 'ai-1'))
      .toEqual({ living: false, reason: 'no-survival-assets' });
  });

  it.each(
    Object.values(UNIT_DEFINITIONS)
      .filter(definition => definition.cargoCapacity !== undefined)
      .map(definition => definition.type),
  )('keeps a settler alive aboard a reciprocal %s', (transportType: UnitType) => {
    const { state, settlerId } = aiSettlerState();
    const settler = state.units[settlerId];
    const transport = createUnit(transportType, 'ai-1', fixtureValue(settler).position, state.idCounters);
    state.units[transport.id] = { ...transport, cargoUnitIds: [settlerId] };
    state.units[settlerId] = {
      ...fixtureValue(settler),
      transportId: transport.id,
      hasActed: true,
      movementPointsLeft: 0,
    };

    expect(getCivilizationLiveness(state, 'ai-1'))
      .toEqual({ living: true, reason: 'settler' });
  });

  it.each(['missing-manifest', 'missing-host', 'wrong-owner', 'dead-host', 'nested-host', 'self-link'] as const)('rejects %s cargo survival without changing the supplied state', corruption => {
    const { state, settlerId } = aiSettlerState();
    const settler = state.units[settlerId];
    const transport = createUnit('transport', 'ai-1', fixtureValue(settler).position, state.idCounters);
    state.units[transport.id] = { ...transport, cargoUnitIds: [settlerId] };
    state.units[settlerId] = { ...fixtureValue(settler), transportId: transport.id };
    switch (corruption) {
      case 'missing-manifest': owned(state.units, transport.id).cargoUnitIds = []; break;
      case 'missing-host': delete state.units[transport.id]; break;
      case 'wrong-owner': owned(state.units, transport.id).owner = 'player'; break;
      case 'dead-host': owned(state.units, transport.id).health = 0; break;
      case 'nested-host': owned(state.units, transport.id).transportId = 'another-host'; break;
      case 'self-link': owned(state.units, settlerId).transportId = settlerId; break;
    }
    const before = structuredClone(state);

    expect(getCivilizationLiveness(state, 'ai-1'))
      .toEqual({ living: false, reason: 'no-survival-assets' });
    expect(state).toEqual(before);
  });

  it('does not let a valid city be overridden by malformed cargo', () => {
    const state = withoutOwnedAssets(makeLivenessGame(), 'ai-1');
    const city = Object.values(state.cities).find(candidate => candidate.owner === 'player');
    if (!city) throw new Error('Fixture requires player city');
    state.cities[city.id] = { ...city, owner: 'ai-1' };

    expect(getCivilizationLiveness(state, 'ai-1'))
      .toEqual({ living: true, reason: 'city' });
  });

  it('keeps the founding capability catalog explicit', () => {
    expect(Object.values(UNIT_DEFINITIONS)
      .filter(definition => definition.canFoundCity)
      .map(definition => definition.type))
      .toEqual(['settler']);
  });
});

// #1975: `state.civilizations[id]` types as `Civilization` for any string, but barbarians, pirates, minor civs, rebels,
// beasts, crisis forces and stale ids are never keys. 910d95e6a: capture code wrote
// `civilizations[newOwner] = { ...civilizations[newOwner], units }` for a barbarian owner and injected a partial
// civilization that crashed the next `Object.values(state.civilizations)` reader.

const civ = (id: string): Civilization => ({ id, name: id, units: [], cities: [] }) as unknown as Civilization;

function record(): Record<string, Civilization> {
  return { player: civ('player'), 'ai-1': civ('ai-1') };
}

describe('#1975 major-civilization access', () => {
  it('getMajorCiv returns the civ for a major id and undefined for every other owner kind', () => {
    const civs = record();
    expect(getMajorCiv(civs, 'player')).toBe(civs.player);
    for (const id of ['barbarian', 'pirate', 'pirate-2', 'mc-genoa', 'rebels', 'beasts', 'crisis-force', 'gone', 'toString', '__proto__']) {
      expect(getMajorCiv(civs, id), id).toBeUndefined();
    }
  });

  it('requireMajorCiv throws, naming the id and the caller, when the id is not a major civilization in the record', () => {
    const civs = record();
    expect(requireMajorCiv(civs, 'ai-1', 'test')).toBe(civs['ai-1']);
    expect(() => requireMajorCiv(civs, 'barbarian', 'capture')).toThrow(/capture: 'barbarian' is not a major civilization/);
    expect(() => requireMajorCiv(civs, 'gone', 'capture')).toThrow(/capture: no major civilization 'gone'/);
  });

  it('updateMajorCiv writes a complete civ for a major owner, and never injects one for any other owner (910d95e6a)', () => {
    const state = createNewGame(undefined, 'update-major-civ', 'small');
    const majors = Object.keys(state.civilizations).sort();
    expect(updateMajorCiv(state, 'player', c => ({ ...c, name: 'renamed' }))).toBe(true);
    expect(state.civilizations.player?.name).toBe('renamed');
    for (const owner of ['barbarian', 'pirate', 'mc-genoa', 'rebels', 'beasts', 'crisis-force', 'gone']) {
      expect(updateMajorCiv(state, owner, c => ({ ...c, units: [] })), owner).toBe(false);
    }
    expect(Object.keys(state.civilizations).sort()).toEqual(majors);
  });

  it('withMajorCiv returns a new state for a major owner, and the same state for any other owner', () => {
    const state = createNewGame(undefined, 'with-major-civ', 'small');
    const before = state.civilizations.player;
    const next = withMajorCiv(state, 'player', c => ({ ...c, name: 'renamed' }));
    expect(next.civilizations.player?.name).toBe('renamed');
    expect(state.civilizations.player).toBe(before);
    expect(next.units).toBe(state.units);
    for (const owner of ['barbarian', 'pirate', 'mc-genoa', 'gone']) {
      expect(withMajorCiv(state, owner, c => ({ ...c, units: [] })), owner).toBe(state);
    }
  });
});
