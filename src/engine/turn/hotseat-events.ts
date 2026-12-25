import type { WorkingState } from '../../core/working-state';
import type { GameState, GameEvent } from '../../core/types';
import type { CouncilInterrupt } from '@/core/types/council';
import { getOwnedCityCount } from '@/systems/city-ownership';
import { getOwnedUnitCount } from '@/systems/unit-ownership';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { createEmptyOpponentAIState } from '@/systems/empty-opponent-ai-state';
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
}

export function generateSummary(
  state: GameState,
  civId: string,
): TurnSummary {
  const civ = state.civilizations[civId];
  const pending = state.pendingEvents ?? {};

  const allies = civ?.diplomacy?.treaties
    .filter(t => t.type === 'alliance')
    .map(t => t.civA === civId ? t.civB : t.civA) ?? [];

  return {
    turn: state.turn,
    era: state.era,
    gold: civ?.gold ?? 0,
    cities: civ ? getOwnedCityCount(state, civId) : 0,
    units: civ ? getOwnedUnitCount(state, civId) : 0,
    currentResearch: civ?.techState.currentResearch ?? null,
    researchProgress: civ?.techState.researchProgress ?? 0,
    // Handoff card lists these as enemy empires — major-civ wars only (#1041).
    atWarWith: majorCivWarOpponentIds(civ?.diplomacy?.atWarWith),
    allies,
    events: pending[civId] ?? [],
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
