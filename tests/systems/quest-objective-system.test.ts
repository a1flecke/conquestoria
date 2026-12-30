import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { QUEST_TYPES } from '@/core/types';
import { emptyIdCounters } from '@/kernel/id-counters';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { hexKey } from '@/kernel/hex-utils';
import { getCivAvailableResources } from '@/domain/resources/resource-access.queries';
import { grantTestResourceAccess } from '../helpers/resource-access-fixtures';
import { buildReferenceEconomyCity } from './helpers/pacing-reference-economy';
import {
  canReachGoldRequirement,
  createQuestTarget,
  estimateCaravanReadyTurns,
  hasAccessibleLuxury,
  QUEST_OBJECTIVE_HANDLERS,
} from '@/domain/minor-civs/quest-objective.queries';
import { owned } from '../helpers/owned-state';

function objectiveState(seed: string) {
  const state = createNewGame(undefined, seed, 'small');
  const minorCivId = fixtureValue(Object.keys(state.minorCivs)[0]);
  const minorCiv = state.minorCivs[fixtureValue(minorCivId)];
  const city = owned(state.cities, fixtureValue(minorCiv).cityId);
  owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(city).position)] = 'visible';
  return { state, minorCivId, city };
}

describe('quest objective feasibility', () => {
  it('covers every runtime quest type with an objective handler', () => {
    expect(Object.keys(QUEST_OBJECTIVE_HANDLERS).sort()).toEqual([...QUEST_TYPES].sort());
  });
  it('bounds a military request to one currently visible hostile', () => {
    const { state, minorCivId, city } = objectiveState('quest-visible-hostile');
    const hostile = createUnit('warrior', 'barbarian', { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r }, emptyIdCounters());
    state.units[hostile.id] = hostile;
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(hostile.position)] = 'visible';

    const target = createQuestTarget({ state, minorCivId, majorCivId: 'player', currentTurn: state.turn }, {
      type: 'defeat_units',
      radius: 10,
      description: 'Defeat nearby hostiles',
    });

    expect(target).toMatchObject({ type: 'defeat_units', count: 1 });
  });

  it('does not count a hostile unit hidden by fog', () => {
    const { state, minorCivId, city } = objectiveState('quest-fogged-hostile');
    const hostile = createUnit('warrior', 'barbarian', { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r }, emptyIdCounters());
    state.units[hostile.id] = hostile;
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(hostile.position)] = 'fog';

    const target = createQuestTarget({ state, minorCivId, majorCivId: 'player', currentTurn: state.turn }, {
      type: 'defeat_units',
      radius: 10,
      description: 'Defeat nearby hostiles',
    });

    expect(target).toBeNull();
  });

  it('rejects a gold target outside the twenty-turn economy projection', () => {
    const { state } = objectiveState('quest-gold-projection');
    owned(state.civilizations, 'player').gold = 0;
    expect(canReachGoldRequirement(state, 'player', 10_000, 20)).toBe(false);
  });

  it('requires accessible luxury for festival feasibility without consuming it', () => {
    const { state } = objectiveState('quest-festival-luxury');
    expect(hasAccessibleLuxury(state, 'player')).toBe(false);

    owned(owned(state.civilizations, 'player'), 'techState').completed.push('pottery');
    grantTestResourceAccess(state, 'player', ['wine']);
    expect(hasAccessibleLuxury(state, 'player')).toBe(true);
    // Feasibility reads the real source and never consumes it.
    expect(getCivAvailableResources(state, 'player').has('wine')).toBe(true);
  });

  it('includes queued work when estimating whether a caravan can meet the deadline', () => {
    const { state, city } = objectiveState('quest-caravan-eta');
    const cityId = fixtureValue(city).id;
    fixtureValue(city).owner = 'player';
    owned(state.civilizations, 'player').cities = [cityId];
    fixtureValue(city).productionQueue = ['observatory'];
    fixtureValue(city).productionProgress = 0;
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('trade-routes', 'astronomy');

    expect(estimateCaravanReadyTurns(state, 'player', cityId)).toBeGreaterThan(20);
  });

  it('counts stored progress toward the first caravan in a converting city', () => {
    const { state, city } = objectiveState('quest-caravan-carry');
    fixtureValue(city).owner = 'player';
    owned(state.civilizations, 'player').cities = [fixtureValue(city).id];
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('trade-routes');
    fixtureValue(city).productionQueue = [];
    fixtureValue(city).idleProduction = 'gold';
    fixtureValue(city).productionProgress = 100;

    expect(estimateCaravanReadyTurns(state, 'player', fixtureValue(city).id)).toBe(1);
  });

  it('takes a separate turn for each completion even when the caravan needs very little new production', () => {
    const { state } = objectiveState('quest-caravan-serial');
    const reference = buildReferenceEconomyCity(9);
    state.map = reference.map;
    const city = { ...draftOf(reference.city), owner: 'player' };
    state.cities = { [city.id]: city };
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.owner = 'player';
    owned(state.civilizations, 'player').cities = [city.id];
    owned(owned(state.civilizations, 'player'), 'techState').completed = reference.completedTechs;
    city.buildings.push('workshop', 'factory');
    city.productionQueue = ['warrior', 'caravan'];
    city.productionProgress = 1000;

    // Pricing both items as one pool of work makes the ETA disagree with the turn's carry cap.
    expect(estimateCaravanReadyTurns(state, 'player', city.id)).toBe(2);
  });

  it('rejects eliminated civilizations and non-finite inputs in quest feasibility helpers', () => {
    const { state, city } = objectiveState('quest-elim-guards');
    const cityId = fixtureValue(city).id;
    fixtureValue(city).owner = 'player';
    owned(state.civilizations, 'player').cities = [cityId];
    owned(state.civilizations, 'player').gold = 500;
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('trade-routes');

    expect(canReachGoldRequirement(state, 'player', Number.NaN, 10)).toBe(false);
    expect(canReachGoldRequirement(state, 'player', 100, -1)).toBe(false);
    expect(canReachGoldRequirement(state, 'player', 100, Number.NaN)).toBe(false);

    owned(state.civilizations, 'player').gold = Number.POSITIVE_INFINITY;
    expect(canReachGoldRequirement(state, 'player', 100, 10)).toBe(false);
    owned(state.civilizations, 'player').gold = 500;

    owned(state.civilizations, 'player').isEliminated = true;
    expect(canReachGoldRequirement(state, 'player', 100, 10)).toBe(false);
    expect(estimateCaravanReadyTurns(state, 'player', cityId)).toBe(Number.POSITIVE_INFINITY);

    owned(state.civilizations, 'player').isEliminated = false;
    fixtureValue(city).productionQueue = [];
    fixtureValue(city).productionProgress = Number.NaN;
    expect(Number.isFinite(estimateCaravanReadyTurns(state, 'player', cityId))).toBe(true);
  });

  it('ignores non-finite-health hostile units in quest objective target selection', () => {
    const { state, minorCivId, city } = objectiveState('quest-inf-hostile');
    const infUnit = {
      id: 'inf-barb',
      type: 'warrior' as const,
      owner: 'barbarian',
      position: { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r },
      movementPointsLeft: 2,
      health: Number.POSITIVE_INFINITY,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    state.units = { [infUnit.id]: infUnit };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(infUnit.position)] = 'visible';

    const target = createQuestTarget({ state, minorCivId, majorCivId: 'player', currentTurn: state.turn }, {
      type: 'defeat_units',
      radius: 10,
      description: 'Defeat nearby hostiles',
    });
    expect(target).toBeNull();
  });
});
