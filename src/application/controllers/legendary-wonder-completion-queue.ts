import type { LegendaryWonderCompletionCeremonyItem } from '@/application/view-models/wonders/legendary-wonder-completion-presentation';
import type { CeremonyPanelViews, LegendaryWonderCompletionCeremonyAction } from '@/application/panel-views-port';
import { createBigMomentQueue, type BigMomentQueue } from '@/application/big-moment-queue';

export interface LegendaryWonderCompletionQueueOptions {
  container: HTMLElement;
  /** Renders the ceremony when `present` is not given: the UI adapter's (#2056 B4). */
  views: Pick<CeremonyPanelViews, 'legendaryWonderCompletion'>;
  isInteractionBlocked: () => boolean;
  reducedMotion: () => boolean;
  openCity: (cityId: string) => void;
  openJournal: (cityId: string, wonderId: string) => void;
  present?: (item: LegendaryWonderCompletionCeremonyItem) => Promise<LegendaryWonderCompletionCeremonyAction>;
  setBlockingOverlay?: (id: string | null) => void;
}

/** #993: a thin domain adapter over the generic `BigMomentQueue` engine. */
export type LegendaryWonderCompletionQueue = BigMomentQueue<LegendaryWonderCompletionCeremonyItem>;

function keyFor(item: LegendaryWonderCompletionCeremonyItem): string {
  return `${item.civId}:${item.wonderId}:${item.turnCompleted}`;
}

export function createLegendaryWonderCompletionQueue(
  options: LegendaryWonderCompletionQueueOptions,
): LegendaryWonderCompletionQueue {
  let resetGeneration = 0;
  let releaseActiveOverlay: (() => void) | null = null;
  const present = options.present ?? ((item: LegendaryWonderCompletionCeremonyItem) => new Promise<LegendaryWonderCompletionCeremonyAction>(resolve => {
    options.views.legendaryWonderCompletion(
      options.container,
      item,
      { onResolve: resolve },
      { reducedMotion: options.reducedMotion() },
    );
  }));

  const queue = createBigMomentQueue<LegendaryWonderCompletionCeremonyItem>({
    isInteractionBlocked: options.isInteractionBlocked,
    keyFor,
    present: async item => {
      const generation = resetGeneration;
      let overlayReleased = false;
      const releaseOverlay = (): void => {
        if (overlayReleased) return;
        overlayReleased = true;
        if (releaseActiveOverlay === releaseOverlay) releaseActiveOverlay = null;
        options.setBlockingOverlay?.(null);
      };
      releaseActiveOverlay = releaseOverlay;
      options.setBlockingOverlay?.('legendary-wonder-completion-ceremony');
      let action: LegendaryWonderCompletionCeremonyAction = 'continue';

      try {
        action = await present(item);
      } catch {
        action = 'continue';
      } finally {
        releaseOverlay();
      }

      if (generation !== resetGeneration) return;
      if (action === 'open-city') {
        options.openCity(item.cityId);
      } else if (action === 'open-journal') {
        options.openJournal(item.cityId, item.wonderId);
      }
    },
  });

  return {
    ...queue,
    reset() {
      resetGeneration += 1;
      releaseActiveOverlay?.();
      queue.reset();
    },
  };
}
