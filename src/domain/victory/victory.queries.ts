import type { PendingEvent, CommandOutcome } from '@/kernel/event-bus';
import { requireIndex } from '@/kernel/record-entry';
import type { GameState } from '@/core/types';
import { isDiplomaticRequestLive } from '@/domain/diplomacy';
import { canPetitionIndependence } from '@/domain/diplomacy';
import { evaluateDominationFacts, type DominationProgress } from './domination-rules.queries';
import { buildDominationActorFacts } from './domination-sovereignty.queries';
import { getAllWorldRaceKinds, getWorldRaceDefinition } from './world-race.catalog';
import { checkLegacyVictory, updateLegacyMilestones } from './legacy-victory.queries';
import { compareIds } from '@/kernel/compare';
import { hasCompetitiveFoundingRecords } from '@/domain/civs';

export function getDominationProgress(state: GameState, civId: string): DominationProgress {
  return evaluateDominationFacts(
    buildDominationActorFacts(state),
    civId,
    hasCompetitiveFoundingRecords(state),
  );
}

export function checkDominationVictory(state: GameState): string | null {
  const facts = buildDominationActorFacts(state);
  const competitive = hasCompetitiveFoundingRecords(state);
  const candidates = facts
    .filter(fact => evaluateDominationFacts(facts, fact.civId, competitive).conditionMet)
    .map(fact => fact.civId);

  return candidates.length === 1 ? requireIndex(candidates, 0) : null;
}

export function getDominationResolutionBlocker(
  state: GameState,
  contenderId: string,
): { kind: 'independence'; requestIds: string[] } | null {
  const directVassalIds = new Set(getDominationProgress(state, contenderId).directVassalIds);
  const requestIds = (state.pendingDiplomacyRequests ?? [])
    .filter(request => request.type === 'independence'
      && request.toCivId === contenderId
      && directVassalIds.has(request.fromCivId)
      && isDiplomaticRequestLive(state, request)
      && canPetitionIndependence(state, request.fromCivId))
    .map(request => request.id)
    .sort(compareIds);
  return requestIds.length > 0 ? { kind: 'independence', requestIds } : null;
}

export function finalizeDominationVictory(state: GameState): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  if (state.gameOver) return { state: state, events };
  const victorId = checkDominationVictory(state);
  if (!victorId || getDominationResolutionBlocker(state, victorId)) return { state: state, events };
  const finished: GameState = { ...state, gameOver: true, winner: victorId, gameOverReason: 'domination' };
  events.push({ type: 'victory:resolved', data: { winnerId: victorId, reason: 'domination', turn: state.turn } });
  return { state: finished, events };
}


/**
 * #986: converts a world race's own resolved winner into a full victory when that
 * race's definition says so (`endsGameAs`). This is the ONLY place a race outcome
 * becomes `state.gameOver` -- `world-race-system.ts` decides winners and pays
 * rewards for every race identically, with no notion of "this one ends the game".
 * Called right after `finalizeDominationVictory` for the same reason: both read an
 * already-resolved fact off state and turn it into the terminal transition exactly
 * once.
 */
export function finalizeScienceVictory(state: GameState): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  if (state.gameOver) return { state: state, events };
  for (const kind of getAllWorldRaceKinds()) {
    const definition = getWorldRaceDefinition(kind);
    if (!definition.endsGameAs) continue;
    const winnerId = state.worldRaces?.[kind]?.winnerCivId;
    const winnerCiv = winnerId ? state.civilizations[winnerId] : undefined;
    if (!winnerId || !winnerCiv || winnerCiv.isEliminated) continue;
    const finished: GameState = { ...state, gameOver: true, winner: winnerId, gameOverReason: definition.endsGameAs };
    events.push({ type: 'victory:resolved', data: { winnerId, reason: definition.endsGameAs, turn: state.turn } });
    return { state: finished, events };
  }
  return { state: state, events };
}

/**
 * #1125: updates Legacy Victory stage milestones (emitting one-time stage notifications
 * and Stage-2 rival alerts) and resolves Stage-3 Legacy Victories (solo or Legacy Pact
 * co-winners) at the shared end-of-round checkpoint right after Domination and Science.
 */
export function finalizeLegacyVictory(state: GameState): CommandOutcome<GameState> {
  if (state.gameOver) return { state, events: [] };
  const milestones = updateLegacyMilestones(state);
  const events: PendingEvent[] = [...milestones.events];
  const withMilestones = milestones.state;
  const resolved = checkLegacyVictory(withMilestones);
  if (!resolved) return { state: withMilestones, events };
  const winners = resolved.winners.length > 1 ? [...resolved.winners] : undefined;
  const finished: GameState = {
    ...withMilestones,
    gameOver: true,
    winner: resolved.winnerId,
    ...(winners ? { winners } : {}),
    gameOverReason: resolved.pathId,
  };
  events.push({
    type: 'victory:resolved',
    data: {
      winnerId: resolved.winnerId,
      ...(winners ? { winners } : {}),
      reason: resolved.pathId,
      turn: withMilestones.turn,
    },
  });
  return { state: finished, events };
}
