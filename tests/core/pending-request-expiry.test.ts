import type { WorkingState } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { processTurn } from '@/engine/turn/turn-manager';
import { PENDING_DIPLOMATIC_REQUEST_TTL_TURNS } from '@/domain/diplomacy/diplomacy-requests.commands';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';

/**
 * A completed round must not hand the next turn a request that has already expired. Loading drops expired requests,
 * so if the round kept one, a game saved there would continue differently from one that was never reloaded: the
 * stale request still blocks a fresh one of the same pair for the whole next round. Found by the long-horizon
 * save/reload continuity test (a peace request issued on turn 291 still pending on turn 301).
 */
function withRequestAboutToExpire(): WorkingState {
  const state = createNewGame({ civType: 'rome', seed: 'pending-request-expiry', mapSize: 'small', opponentCount: 2,
    gameTitle: 'pending-request-expiry', settingsOverrides: { tutorialEnabled: false },
  });
  const [aiId] = Object.keys(state.civilizations).filter(id => !state.civilizations[id]!.isHuman);
  state.turn = 20;
  // One turn from its limit: live this turn, expired once the round advances the turn counter.
  const turnIssued = state.turn - (PENDING_DIPLOMATIC_REQUEST_TTL_TURNS - 1);
  state.pendingDiplomacyRequests = [
    { id: `peace:${aiId}:player:${turnIssued}`, type: 'peace', fromCivId: aiId!, toCivId: 'player', turnIssued },
  ];
  return state;
}

describe('pending diplomatic requests at the end of a round', () => {
  it('a request whose limit the new turn reaches is gone when the round ends', () => {
    const next = processTurn(withRequestAboutToExpire(), new EventBus());
    expect(next.turn).toBe(21);
    expect(next.pendingDiplomacyRequests).toEqual([]);
  });

  it('the state a round ends with already equals what a save of it loads to', () => {
    const next = processTurn(withRequestAboutToExpire(), new EventBus());
    const parsed = parseSaveFile(serializeSaveFile(next));
    if (parsed.status !== 'success') throw new Error(parsed.message);
    expect(normalizeLoadedState(parsed.state).pendingDiplomacyRequests).toEqual(next.pendingDiplomacyRequests);
  });

  it('a request with turns to spare survives the round', () => {
    const state = withRequestAboutToExpire();
    state.pendingDiplomacyRequests = state.pendingDiplomacyRequests!.map(request => ({ ...request, turnIssued: state.turn - 1 }));
    expect(processTurn(state, new EventBus()).pendingDiplomacyRequests).toHaveLength(1);
  });
});
