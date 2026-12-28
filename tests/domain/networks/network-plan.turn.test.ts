import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { City, Unit } from '@/core/types';
import { assignNetworkPlan } from '@/domain/networks/network-plan.commands';
import { resolveNetworkPlanAtTargetEnd } from '@/domain/networks/network-plan.turn';

function makeCity(id: string, owner: string, q: number, buildings: string[] = []): City {
  return {
    id, name: id, owner, position: { q, r: 0 }, population: 1, food: 0, foodNeeded: 10,
    buildings, productionQueue: [], productionProgress: 0, ownedTiles: [], workedTiles: [],
    focus: 'balanced', maturity: 'village', unrestLevel: 0, unrestTurns: 0,
    spyUnrestBonus: 0, idleProduction: null,
  };
}

function makeCyberUnit(id: string, owner: string, q: number): Unit {
  return {
    id, type: 'cyber_unit', owner, position: { q, r: 0 }, movementPointsLeft: 3,
    health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
  };
}

function makeExploitState(targetBuildings: string[] = []): WorkingState {
  const state = createNewGame('rome', 'network-effect-resolver', 'small');
  const target = makeCity('city-ai', 'ai-1', 0, targetBuildings);
  const source = makeCyberUnit('unit-cyber', 'player', 1);
  state.cities = { [target.id]: target };
  state.units = { [source.id]: source };
  state.civilizations.player = {
    ...fixtureValue(state.civilizations.player),
    units: [source.id],
    techState: { ...fixtureValue(state.civilizations.player).techState, completed: ['quantum-computing'] },
    diplomacy: { ...fixtureValue(state.civilizations.player).diplomacy, atWarWith: ['ai-1'] },
  };
  state.civilizations['ai-1'] = {
    ...fixtureValue(state.civilizations['ai-1']),
    cities: [target.id],
    diplomacy: { ...fixtureValue(state.civilizations['ai-1']).diplomacy, atWarWith: ['player'] },
  };
  const assigned = assignNetworkPlan(state, {
    ownerCivId: 'player', sourceUnitId: source.id, definitionId: 'exploit', target: { kind: 'city', cityId: target.id },
  });
  return workingStateOf(assigned.state);
}

describe('network effect resolver', () => {
  it('transfers floor of the normal 10 percent base city gold', () => {
    const result = resolveNetworkPlanAtTargetEnd(makeExploitState(), 'network-plan-1', { baseCityGold: 19 });

    expect(result.events).toEqual([expect.objectContaining({ kind: 'exploit-resolved', goldTransferred: 1 })]);
    expect(result.creditsByOwner).toEqual({ player: 1 });
  });

  it('does not transfer gold from a zero-gold city', () => {
    const result = resolveNetworkPlanAtTargetEnd(makeExploitState(), 'network-plan-1', { baseCityGold: 0 });

    expect(result.events).toEqual([expect.objectContaining({ kind: 'exploit-resolved', goldTransferred: 0 })]);
    expect(result.creditsByOwner).toEqual({});
  });

  it('delays the first CDC-protected resolution then halves the next one', () => {
    const delayed = resolveNetworkPlanAtTargetEnd(
      makeExploitState(['cyber_defense_center']),
      'network-plan-1',
      { baseCityGold: 20 },
    );
    const resolved = resolveNetworkPlanAtTargetEnd(delayed.state, 'network-plan-1', { baseCityGold: 20 });

    expect(delayed.events).toEqual([expect.objectContaining({ kind: 'exploit-delayed', goldTransferred: 0 })]);
    expect(resolved.events).toEqual([expect.objectContaining({ kind: 'exploit-resolved', goldTransferred: 1 })]);
  });

  it('consumes one Harden charge to halve the remaining Exploit amount', () => {
    const state = makeExploitState();
    const hardener = makeCyberUnit('unit-hardener', 'ai-1', 1);
    state.units[hardener.id] = hardener;
    state.civilizations['ai-1'] = {
      ...fixtureValue(state.civilizations['ai-1']),
      units: [hardener.id],
      techState: { ...fixtureValue(state.civilizations['ai-1']).techState, completed: ['quantum-computing'] },
    };
    const hardened = assignNetworkPlan(state, {
      ownerCivId: 'ai-1', sourceUnitId: hardener.id, definitionId: 'harden', target: { kind: 'city', cityId: 'city-ai' },
    });

    const result = resolveNetworkPlanAtTargetEnd(hardened.state, 'network-plan-1', { baseCityGold: 20 });

    expect(result.events).toEqual([expect.objectContaining({ kind: 'exploit-resolved', goldTransferred: 1 })]);
    expect(fixtureValue(fixtureValue(result.state.autonomyByCiv!['ai-1']).plans['network-plan-2']).effectState?.hardenCharges).toBe(0);
  });

  it('ignores non-finite baseCityGold, eliminated civs, self-owned cities, and former-owner harden plans', () => {
    const infResult = resolveNetworkPlanAtTargetEnd(makeExploitState(), 'network-plan-1', { baseCityGold: Number.POSITIVE_INFINITY });
    expect(infResult.creditsByOwner).toEqual({});
    expect(infResult.events).toEqual([expect.objectContaining({ kind: 'exploit-resolved', goldTransferred: 0 })]);

    const eliminatedOwner = makeExploitState();
    eliminatedOwner.civilizations.player = { ...fixtureValue(eliminatedOwner.civilizations.player), isEliminated: true };
    expect(resolveNetworkPlanAtTargetEnd(eliminatedOwner, 'network-plan-1', { baseCityGold: 20 }).events).toEqual([]);

    const capturedByAttacker = makeExploitState();
    capturedByAttacker.cities['city-ai'] = { ...fixtureValue(capturedByAttacker.cities['city-ai']), owner: 'player' };
    expect(resolveNetworkPlanAtTargetEnd(capturedByAttacker, 'network-plan-1', { baseCityGold: 20 }).events).toEqual([]);

    const state = makeExploitState();
    const hardener = makeCyberUnit('unit-hardener', 'ai-1', 1);
    state.units[hardener.id] = hardener;
    state.civilizations['ai-1'] = {
      ...fixtureValue(state.civilizations['ai-1']),
      units: [hardener.id],
      techState: { ...fixtureValue(state.civilizations['ai-1']).techState, completed: ['quantum-computing'] },
    };
    const hardened = workingStateOf(assignNetworkPlan(state, {
      ownerCivId: 'ai-1', sourceUnitId: hardener.id, definitionId: 'harden', target: { kind: 'city', cityId: 'city-ai' },
    }).state);
    // City changes hands to a third civ; ai-1's stale harden plan must not mitigate the exploit.
    hardened.cities['city-ai'] = { ...fixtureValue(hardened.cities['city-ai']), owner: 'ai-2' };
    hardened.civilizations['ai-2'] = { ...fixtureValue(hardened.civilizations['ai-1']), id: 'ai-2', isEliminated: false };
    const result = resolveNetworkPlanAtTargetEnd(hardened, 'network-plan-1', { baseCityGold: 20 });
    expect(result.events).toEqual([expect.objectContaining({ kind: 'exploit-resolved', goldTransferred: 2 })]);
    expect(fixtureValue(fixtureValue(result.state.autonomyByCiv!['ai-1']).plans['network-plan-2']).effectState?.hardenCharges).toBe(1);

    const infHardenBase = assignNetworkPlan(state, {
      ownerCivId: 'ai-1', sourceUnitId: hardener.id, definitionId: 'harden', target: { kind: 'city', cityId: 'city-ai' },
    }).state;
    const aiAutonomy = fixtureValue(infHardenBase.autonomyByCiv!['ai-1']);
    const infHarden = {
      ...infHardenBase,
      autonomyByCiv: {
        ...infHardenBase.autonomyByCiv,
        'ai-1': {
          ...aiAutonomy,
          plans: {
            ...aiAutonomy.plans,
            'network-plan-2': {
              ...fixtureValue(aiAutonomy.plans['network-plan-2']),
              effectState: { hardenCharges: Number.POSITIVE_INFINITY },
            },
          },
        },
      },
    };
    const infHardenRes = resolveNetworkPlanAtTargetEnd(infHarden, 'network-plan-1', { baseCityGold: 20 });
    expect(infHardenRes.events).toEqual([expect.objectContaining({ kind: 'exploit-resolved', goldTransferred: 2 })]);
  });
});
