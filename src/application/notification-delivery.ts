import type { GameState } from '@/core/types';
import { withNotification, type NotificationEntry } from '@/core/notification-log';
import { withCollectedEvent } from '@/engine/turn/hotseat-events';
import type { NotificationSink } from '@/application/notification-routes/notification-sink';

export interface NotificationDeliveryDeps {
  getState: () => GameState;
  /**
   * REQUIRED. Installs the state with the new log entry (and any hot-seat handoff event). The
   * published state is frozen in development and tests (#1996), so delivery never writes it in
   * place. In the app this is the session's `presentation-bookkeeping` silent write: a notification
   * can arrive during a publication or inside a hot-seat handoff, where publishing is wrong.
   */
  recordBookkeeping: (next: GameState) => void;
  toast: (message: string, type: NotificationEntry['type'], target?: NotificationEntry['target'], sfxCue?: string) => void;
  isSuppressed: () => boolean;
}

export interface NotificationDelivery {
  deliver: NotificationSink;
  /**
   * Append-only variant for routine, high-frequency results (#419
   * notification fatigue): the persistent log stays complete, but no toast is
   * shown and no hot-seat handoff event is queued. Reserve `deliver` for
   * outcomes the viewer must notice or act on.
   */
  log: NotificationSink;
  withHappenedTurn<T>(turn: number, fn: () => T): T;
}

// The single delivery contract for game-consequence notifications (#551):
// log always; toast only when the recipient is the active, unsuppressed
// viewer; queue to pendingEvents (hot seat only) otherwise, where the
// turn-handoff summary already drains it. Solo never queues -- its single
// human is always the viewer, so deferred delivery would mean "never".
export function createNotificationDelivery(deps: NotificationDeliveryDeps): NotificationDelivery {
  let happenedTurn: number | null = null;

  const deliver: NotificationSink = (civId, message, type, target, cityActions, sfxCue, combatDetails, handoffWarning) => {
    const state = deps.getState();
    const turn = happenedTurn ?? state.turn;
    const logged = withNotification(state, civId, { message, type, turn, target, cityActions, combatDetails }).state;

    const isHuman = state.civilizations[civId]?.isHuman === true;
    const isActiveViewer = civId === state.currentPlayer && !deps.isSuppressed();
    if (!isHuman || isActiveViewer || !state.hotSeat) {
      deps.recordBookkeeping(logged);
      if (isHuman) deps.toast(message, type, target, sfxCue);
      return;
    }
    deps.recordBookkeeping({
      ...logged,
      pendingEvents: withCollectedEvent(logged.pendingEvents ?? {}, civId, {
        type: handoffWarning ?? 'info',
        message,
        turn,
        ...(target ? { target } : {}),
      }),
    });
  };

  return {
    deliver,
    // Routine results are recorded for the permanent log but never interrupt
    // the active player or pad the hot-seat handoff summary (#419).
    log: (civId, message, type, target, cityActions, _sfxCue, combatDetails) => {
      const state = deps.getState();
      const turn = happenedTurn ?? state.turn;
      deps.recordBookkeeping(withNotification(state, civId, { message, type, turn, target, cityActions, combatDetails }).state);
    },
    withHappenedTurn<T>(turn: number, fn: () => T): T {
      const previousTurn = happenedTurn;
      happenedTurn = turn;
      try {
        return fn();
      } finally {
        happenedTurn = previousTurn;
      }
    },
  };
}
