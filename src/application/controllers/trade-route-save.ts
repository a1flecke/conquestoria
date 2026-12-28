import type { GameStateReader, SaveRepository } from '@/application/ports';

type RouteFeedback = 'info' | 'success' | 'warning';

/** Save a committed route change before telling the active player it is durable. */
export function saveTradeRouteChange(
  deps: {
    session: GameStateReader;
    saves: Pick<SaveRepository, 'autoSave'>;
    showNotification: (message: string, kind: RouteFeedback) => void;
  },
  state: ReturnType<GameStateReader['getState']>,
  message: string,
  kind: 'info' | 'success',
): void {
  const notifyIfCurrent = (feedback: string, feedbackKind: RouteFeedback) => {
    const current = deps.session.getStateIfPresent();
    if (current && current.playthroughId === state.playthroughId && current.currentPlayer === state.currentPlayer) {
      deps.showNotification(feedback, feedbackKind);
    }
  };
  // Save writes are serialized with subsequent route changes and turn-end saves.
  void deps.saves.autoSave(state).then(
    () => notifyIfCurrent(`${message} Progress saved.`, kind),
    () => notifyIfCurrent('Route changed, but saving failed. Save your game before leaving.', 'warning'),
  );
}
