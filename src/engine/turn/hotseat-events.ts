import type { WorkingState } from '../../core/working-state';
import type { GameState, GameEvent } from '../../core/types';
import type { CouncilInterrupt } from '@/core/types/council';
import { createEmptyOpponentAIState, getCivilizationLiveness, getOwnedCityCount, getOwnedUnitCount } from '@/domain/civs';
import { resolveCivilizationEra } from '@/domain/research';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { draftOf } from '@/kernel/immutability';

type PendingEvents = NonNullable<GameState['pendingEvents']>;

/** `pending` with `event` queued for `civId`. Pure: `pending` and its lists are never written (#1996). */
export function withCollectedEvent(
  pending: PendingEvents,
  civId: string,
  event: GameEvent,
): PendingEvents {
  return { ...pending, [civId]: [...(pending[civId] ?? []), event] };
}

/** `pending` with a council interrupt queued for `civId` (pure, like `withCollectedEvent`). */
export function withCollectedCouncilInterrupt(
  pending: PendingEvents,
  civId: string,
  interrupt: CouncilInterrupt,
  turn: number,
): PendingEvents {
  return withCollectedEvent(pending, civId, {
    type: 'council:interrupt',
    message: interrupt.summary,
    turn,
  });
}

export function getEventsForPlayer(
  pending: PendingEvents,
  civId: string,
): readonly GameEvent[] {
  return pending[civId] ?? [];
}

export function clearEventsForPlayer(
  pending: PendingEvents,
  civId: string,
): PendingEvents {
  return {
    ...pending,
    [civId]: [],
  };
}

// MR2 (#551): pendingEvents is hot-seat-only -- solo saves from before the
// delivery contract may carry stale queued events (from the previously
// unconditional first-contact/strategic-warning queueing) that would never
// drain, since solo always toasts immediately instead of deferring. Mutates
// state in place, matching migrateLegacySave's existing convention.
export function clearStaleSoloPendingEvents(state: WorkingState): void {
  if (state.hotSeat) return;
  if (!state.pendingEvents) return;
  if (Object.values(state.pendingEvents).some(list => list.length > 0)) {
    state.pendingEvents = {};
  }
}

/**
 * Projects the immutable, viewer-authorized `visibleEventsSinceLastTurn` list (#2470 / M3.3).
 * Rejects unknown/eliminated viewers, untrusted legacy history (`trust === 'legacy-untrusted'`),
 * and any event whose immutable event-time `visibleToViewerIds` excludes `viewerId`.
 */
export function projectVisibleEventsSinceLastTurn(
  state: GameState,
  viewerId: string,
): readonly GameEvent[] {
  if (!viewerId || !getCivilizationLiveness(state, viewerId).living) return [];
  const queued = state.pendingEvents?.[viewerId] ?? [];
  const authorized: GameEvent[] = [];
  for (const event of queued) {
    if (event.trust === 'legacy-untrusted') continue;
    if (event.visibleToViewerIds !== undefined && !event.visibleToViewerIds.includes(viewerId)) {
      continue;
    }
    authorized.push(structuredClone(event));
  }
  return authorized;
}

export interface TurnSummary {
  turn: number;
  era: number;
  gold: number;
  cities: number;
  units: number;
  currentResearch: string | null;
  researchProgress: number;
  atWarWith: string[];
  allies: string[];
  events: readonly GameEvent[];
  readonly visibleEventsSinceLastTurn: readonly GameEvent[];
}

export function generateSummary(
  state: GameState,
  civId: string,
): TurnSummary {
  const civ = state.civilizations[civId];
  const visibleEventsSinceLastTurn = projectVisibleEventsSinceLastTurn(state, civId);

  const allies = civ?.diplomacy.treaties
    .filter(t => t.type === 'alliance')
    .map(t => t.civA === civId ? t.civB : t.civA) ?? [];

  return {
    turn: state.turn,
    era: civ ? resolveCivilizationEra(civ.techState.completed) : 1,
    gold: civ?.gold ?? 0,
    cities: civ ? getOwnedCityCount(state, civId) : 0,
    units: civ ? getOwnedUnitCount(state, civId) : 0,
    currentResearch: civ?.techState.currentResearch ?? null,
    researchProgress: civ?.techState.researchProgress ?? 0,
    // Handoff card lists these as enemy empires — major-civ wars only (#1041).
    atWarWith: majorCivWarOpponentIds(civ?.diplomacy.atWarWith),
    allies,
    events: visibleEventsSinceLastTurn,
    visibleEventsSinceLastTurn,
  };
}

export interface TurnHandoffAcknowledgement {
  state: GameState;
  playStrategicWarningAudio: boolean;
}

/** What a seat's Start Turn records: its pending events cleared and, when a strategic or supply warning was in the
 * summary, the turn its warning cue last played, so the cue plays once and never again after a reload. */
export function acknowledgeTurnHandoffSummary(
  state: GameState,
  viewerId: string,
  summary: TurnSummary,
): TurnHandoffAcknowledgement {
  const hasStrategicWarning = summary.events.some(
    event => event.type === 'ai:strategic-warning' || event.type === 'supply:warning',
  );
  const opponentAI = draftOf(
    state.opponentAI ?? createEmptyOpponentAIState(),
  );
  const ledger = opponentAI.pressureByCiv[viewerId] ?? {
    activeIndependentThreatIds: [],
    recoveryUntilTurn: 0,
    lastResolvedThreatTurn: null,
    lastWarningTurnByKey: {},
    lastStrategicAudioTurn: null,
  };
  const playStrategicWarningAudio = hasStrategicWarning
    && ledger.lastStrategicAudioTurn !== summary.turn;
  if (hasStrategicWarning) {
    opponentAI.pressureByCiv[viewerId] = {
      ...ledger,
      lastStrategicAudioTurn: summary.turn,
    };
  }
  return {
    state: {
      ...state,
      pendingEvents: clearEventsForPlayer(state.pendingEvents ?? {}, viewerId),
      ...(hasStrategicWarning ? { opponentAI } : {}),
    },
    playStrategicWarningAudio,
  };
}
