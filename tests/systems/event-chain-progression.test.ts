import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { tickEventChainByKind } from '@/systems/event-chain-progression';
import { getFinancialPanicBailoutCost, getFinancialPanicGoldThreshold } from '@/systems/event-chain-definitions';
import { makeCrisisFixture } from './helpers/crisis-fixture';
import type { ActiveEventChain, GameState } from '@/core/types';

function chainAt(
  state: GameState,
  civId: string,
  overrides: Partial<ActiveEventChain> = {},
): ActiveEventChain {
  return {
    id: 'chain-1',
    kind: 'financial-panic',
    targetCivId: civId,
    cityIds: ['c1'],
    stageId: 'onset',
    startedTurn: state.turn,
    turnsInStage: 0,
    nextEvaluationTurn: state.turn,
    priorChoices: [],
    ...overrides,
  };
}

describe('event-chain-progression — financial-panic consequences (#990)', () => {
  it('still waits while a pending choice has not expired', () => {
    const { state, civId } = makeCrisisFixture({ turn: 50 });
    const chain = chainAt(state, civId, {
      pendingChoice: { stageId: 'onset', optionIds: ['bailout', 'austerity-reform', 'do-nothing'] },
      pendingChoiceExpiresTurn: 53,
    });
    const bus = new EventBus();

    const { record } = tickEventChainByKind(state, chain, bus);

    expect(record?.pendingChoice).toEqual({ stageId: 'onset', optionIds: ['bailout', 'austerity-reform', 'do-nothing'] });
  });

  it('auto-applies the default option once the pending-choice window expires, marked defaulted', () => {
    const { state, civId } = makeCrisisFixture({ turn: 53 });
    const chain = chainAt(state, civId, {
      startedTurn: 50,
      pendingChoice: { stageId: 'onset', optionIds: ['bailout', 'austerity-reform', 'do-nothing'] },
      pendingChoiceExpiresTurn: 53,
    });
    const bus = new EventBus();
    const events: any[] = [];
    bus.on('eventchain:choice-made', e => events.push(e));

    const { record } = tickEventChainByKind(state, chain, bus);

    expect(record?.pendingChoice).toBeUndefined();
    expect(record?.stageId).toBe('consequence');
    expect(record?.priorChoices).toEqual([{ stageId: 'onset', optionId: 'do-nothing', turn: 53, actorCivId: civId }]);
    expect(events).toEqual([{ chainId: 'chain-1', stageId: 'onset', optionId: 'do-nothing', actorCivId: civId, wasDefaulted: true }]);
  });

  it('bailout: always resolves cleanly and always charges its gold cost, regardless of war or gold recovery', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 54, era: 3 });
    const state = { ...base, civilizations: { ...base.civilizations, [civId]: { ...fixtureValue(base.civilizations[civId]), gold: 200 } } };
    const chain = chainAt(state, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [{ stageId: 'onset', optionId: 'bailout', turn: 50, actorCivId: civId }],
    });
    const bus = new EventBus();
    const events: any[] = [];
    bus.on('eventchain:resolved', e => events.push(e));

    const { record, state: nextState } = tickEventChainByKind(state, chain, bus);

    expect(record).toBeNull();
    expect(fixtureValue(nextState.civilizations[civId]).gold).toBe(200 - getFinancialPanicBailoutCost(3));
    expect(fixtureValue(nextState.cities.c1).unrestLevel).toBe(0); // guaranteed clean
    expect(events).toEqual([{ chainId: 'chain-1', kind: 'financial-panic', civId, outcome: 'resolved', priorChoices: chain.priorChoices }]);
  });

  it('bailout never overdraws — caps the charge at whatever gold is on hand', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 54, era: 3 });
    const state = { ...base, civilizations: { ...base.civilizations, [civId]: { ...fixtureValue(base.civilizations[civId]), gold: 5 } } };
    const chain = chainAt(state, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [{ stageId: 'onset', optionId: 'bailout', turn: 50, actorCivId: civId }],
    });
    const bus = new EventBus();

    const { state: nextState } = tickEventChainByKind(state, chain, bus);

    expect(fixtureValue(nextState.civilizations[civId]).gold).toBe(0);
    expect(fixtureValue(nextState.cities.c1).unrestLevel).toBe(0);
  });

  it('reform: resolves cleanly at peace (this PR\'s "reform is optimal" scenario)', () => {
    const { state, civId } = makeCrisisFixture({ turn: 54, era: 3 }); // no war by default
    const chain = chainAt(state, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [{ stageId: 'onset', optionId: 'austerity-reform', turn: 50, actorCivId: civId }],
    });
    const bus = new EventBus();

    const { state: nextState } = tickEventChainByKind(state, chain, bus);

    expect(fixtureValue(nextState.civilizations[civId]).gold).toBe(fixtureValue(state.civilizations[civId]).gold); // no cost
    expect(fixtureValue(nextState.cities.c1).unrestLevel).toBe(0);
  });

  it('reform: fails into unrest (not revolt) when still at war', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 54, era: 3, includeSecondHuman: true });
    const state = {
      ...base,
      civilizations: {
        ...base.civilizations,
        [civId]: { ...fixtureValue(base.civilizations[civId]), diplomacy: { ...fixtureValue(base.civilizations[civId]).diplomacy, atWarWith: ['p2'] } },
      },
    };
    const chain = chainAt(state, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [{ stageId: 'onset', optionId: 'austerity-reform', turn: 50, actorCivId: civId }],
    });
    const bus = new EventBus();

    const { state: nextState } = tickEventChainByKind(state, chain, bus);

    expect(fixtureValue(nextState.cities.c1).unrestLevel).toBe(1);
    expect(fixtureValue(nextState.cities.c1).unrestTurns).toBe(0);
  });

  it('do-nothing: resolves for free when gold has already recovered (this PR\'s "do-nothing is optimal" scenario)', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 54, era: 3 });
    const threshold = getFinancialPanicGoldThreshold(3);
    const state = { ...base, civilizations: { ...base.civilizations, [civId]: { ...fixtureValue(base.civilizations[civId]), gold: threshold } } };
    const chain = chainAt(state, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [{ stageId: 'onset', optionId: 'do-nothing', turn: 50, actorCivId: civId }],
    });
    const bus = new EventBus();

    const { state: nextState } = tickEventChainByKind(state, chain, bus);

    expect(fixtureValue(nextState.civilizations[civId]).gold).toBe(threshold);
    expect(fixtureValue(nextState.cities.c1).unrestLevel).toBe(0);
  });

  it('do-nothing: forces a revolt when gold never recovered (worst outcome, this PR\'s "bailout is optimal" scenario counterpart)', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 54, era: 3 });
    const state = { ...base, civilizations: { ...base.civilizations, [civId]: { ...fixtureValue(base.civilizations[civId]), gold: 1 } } };
    const chain = chainAt(state, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [{ stageId: 'onset', optionId: 'do-nothing', turn: 50, actorCivId: civId }],
    });
    const bus = new EventBus();

    const { state: nextState } = tickEventChainByKind(state, chain, bus);

    expect(fixtureValue(nextState.cities.c1).unrestLevel).toBe(2);
  });

  it('never re-resolves a chain before its nextEvaluationTurn', () => {
    const { state, civId } = makeCrisisFixture({ turn: 51 });
    const chain = chainAt(state, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54, // still in the future
      priorChoices: [{ stageId: 'onset', optionId: 'do-nothing', turn: 50, actorCivId: civId }],
    });
    const bus = new EventBus();

    const { record } = tickEventChainByKind(state, chain, bus);

    expect(record?.stageId).toBe('consequence');
  });

  it('an unresolvable target civ resolves as invalid rather than throwing', () => {
    const { state, civId } = makeCrisisFixture({ turn: 54 });
    const chain = chainAt(state, civId, {
      targetCivId: 'ghost-civ',
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [],
    });
    const bus = new EventBus();
    const events: any[] = [];
    bus.on('eventchain:resolved', e => events.push(e));

    const { record } = tickEventChainByKind(state, chain, bus);

    expect(record).toBeNull();
    expect(events[0].outcome).toBe('invalid');
  });

  it('does not inject unrest into a city captured by another civ before consequence resolution', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 54, era: 3 });
    const state = {
      ...base,
      civilizations: { ...base.civilizations, [civId]: { ...fixtureValue(base.civilizations[civId]), gold: 1 } },
      cities: { ...base.cities, c1: { ...fixtureValue(base.cities.c1), owner: 'ai-1', unrestLevel: 0 as const } },
    };
    const chain = chainAt(state, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [{ stageId: 'onset', optionId: 'do-nothing', turn: 50, actorCivId: civId }],
    });
    const bus = new EventBus();

    const { record, state: nextState } = tickEventChainByKind(state, chain, bus);
    expect(record).toBeNull();
    expect(fixtureValue(nextState.cities.c1).unrestLevel).toBe(0);
  });

  it('resolves as invalid for an eliminated civ and never credits gold when bailout resolves in debt', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 54, era: 3 });
    const elimState = {
      ...base,
      civilizations: { ...base.civilizations, [civId]: { ...fixtureValue(base.civilizations[civId]), isEliminated: true } },
    };
    const chain = chainAt(elimState, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [{ stageId: 'onset', optionId: 'emergency-bailout', turn: 50, actorCivId: civId }],
    });
    const bus = new EventBus();
    const events: Array<{ outcome: string }> = [];
    bus.on('eventchain:resolved', e => events.push(e));
    const elimResult = tickEventChainByKind(elimState, chain, bus);
    expect(elimResult.record).toBeNull();
    expect(events[0]?.outcome).toBe('invalid');

    const debtState = {
      ...base,
      civilizations: { ...base.civilizations, [civId]: { ...fixtureValue(base.civilizations[civId]), gold: -25 } },
    };
    const debtResult = tickEventChainByKind(debtState, chain, new EventBus());
    expect(fixtureValue(debtResult.state.civilizations[civId]).gold).toBe(-25);
  });

  it('ignores eliminated war opponents during reform and sanitizes non-finite gold during bailout', () => {
    const { state: base, civId } = makeCrisisFixture({ turn: 54, era: 3 });
    const elimWarState = {
      ...base,
      civilizations: {
        ...base.civilizations,
        [civId]: {
          ...fixtureValue(base.civilizations[civId]),
          diplomacy: { ...fixtureValue(base.civilizations[civId]).diplomacy, atWarWith: ['ai-dead'] },
        },
        'ai-dead': { ...fixtureValue(base.civilizations[civId]), id: 'ai-dead', isEliminated: true },
      },
    };
    const reformChain = chainAt(elimWarState, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [{ stageId: 'onset', optionId: 'austerity-reform', turn: 50, actorCivId: civId }],
    });
    const reformResult = tickEventChainByKind(elimWarState, reformChain, new EventBus());
    expect(fixtureValue(reformResult.state.cities.c1).unrestLevel).toBe(0);

    const nanGoldState = {
      ...base,
      civilizations: {
        ...base.civilizations,
        [civId]: { ...fixtureValue(base.civilizations[civId]), gold: Number.NaN },
      },
    };
    const bailoutChain = chainAt(nanGoldState, civId, {
      stageId: 'consequence',
      nextEvaluationTurn: 54,
      priorChoices: [{ stageId: 'onset', optionId: 'bailout', turn: 50, actorCivId: civId }],
    });
    const bailoutResult = tickEventChainByKind(nanGoldState, bailoutChain, new EventBus());
    expect(fixtureValue(bailoutResult.state.civilizations[civId]).gold).toBe(0);
  });

  it('sanitizes non-finite turnsInStage and treats non-finite nextEvaluationTurn as due', () => {
    const { state, civId } = makeCrisisFixture({ turn: 54, era: 3 });
    const waitingChain = chainAt(state, civId, {
      stageId: 'consequence',
      turnsInStage: Number.NaN,
      nextEvaluationTurn: 60,
      priorChoices: [{ stageId: 'onset', optionId: 'austerity-reform', turn: 50, actorCivId: civId }],
    });
    const waitingResult = tickEventChainByKind(state, waitingChain, new EventBus());
    expect(waitingResult.record?.turnsInStage).toBe(1);

    const nanEvalChain = chainAt(state, civId, {
      stageId: 'consequence',
      turnsInStage: Number.NaN,
      nextEvaluationTurn: Number.NaN,
      priorChoices: [{ stageId: 'onset', optionId: 'austerity-reform', turn: 50, actorCivId: civId }],
    });
    const resolvedResult = tickEventChainByKind(state, nanEvalChain, new EventBus());
    expect(resolvedResult.record).toBeNull();

    const pendingChain = chainAt(state, civId, {
      stageId: 'onset',
      pendingChoice: { stageId: 'onset', optionIds: ['bailout', 'austerity-reform', 'do-nothing'] },
      pendingChoiceExpiresTurn: 50,
    });
    const nanTurnPending = tickEventChainByKind({ ...state, turn: Number.NaN }, pendingChain, new EventBus());
    expect(nanTurnPending.record?.pendingChoice?.stageId).toBe('onset');

    const nanExpiryPending = tickEventChainByKind(state, { ...pendingChain, pendingChoiceExpiresTurn: Number.NaN }, new EventBus());
    expect(nanExpiryPending.record?.pendingChoice?.stageId).toBe('onset');
  });
});

