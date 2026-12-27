import type { GameState } from '@/core/types';
import type { AiGameState, OpponentChallenge } from '@/core/types/ai';
import { OPPONENT_CHALLENGE_PROFILES, type OpponentChallengeProfile } from './opponent-challenge.catalog';

export function isOpponentChallenge(value: unknown): value is OpponentChallenge {
  return value === 'explorer' || value === 'standard' || value === 'veteran';
}

export function resolveOpponentChallenge(
  state: Pick<AiGameState, 'opponentChallenge'>,
): OpponentChallenge {
  return isOpponentChallenge(state.opponentChallenge) ? state.opponentChallenge : 'standard';
}

// Per-civ challenge governs internal-pressure knobs (crises, unrest contagion)
// ONLY — AI opponent behavior always stays on the game-wide `opponentChallenge`.
export function resolveChallengeForCiv(
  state: Pick<GameState, 'opponentChallenge' | 'civilizations'>,
  civId: string,
): OpponentChallenge {
  const civ = state.civilizations[civId];
  if (civ?.isHuman && isOpponentChallenge(civ.challenge)) return civ.challenge;
  return resolveOpponentChallenge(state);
}

// Severity for world pressure (crises, pirate fleets). Humans: personal challenge.
// AI: ALWAYS 'standard' — never resolveChallengeForCiv, whose game-wide
// opponentChallenge would invert difficulty (veteran would make AI suffer MORE,
// making the game easier). Spec: docs/superpowers/specs/2026-07-11-world-pressure-symmetry-design.md
export function resolvePressureSeverityForCiv(
  state: Pick<GameState, 'opponentChallenge' | 'civilizations'>,
  civId: string,
): OpponentChallenge {
  const civ = state.civilizations[civId];
  if (civ?.isHuman) return resolveChallengeForCiv(state, civId);
  return 'standard';
}

export function getChallengeProfileForCiv(
  state: Pick<GameState, 'opponentChallenge' | 'civilizations'>,
  civId: string,
): OpponentChallengeProfile {
  return OPPONENT_CHALLENGE_PROFILES[resolveChallengeForCiv(state, civId)];
}
