import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import type { City, Unit } from '@/core/types';
import { assignNetworkPlan } from '@/domain/networks/network-plan.commands';
import { beginNetworkPlansForVictimTurn, resolveNetworkPlansForVictimTurnEnd } from '@/domain/networks/network-plan.turn';

function makePreparedExploit() {
  const state = createNewGame('rome', 'network-plan-turn-flow', 'small');
  const city: City = {
    id: 'city-ai', name: 'Target', owner: 'ai-1', position: { q: 0, r: 0 }, population: 1,
    food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0,
    ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'village', unrestLevel: 0,
    unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
  };
  const playerCity: City = {
    ...city, id: 'city-player', name: 'Source', owner: 'player', position: { q: 2, r: 0 },
  };
  const cyber: Unit = {
    id: 'unit-cyber', type: 'cyber_unit', owner: 'player', position: { q: 1, r: 0 },
    movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
  };
  state.cities = { [city.id]: city, [playerCity.id]: playerCity };
  state.units = { [cyber.id]: cyber };
  state.civilizations.player = {
    ...fixtureValue(state.civilizations.player),
    cities: [playerCity.id], units: [cyber.id],
    techState: { ...fixtureValue(state.civilizations.player).techState, completed: ['quantum-computing'] },
    diplomacy: { ...fixtureValue(state.civilizations.player).diplomacy, atWarWith: ['ai-1'] },
  };
  state.civilizations['ai-1'] = {
    ...fixtureValue(state.civilizations['ai-1']),
    cities: [city.id],
    diplomacy: { ...fixtureValue(state.civilizations['ai-1']).diplomacy, atWarWith: ['player'] },
  };
  return workingStateOf(assignNetworkPlan(state, {
    ownerCivId: 'player', sourceUnitId: cyber.id, definitionId: 'exploit', target: { kind: 'city', cityId: city.id },
  }).state);
}

describe('network plan turn flow', () => {
  it('warns at victim-turn start and resolves only after that full response turn', () => {
    const prepared = makePreparedExploit();

    const warned = beginNetworkPlansForVictimTurn(prepared, 'ai-1');
    const resolved = resolveNetworkPlansForVictimTurnEnd(
      warned.state,
      'ai-1',
      { 'city-ai': 20 },
    );

    expect(warned.warnings).toEqual([{ planId: 'network-plan-1', victimCivId: 'ai-1' }]);
    expect(fixtureValue(fixtureValue(warned.state.autonomyByCiv!.player).plans['network-plan-1']).warnedTurn).toBe(1);
    expect(resolved.creditsByOwner).toEqual({ player: 2 });
  });

  it('does not resolve an un-warned prepared Exploit at victim-turn end', () => {
    const prepared = makePreparedExploit();
    prepared.turn = 2;

    const resolved = resolveNetworkPlansForVictimTurnEnd(prepared, 'ai-1', { 'city-ai': 20 });

    expect(resolved.creditsByOwner).toEqual({});
    expect(resolved.events).toEqual([]);
  });

  it('routes activated victims through intent warning and resolution instead of the legacy passive drain', () => {
    const prepared = makePreparedExploit();
    prepared.turn = 2;
    const bus = new EventBus();
    const warned = vi.fn();
    const resolved = vi.fn();
    const passiveDrain = vi.fn();
    bus.on('network:exploit-warning', warned);
    bus.on('network:exploit-resolved', resolved);
    bus.on('city:cyber-drained', passiveDrain);

    processTurn(prepared, bus);

    expect(warned).toHaveBeenCalledWith(expect.objectContaining({ cityId: 'city-ai', victimCivId: 'ai-1' }));
    expect(resolved).toHaveBeenCalledWith(expect.objectContaining({ cityId: 'city-ai', ownerCivId: 'player' }));
    expect(passiveDrain).not.toHaveBeenCalled();
  });
});
