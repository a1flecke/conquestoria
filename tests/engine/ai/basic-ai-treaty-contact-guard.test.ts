import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { processPreparedAITurn } from '@/engine/ai/basic-ai';
import { evaluateDiplomacy } from '@/engine/ai/ai-diplomacy';
import { TRADE_TECHS } from '@/domain/diplomacy/diplomacy-actions.rules';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

// Issue #435 defense-in-depth: even if the decision layer regresses and emits a
// treaty or war decision for an unmet civ (the June 2026 mass-discovery bug),
// the execution layer in basic-ai must refuse to write it.
const { A_REASON } = vi.hoisted(() => ({
  A_REASON: { gain: 1, unit: 'points' as const, drivers: [{ what: 'a test', worth: 1 }], text: '+1.0 points: a test +1.0' },
}));

vi.mock('@/engine/ai/ai-diplomacy', async importOriginal => {
  const actual = await importOriginal<typeof import('@/engine/ai/ai-diplomacy')>();
  return {
    ...actual,
    evaluateDiplomacy: vi.fn(() => [
      { action: 'trade_agreement', targetCiv: 'player', why: A_REASON },
      { action: 'declare_war', targetCiv: 'player', why: A_REASON },
    ]),
  };
});

describe('basic-ai treaty execution contact guard', () => {
  it('refuses rogue treaty and war decisions against a civ the actor has not met', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Rogue Decision Guard',
      seed: 'rogue-decision-guard',
    });
    state.era = 3;
    owned(state.civilizations, 'ai-1').knownCivilizations = [];
    owned(state.civilizations, 'player').knownCivilizations = [];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 30;
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 30;

    const result = processNonHumanMajorRound(state, new EventBus()).state;

    expect(fixtureValue(result.civilizations['ai-1']).diplomacy.treaties).toEqual([]);
    expect(fixtureValue(result.civilizations.player).diplomacy.treaties).toEqual([]);
    expect(fixtureValue(result.civilizations['ai-1']).diplomacy.atWarWith).toEqual([]);
    expect(fixtureValue(result.civilizations.player).diplomacy.atWarWith).toEqual([]);
  });
});

// #554: an AI offering a treaty to a human must not sign it instantly --
// the human has to accept a pending proposal in the diplomacy panel first.
describe('basic-ai treaty consent (#554)', () => {
  it('never writes a treaty into a human civ\'s state without consent', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Treaty Consent',
      seed: 'treaty-consent-human',
    });
    state.era = 3;
    owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
    owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 60;
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 60;
    state.pendingDiplomacyRequests = [];
    // #1221: the mocked decision bypasses the AI's own tech gating, so grant the unlock the real one would have needed.
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = [...TRADE_TECHS];

    const result = processNonHumanMajorRound(state, new EventBus()).state;

    expect(fixtureValue(result.civilizations.player).diplomacy.treaties).toHaveLength(0);
    expect(fixtureValue(result.civilizations['ai-1']).diplomacy.treaties).toHaveLength(0);
    expect(result.pendingDiplomacyRequests?.some(r =>
      r.type === 'treaty' && r.fromCivId === 'ai-1' && r.toCivId === 'player')).toBe(true);
  });

  it('still signs AI<->AI treaties instantly', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Treaty Consent AI-AI',
      seed: 'treaty-consent-ai-ai',
    });
    state.era = 3;
    const civIds = Object.keys(state.civilizations);
    const secondAiId = civIds.find(id => id !== 'ai-1' && id !== 'player')!;
    owned(state.civilizations, 'ai-1').knownCivilizations = [secondAiId];
    owned(state.civilizations, secondAiId).knownCivilizations = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships[secondAiId] = 60;
    ownedDiplomacy(owned(state.civilizations, secondAiId)).relationships['ai-1'] = 60;
    state.pendingDiplomacyRequests = [];
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = [...TRADE_TECHS]; // #1221: see above

    // Override this file's module-level mock (hardcoded to targetCiv: 'player')
    // for this one call, so the decision targets the other AI instead.
    vi.mocked(evaluateDiplomacy).mockReturnValueOnce([
      { action: 'trade_agreement', targetCiv: secondAiId, why: A_REASON },
    ]);

    const working = structuredClone(state);
    const prepared = prepareMajorCivStrategicPlan(structuredClone(working), 'ai-1');
    const result = processPreparedAITurn(working, prepared, new EventBus()).state;

    expect(fixtureValue(result.civilizations['ai-1']).diplomacy.treaties.some(t => t.type === 'trade_agreement')).toBe(true);
    expect(fixtureValue(result.civilizations[secondAiId]).diplomacy.treaties.some(t => t.type === 'trade_agreement')).toBe(true);
    expect(result.pendingDiplomacyRequests ?? []).toHaveLength(0);
  });
});
