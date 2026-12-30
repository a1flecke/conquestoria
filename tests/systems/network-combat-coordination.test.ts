import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { getNetworkCombatCoordination } from '@/domain/logistics/network-combat-coordination.queries';
import { owned, ownedAutonomy } from '../helpers/owned-state';

describe('network combat coordination', () => {
  it('applies the strongest active attack formation bonus without changing unit base strength', () => {
    const state = createNewGame('rome', 'network-combat', 'small');
    const [sourceId, targetId] = fixtureValue(state.civilizations.player).units;
    state.units[fixtureValue(sourceId)] = { ...fixtureValue(state.units[fixtureValue(sourceId)]), type: 'cyber_unit', position: { q: 0, r: 0 } };
    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), position: { q: 1, r: 0 } };
    ownedAutonomy(state, 'player').plans.swarm = {
      id: 'swarm', ownerCivId: 'player', definitionId: 'swarm-strike', source: { kind: 'unit', unitId: fixtureValue(sourceId) },
      target: { kind: 'formation', unitIds: [fixtureValue(targetId)] }, status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null,
    };

    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 4, planId: 'swarm' });
    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'defense')).toEqual({ strengthBonus: 0, planId: null });
  });

  it('Hypersonic Coordination adds a bounded bonus only to ranged units in an active attack formation', () => {
    const state = createNewGame('rome', 'network-hypersonic', 'small');
    const [sourceId, targetId] = fixtureValue(state.civilizations.player).units;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['hypersonic-coordination'];
    state.units[fixtureValue(sourceId)] = { ...fixtureValue(state.units[fixtureValue(sourceId)]), type: 'drone_controller', position: { q: 0, r: 0 } };
    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), type: 'combat_drone', position: { q: 1, r: 0 } };
    ownedAutonomy(state, 'player').plans.swarm = {
      id: 'swarm', ownerCivId: 'player', definitionId: 'swarm-strike', source: { kind: 'unit', unitId: fixtureValue(sourceId) },
      target: { kind: 'formation', unitIds: [fixtureValue(targetId)] }, status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null,
    };

    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 6, planId: 'swarm' });
    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), type: 'exosuit_infantry' };
    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 4, planId: 'swarm' });
  });

  it('grants no formation bonus when the controller or a formation unit is embarked', () => {
    const state = createNewGame('rome', 'network-embarked', 'small');
    const [sourceId, targetId] = fixtureValue(state.civilizations.player).units;
    state.units[fixtureValue(sourceId)] = { ...fixtureValue(state.units[fixtureValue(sourceId)]), type: 'drone_controller', position: { q: 0, r: 0 }, transportId: 'ship-1' };
    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), position: { q: 1, r: 0 } };
    ownedAutonomy(state, 'player').plans.swarm = {
      id: 'swarm', ownerCivId: 'player', definitionId: 'swarm-strike', source: { kind: 'unit', unitId: fixtureValue(sourceId) },
      target: { kind: 'formation', unitIds: [fixtureValue(targetId)] }, status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null,
    };

    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 0, planId: null });

    state.units[fixtureValue(sourceId)] = { ...fixtureValue(state.units[fixtureValue(sourceId)]), transportId: undefined };
    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), transportId: 'ship-2' };
    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 0, planId: null });

    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), transportId: undefined, airBase: { kind: 'city', cityId: 'c1' } };
    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 0, planId: null });

    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), airBase: undefined };
    owned(state.civilizations, 'player').isEliminated = true;
    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 0, planId: null });
  });

  it('grants no formation bonus when the source or a linked unit is dead', () => {
    const state = createNewGame('rome', 'network-dead', 'small');
    const [sourceId, targetId] = fixtureValue(state.civilizations.player).units;
    state.units[fixtureValue(sourceId)] = { ...fixtureValue(state.units[fixtureValue(sourceId)]), type: 'cyber_unit', position: { q: 0, r: 0 }, health: 0 };
    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), position: { q: 1, r: 0 }, health: 100 };
    ownedAutonomy(state, 'player').plans.swarm = {
      id: 'swarm', ownerCivId: 'player', definitionId: 'swarm-strike', source: { kind: 'unit', unitId: fixtureValue(sourceId) },
      target: { kind: 'formation', unitIds: [fixtureValue(targetId)] }, status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null,
    };
    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 0, planId: null });

    state.units[fixtureValue(sourceId)] = { ...fixtureValue(state.units[fixtureValue(sourceId)]), health: 100 };
    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), health: 0 };
    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 0, planId: null });

    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), health: Number.NaN };
    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 0, planId: null });

    state.units[fixtureValue(targetId)] = { ...fixtureValue(state.units[fixtureValue(targetId)]), health: 100 };
    state.units[fixtureValue(sourceId)] = { ...fixtureValue(state.units[fixtureValue(sourceId)]), health: Number.POSITIVE_INFINITY };
    expect(getNetworkCombatCoordination(state, fixtureValue(state.units[fixtureValue(targetId)]), 'attack')).toEqual({ strengthBonus: 0, planId: null });
  });
});
