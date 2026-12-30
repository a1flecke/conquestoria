import { describe, expect, it } from 'vitest';
import { isOvermatchedWar, rememberOvermatchedWar } from '@/engine/ai/ai-overmatched-war';
import { createNewGame } from '@/engine/setup/game-state';
import type { AIStrategicPlan, GameState } from '@/core/types';
import { declareMajorWar, makeMajorPeace } from '@/domain/diplomacy/diplomacy-war.commands';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';

const AI = 'ai-1';
const HUMAN = 'player';

const plan = (reasonCodes: AIStrategicPlan['reasonCodes']): AIStrategicPlan => ({
  id: 'war', actorId: AI, objective: 'capture', target: { kind: 'city', id: 'far', lastKnownPosition: { q: 9, r: 1 } },
  theaterId: 'test', phase: 'advancing', reasonCodes, commitment: 0.7, createdTurn: 0, reconsiderAfterTurn: 10,
  expiresAfterTurn: 40, lastProgressTurn: 0, requiredRoles: { frontline: 1 }, assignedUnitIds: [],
});

function atWar(reasonCodes: AIStrategicPlan['reasonCodes']): GameState {
  const state = createNewGame({ civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Overmatch', seed: 'overmatched-war' });
  return rememberOvermatchedWar(declareMajorWar(state, AI, HUMAN).state, AI, HUMAN, plan(reasonCodes));
}

describe('a war begun on an overmatched rival is remembered until peace (#2210)', () => {
  it('stands while the war does, for the civ that began it only', () => {
    const state = atWar(['overmatched-rival']);
    expect(isOvermatchedWar(state, AI, HUMAN)).toBe(true);
    expect(isOvermatchedWar(state, HUMAN, AI)).toBe(false);
    expect(isOvermatchedWar({ ...state, turn: state.turn + 200 }, AI, HUMAN)).toBe(true);
  });

  it('ends with peace, and a later war for another reason does not bring it back', () => {
    const settled = makeMajorPeace(atWar(['overmatched-rival']), AI, HUMAN).state;
    expect(isOvermatchedWar(settled, AI, HUMAN)).toBe(false);
    const again = rememberOvermatchedWar(declareMajorWar(settled, AI, HUMAN).state, AI, HUMAN, plan(['personality-war']));
    expect(isOvermatchedWar(again, AI, HUMAN)).toBe(false);
  });

  it('is not claimed by a war begun for another reason, or without a plan', () => {
    expect(isOvermatchedWar(atWar(['personality-war']), AI, HUMAN)).toBe(false);
    const state = createNewGame({ civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Overmatch', seed: 'overmatched-war' });
    expect(isOvermatchedWar(rememberOvermatchedWar(declareMajorWar(state, AI, HUMAN).state, AI, HUMAN, null), AI, HUMAN)).toBe(false);
  });

  it('survives a save and reload', () => {
    const file = parseSaveFile(serializeSaveFile(atWar(['overmatched-rival'])));
    if (file.status !== 'success') throw new Error(file.message);
    expect(isOvermatchedWar(normalizeLoadedState(file.state), AI, HUMAN)).toBe(true);
  });
});
