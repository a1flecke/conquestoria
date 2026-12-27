import type { GameState } from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import { withMajorCiv } from './major-civ-record.commands';
import { isOpponentChallenge, resolveChallengeForCiv, resolveOpponentChallenge } from './opponent-challenge.queries';

export function setPendingOpponentChallenge(
  state: GameState,
  challenge: OpponentChallenge,
): GameState {
  if (challenge === resolveOpponentChallenge(state)) {
    if (state.pendingOpponentChallenge === undefined) return state;
    const { pendingOpponentChallenge: _removed, ...withoutPending } = state;
    return withoutPending;
  }
  return state.pendingOpponentChallenge === challenge
    ? state
    : { ...state, pendingOpponentChallenge: challenge };
}

export function setPendingChallengeForCiv(
  state: GameState,
  civId: string,
  challenge: OpponentChallenge,
): GameState {
  const civ = state.civilizations[civId];
  if (!civ) return state;
  if (challenge === resolveChallengeForCiv(state, civId)) {
    if (civ.pendingChallenge === undefined) return state;
    return withMajorCiv(state, civId, ({ pendingChallenge: _removed, ...withoutPending }) => withoutPending);
  }
  return civ.pendingChallenge === challenge
    ? state
    : withMajorCiv(state, civId, current => ({ ...current, pendingChallenge: challenge }));
}

// Applies civId's own pendingChallenge (if any) — call whenever currentPlayer
// switches to civId, since "applies at the start of your next turn" means
// exactly that transition, not just the once-per-round hotseat cycle boundary.
export function applyPendingChallengeForCiv(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.pendingChallenge === undefined) return state;
  if (!isOpponentChallenge(civ.pendingChallenge)) {
    return withMajorCiv(state, civId, ({ pendingChallenge: _removed, ...withoutPending }) => withoutPending);
  }
  return withMajorCiv(state, civId, current => ({ ...current, challenge: current.pendingChallenge, pendingChallenge: undefined }));
}

export function applyPendingOpponentChallenge(state: GameState): GameState {
  if (state.pendingOpponentChallenge === undefined) return state;
  if (!isOpponentChallenge(state.pendingOpponentChallenge)) {
    const { pendingOpponentChallenge: _removed, ...withoutPending } = state;
    return withoutPending;
  }
  return {
    ...state,
    opponentChallenge: state.pendingOpponentChallenge,
    pendingOpponentChallenge: undefined,
  };
}
