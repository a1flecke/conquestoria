import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { chooseEventChainOption } from '@/systems/event-chain-choices';
import { makeCrisisFixture } from './helpers/crisis-fixture';
import type { ActiveEventChain, GameState } from '@/core/types';

function withPendingChain(state: GameState, civId: string, overrides: Partial<ActiveEventChain> = {}): GameState {
  const chain: ActiveEventChain = {
    id: 'chain-1',
    kind: 'financial-panic',
    targetCivId: civId,
    cityIds: ['c1'],
    stageId: 'onset',
    startedTurn: state.turn,
    turnsInStage: 0,
    nextEvaluationTurn: state.turn,
    priorChoices: [],
    pendingChoice: { stageId: 'onset', optionIds: ['bailout', 'austerity-reform', 'do-nothing'] },
    pendingChoiceExpiresTurn: state.turn + 3,
    ...overrides,
  };
  return { ...state, activeEventChains: { 'chain-1': chain } };
}

describe('event-chain-choices (#990)', () => {
  it('records the choice, clears pendingChoice, and advances to the consequence stage', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 50 });
    const state = withPendingChain(base, civId);
    const bus = new EventBus();

    const result = chooseEventChainOption(state, 'chain-1', 'bailout', civId, bus);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const chain = result.state.activeEventChains!['chain-1'];
    expect(fixtureValue(chain).pendingChoice).toBeUndefined();
    expect(fixtureValue(chain).stageId).toBe('consequence');
    expect(fixtureValue(chain).nextEvaluationTurn).toBe(50 + 4);
    expect(fixtureValue(chain).priorChoices).toEqual([{ stageId: 'onset', optionId: 'bailout', turn: 50, actorCivId: civId }]);
  });

  it('rejects a choice from a civ that does not own the chain', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 50, includeSecondHuman: true });
    const state = withPendingChain(base, civId);
    const bus = new EventBus();

    const result = chooseEventChainOption(state, 'chain-1', 'bailout', 'p2', bus);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/not your decision/i);
    expect(result.state.activeEventChains!['chain-1']).toEqual(fixtureValue(state.activeEventChains!['chain-1']));
  });

  it('rejects an unknown chain id', () => {
    const { state, civId } = makeCrisisFixture({ turn: 50 });
    const bus = new EventBus();

    const result = chooseEventChainOption(state, 'no-such-chain', 'bailout', civId, bus);

    expect(result.ok).toBe(false);
  });

  it('rejects a choice once no decision is pending', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 50 });
    const state = withPendingChain(base, civId, { pendingChoice: undefined, stageId: 'consequence' });
    const bus = new EventBus();

    const result = chooseEventChainOption(state, 'chain-1', 'bailout', civId, bus);

    expect(result.ok).toBe(false);
  });

  it('rejects an option id that is not offered', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 50 });
    const state = withPendingChain(base, civId);
    const bus = new EventBus();

    const result = chooseEventChainOption(state, 'chain-1', 'not-a-real-option', civId, bus);

    expect(result.ok).toBe(false);
  });

  it('an unknown stageId (corrupted state) clears pendingChoice rather than silently restarting at onset', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 50 });
    const state = withPendingChain(base, civId, { stageId: 'not-a-real-stage' });
    const bus = new EventBus();

    const result = chooseEventChainOption(state, 'chain-1', 'bailout', civId, bus);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const chain = result.state.activeEventChains!['chain-1'];
    expect(fixtureValue(chain).pendingChoice).toBeUndefined();
    expect(fixtureValue(chain).stageId).toBe('not-a-real-stage'); // unchanged, never silently reset to 'onset'
  });

  it('emits eventchain:choice-made exactly once, with wasDefaulted false', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 50 });
    const state = withPendingChain(base, civId);
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('eventchain:choice-made', e => events.push(e));

    chooseEventChainOption(state, 'chain-1', 'do-nothing', civId, bus);

    expect(events).toEqual([{ chainId: 'chain-1', stageId: 'onset', optionId: 'do-nothing', actorCivId: civId, wasDefaulted: false }]);
  });

  it('rejects eliminated civilizations trying to choose an event chain option', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 50 });
    const pending = withPendingChain(base, civId);
    const eliminated = {
      ...pending,
      civilizations: {
        ...pending.civilizations,
        [civId]: { ...pending.civilizations[civId]!, isEliminated: true },
      },
    };
    const result = chooseEventChainOption(eliminated, 'chain-1', 'do-nothing', civId, new EventBus());
    expect(result.ok).toBe(false);
    expect(result.state).toBe(eliminated);
  });

  it('rejects missing actor civs and non-finite state.turn', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 50 });
    const missingCivState = withPendingChain(base, 'ghost-civ');
    const missingRes = chooseEventChainOption(missingCivState, 'chain-1', 'do-nothing', 'ghost-civ', new EventBus());
    expect(missingRes.ok).toBe(false);
    expect(missingRes.state).toBe(missingCivState);

    const nanTurnState = { ...withPendingChain(base, civId), turn: Number.NaN };
    const nanTurnRes = chooseEventChainOption(nanTurnState, 'chain-1', 'do-nothing', civId, new EventBus());
    expect(nanTurnRes.ok).toBe(false);
    expect(nanTurnRes.state).toBe(nanTurnState);
  });

  it('falls back to finite chain.startedTurn when applyEventChainChoice receives non-finite state.turn', async () => {
    const { applyEventChainChoice } = await import('@/systems/event-chain-choices');
    const { state: base, civId } = makeCrisisFixture({ turn: 50 });
    const pending = withPendingChain(base, civId);
    const chain = pending.activeEventChains!['chain-1']!;
    const advanced = applyEventChainChoice({ ...pending, turn: Number.NaN }, chain, 'bailout', civId, new EventBus(), true);
    expect(Number.isFinite(advanced.nextEvaluationTurn)).toBe(true);
    expect(advanced.nextEvaluationTurn).toBe(50 + 4);
    expect(advanced.priorChoices.at(-1)?.turn).toBe(50);
  });
});
