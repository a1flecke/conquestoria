import type { WorkingState } from '@/core/working-state';
import type { GameState, MinorCivState } from '@/core/types';
import { requireIndex } from '@/kernel/record-entry';

/**
 * Puts a changed record for one city-state on `state`, the caller's own working copy. The record it replaces is never
 * written, so a reference taken earlier keeps the old values: read the city-state from `state` again afterwards.
 */
export function replaceMinorCiv(
  state: WorkingState,
  minorCivId: string,
  changes: Partial<MinorCivState>,
): void {
  state.minorCivs[minorCivId] = { ...requireIndex(state.minorCivs, minorCivId), ...changes };
}

/** `state` with a changed record for one city-state. */
export function withMinorCiv(state: GameState, minorCivId: string, changes: Partial<MinorCivState>): GameState {
  return {
    ...state,
    minorCivs: { ...state.minorCivs, [minorCivId]: { ...requireIndex(state.minorCivs, minorCivId), ...changes } },
  };
}

/** Retire active obligations and orders together on the transition's private copy.
 * Load normalization also discards plans for destroyed city-states. */
export function retireMinorCiv(state: WorkingState, minorCivId: string): void {
  replaceMinorCiv(state, minorCivId, {
    isDestroyed: true,
    activeQuests: {},
    chainStatusByCiv: {},
    questCooldownUntilByCiv: {},
    lastNotifiedStatusByCiv: {},
  });
  if (state.opponentAI) {
    const { [minorCivId]: _plan, ...minorCivs } = state.opponentAI.minorCivs;
    state.opponentAI = { ...state.opponentAI, minorCivs };
  }
}

/** Starting either a voluntary or forced war permanently ends the current quest promise. */
export function endMinorCivQuestForWar(minor: MinorCivState, majorCivId: string, turn: number): { minor: MinorCivState; brokenChainId?: string } {
  const safeTurn = Number.isFinite(turn) ? Math.max(0, turn) : 0;
  const chainStatusByCiv = { ...minor.chainStatusByCiv };
  const status = chainStatusByCiv[majorCivId];
  let brokenChainId: string | undefined;
  if (status?.status === 'allied') {
    chainStatusByCiv[majorCivId] = { chainId: status.chainId, status: 'broken', statusTurn: safeTurn, earnedTurn: status.earnedTurn };
    brokenChainId = status.chainId;
  } else if (status?.status === 'pending') {
    delete chainStatusByCiv[majorCivId];
  }
  const activeQuests = { ...minor.activeQuests };
  delete activeQuests[majorCivId];
  return { minor: { ...minor, chainStatusByCiv, activeQuests,
    questCooldownUntilByCiv: { ...minor.questCooldownUntilByCiv, [majorCivId]: safeTurn + 3 },
  }, ...(brokenChainId ? { brokenChainId } : {}) };
}
