import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { CRISIS_FORCE_OWNER } from '@/kernel/owner-kind';
import {
  normalizeCrisisForces,
  registerCrisisForce,
  resolveCrisisForceSeverity,
} from '@/systems/crisis-force-system';

function makeCrisisUnit(id: string, owner = CRISIS_FORCE_OWNER) {
  return {
    id,
    type: 'warrior' as const,
    owner,
    position: { q: 1, r: 1 },
    movementPointsLeft: 2,
    health: 100,
    experience: 0,
    hasMoved: false,
    hasActed: false,
    isResting: false,
  };
}

describe('crisis-force-system', () => {
  it('leaves saves without crisis state unchanged', () => {
    const state = createNewGame('rome', 'crisis-force-noop', 'small');

    expect(normalizeCrisisForces(state)).toBe(state);
  });

  it('registers a force with the target personal challenge snapshot', () => {
    const state = createNewGame('rome', 'crisis-force-register', 'small');
    owned(state.civilizations, 'player').challenge = 'explorer';
    state.units['crisis-1'] = makeCrisisUnit('crisis-1');

    const next = registerCrisisForce(state, {
      id: 'stampede-1',
      targetCivId: 'player',
      severity: resolveCrisisForceSeverity(state, 'player'),
      createdTurn: state.turn,
      unitIds: ['crisis-1'],
    });

    expect(next.crisisForces?.['stampede-1']).toEqual({
      id: 'stampede-1',
      targetCivId: 'player',
      severity: 'explorer',
      createdTurn: state.turn,
      unitIds: ['crisis-1'],
    });
    expect(fixtureValue(next.civilizations.player).units).not.toContain('crisis-1');
  });

  it('uses standard severity for an AI target', () => {
    const state = createNewGame('rome', 'crisis-force-ai-severity', 'small');
    const ai = { ...fixtureValue(state.civilizations.player), id: 'ai-1', isHuman: false, challenge: 'veteran' as const };
    state.civilizations['ai-1'] = ai;

    expect(resolveCrisisForceSeverity(state, 'ai-1')).toBe('standard');
  });

  it('keeps a hot-seat target severity after another player changes difficulty', () => {
    const state = createNewGame('rome', 'crisis-force-hot-seat', 'small');
    owned(state.civilizations, 'player').challenge = 'explorer';
    state.civilizations['player-2'] = { ...fixtureValue(state.civilizations.player), isHuman: true, challenge: 'veteran' };
    state.units['crisis-1'] = makeCrisisUnit('crisis-1');
    const registered = registerCrisisForce(state, {
      id: 'stampede-1', targetCivId: 'player', severity: resolveCrisisForceSeverity(state, 'player'),
      createdTurn: state.turn, unitIds: ['crisis-1'],
    });
    owned(registered.civilizations, 'player-2').challenge = 'standard';

    expect(registered.crisisForces?.['stampede-1']?.severity).toBe('explorer');
    expect(resolveCrisisForceSeverity(registered, 'player-2')).toBe('standard');
  });

  it('normalizes malformed records deterministically without changing ordinary units', () => {
    const state = createNewGame('rome', 'crisis-force-normalize', 'small');
    state.units['a-crisis'] = makeCrisisUnit('a-crisis');
    state.units['b-crisis'] = makeCrisisUnit('b-crisis');
    state.units['wrong-owner'] = makeCrisisUnit('wrong-owner', 'player');
    state.units['orphan-crisis'] = makeCrisisUnit('orphan-crisis');
    const ordinaryBefore = structuredClone(state.units['wrong-owner']);
    state.crisisForces = {
      'z-force': {
        id: 'z-force', targetCivId: 'player', severity: 'veteran', createdTurn: 2,
        unitIds: ['a-crisis', 'b-crisis', 'wrong-owner', 'a-crisis'],
      },
      'a-force': {
        id: 'a-force', targetCivId: 'player', severity: 'explorer', createdTurn: 1,
        unitIds: ['a-crisis'],
      },
      'invalid-target': {
        id: 'invalid-target', targetCivId: 'missing', severity: 'standard', createdTurn: 1,
        unitIds: ['b-crisis'],
      },
    };

    const normalized = normalizeCrisisForces(state);

    expect(normalized.crisisForces).toEqual({
      'a-force': {
        id: 'a-force', targetCivId: 'player', severity: 'explorer', createdTurn: 1,
        unitIds: ['a-crisis'],
      },
      'z-force': {
        id: 'z-force', targetCivId: 'player', severity: 'veteran', createdTurn: 2,
        unitIds: ['b-crisis'],
      },
    });
    expect(normalized.units['orphan-crisis']).toBeUndefined();
    expect(normalized.units['wrong-owner']).toEqual(ordinaryBefore);
    expect(normalizeCrisisForces(normalized)).toEqual(normalized);
  });

  it('drops dead and non-finite-health units when normalizing crisis forces', () => {
    const state = createNewGame('rome', 'crisis-force-dead-unit', 'small');
    state.units['dead-crisis'] = { ...makeCrisisUnit('dead-crisis'), health: 0 };
    state.units['nan-crisis'] = { ...makeCrisisUnit('nan-crisis'), health: Number.NaN };
    state.crisisForces = {
      'dead-force': {
        id: 'dead-force', targetCivId: 'player', severity: 'standard', createdTurn: 1,
        unitIds: ['dead-crisis', 'nan-crisis'],
      },
    };
    const normalized = normalizeCrisisForces(state);
    expect(normalized.crisisForces).toEqual({});
  });
});
