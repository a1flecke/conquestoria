import { publish, published } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { finalizeDominationVictory, finalizeLegacyVictory, finalizeScienceVictory } from '@/systems/victory-system';
import { applyPendingOpponentChallenge } from '@/domain/civs';
import { normalizeOpponentAIState } from '@/engine/ai/opponent-ai-state';
import { civilizationLivenessTransitionEvents, reconcileCivilizationLiveness } from '@/systems/civilization-elimination-system';
import { finalizeSoloDefeat } from '@/engine/turn/hotseat-outcome';
import { pruneExpiredDiplomaticRequests } from '@/domain/diplomacy';
import { pruneLapsedPirateRecords } from '@/systems/pirate-lapse';
import type { RoundPhase, RoundPhaseContext } from './types';

export function finalizeOpponentRoundState(state: GameState): GameState {
  const normalized = normalizeOpponentAIState(state);
  if (normalized.opponentAI!.lastFinalizedRound === normalized.turn) return state;
  const withChallenge = applyPendingOpponentChallenge(normalized);
  return {
    ...withChallenge,
    opponentAI: {
      ...withChallenge.opponentAI!,
      migrationGraceRoundsRemaining: Math.max(
        0,
        withChallenge.opponentAI!.migrationGraceRoundsRemaining - 1,
      ),
      lastFinalizedRound: state.turn,
    },
  };
}

/**
 * Closes the round: reconcile civilization liveness once more (everything above can end a civ), settle the AI
 * container's round state, advance the turn counter, then resolve the victories that depend on the finished round and,
 * failing those, a solo defeat.
 * `turn:start` is announced last, for the NEW turn.
 */
function runFinalization(state: GameState, context: RoundPhaseContext): GameState {
  let newState = state;
  const { bus } = context;
  const liveness = reconcileCivilizationLiveness(newState, newState);
  publish(bus, civilizationLivenessTransitionEvents(liveness));
  newState = finalizeOpponentRoundState(liveness.state);

  // --- Advance turn ---
  newState = { ...newState, turn: newState.turn + 1 };
  // #554: requests nobody answered expire once per round. Pruned against the NEW turn, so the state the next turn
  // starts from (and a save of it) never holds one already past its limit; loading drops those, and a stale request
  // left in a live game would block a fresh one of the same pair for a whole round that a reloaded game does not.
  newState = pruneExpiredDiplomaticRequests(newState);
  // #1985: likewise a pirate contract, tribute protection or pressure suppression that ends with the new turn.
  const pirates = pruneLapsedPirateRecords(newState.pirates, newState.turn);
  if (pirates !== newState.pirates) newState = { ...newState, pirates };
  newState = published(bus, finalizeDominationVictory(newState));
  newState = published(bus, finalizeScienceVictory(newState));
  newState = published(bus, finalizeLegacyVictory(newState));
  newState = finalizeSoloDefeat(newState);
  bus.emit('turn:start', { turn: newState.turn, playerId: newState.currentPlayer });
  return newState;
}

export const finalizationPhase: RoundPhase = { id: 'finalization', run: runFinalization };
