import type { GameEvents, GameState } from '@/core/types';
import { getCombatPresentationForViewer, type ViewerCombatPresentation } from '@/domain/visibility';
import { routeCombatResolved } from '@/application/notification-routes/combat-routes';
import { type NotificationSink } from '@/application/notification-routes/notification-sink';

export interface CombatResolvedPresentationDependencies {
  isPresentationSuppressed: () => boolean;
  applyVisual: (
    result: GameEvents['combat:resolved']['result'],
    presentation?: ViewerCombatPresentation,
  ) => void;
  appendNotification: NotificationSink;
}

export function handleCombatResolvedEvent(
  state: GameState,
  event: GameEvents['combat:resolved'],
  dependencies: CombatResolvedPresentationDependencies,
): void {
  if (
    !dependencies.isPresentationSuppressed()
    && event.visibleToViewerIds.includes(state.currentPlayer)
  ) {
    if (event.presentationByViewer) {
      const viewerPresentation = getCombatPresentationForViewer(event, state.currentPlayer);
      if (viewerPresentation) {
        dependencies.applyVisual(event.result, viewerPresentation);
      }
    } else {
      dependencies.applyVisual(event.result);
    }
  }
  routeCombatResolved(state, event.result, dependencies.appendNotification, event);
}
