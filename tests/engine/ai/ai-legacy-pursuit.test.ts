import { owned } from '../../helpers/owned-state';
import { describe, it, expect } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import {
  evaluateAILegacyPlan,
  getAILegacyProductionMultiplier,
  getPersonalityLegacyAffinities,
} from '@/engine/ai/ai-legacy-pursuit';

describe('AI Legacy Victory Pursuit & Counterplay (#1125)', () => {
  it('maps AI personalities to matching Legacy path affinities', () => {
    const trader = getPersonalityLegacyAffinities({
      traits: ['trader'],
      warLikelihood: 0.2,
      expansionDrive: 0.5,
      diplomacyFocus: 0.5,
    });
    expect(trader.economic).toBeGreaterThan(trader.diplomatic);

    const diplomat = getPersonalityLegacyAffinities({
      traits: ['diplomatic'],
      warLikelihood: 0.1,
      expansionDrive: 0.3,
      diplomacyFocus: 0.9,
    });
    expect(diplomat.diplomatic).toBeGreaterThan(diplomat.economic);
  });

  it('nudges production weights for Economic and Cultural preferred paths', () => {
    expect(getAILegacyProductionMultiplier({ preferredPath: 'economic', pathScores: { economic: 2, cultural: 1, diplomatic: 1 }, stage2Threats: [] }, 'marketplace')).toBe(1.35);
    expect(getAILegacyProductionMultiplier({ preferredPath: 'cultural', pathScores: { economic: 1, cultural: 2, diplomatic: 1 }, stage2Threats: [] }, 'legendary:great-pyramid')).toBe(1.35);
    expect(getAILegacyProductionMultiplier({ preferredPath: 'diplomatic', pathScores: { economic: 1, cultural: 1, diplomatic: 2 }, stage2Threats: [] }, 'marketplace')).toBe(1);
  });

  it('only detects Stage-2 rival threats for civilizations the AI has actually met', () => {
    const state = createNewGame('rome', 'ai-legacy-threat', 'small');
    const playerId = state.currentPlayer;
    const aiId = Object.keys(state.civilizations).find(id => id !== playerId)!;

    // Player hits Stage 2, but AI has not met player yet
    owned(state.civilizations, aiId).knownCivilizations = [];
    owned(state.civilizations, playerId).knownCivilizations = [];
    state.legacyVictory = {
      milestonesByCiv: {
        [playerId]: { economic: { highestStage: 2, stage1Turn: 25, stage2Turn: 60 } },
      },
    };

    const blindPlan = evaluateAILegacyPlan(state, aiId)!;
    expect(blindPlan.stage2Threats).toHaveLength(0);

    // Once AI meets player, Stage-2 threat is detected
    owned(state.civilizations, aiId).knownCivilizations = [playerId];
    const awarePlan = evaluateAILegacyPlan(state, aiId)!;
    expect(awarePlan.stage2Threats).toEqual([{ civId: playerId, pathId: 'economic' }]);
  });
});
