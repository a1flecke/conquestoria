import type { WonderDiscoveryRevealItem } from '@/application/view-models/wonders/wonder-discovery-reveal';
import type { CeremonyPanelViews, WonderDiscoveryCeremonyAction } from '@/application/panel-views-port';
import { createBigMomentQueue, type BigMomentQueue } from '@/application/big-moment-queue';

export interface WonderDiscoveryRevealQueueOptions {
  container: HTMLElement;
  /** Renders the ceremony when `present` is not given: the UI adapter's (#2056 B4). */
  views: Pick<CeremonyPanelViews, 'wonderDiscovery'>;
  isInteractionBlocked: () => boolean;
  requestMapHighlight: (item: WonderDiscoveryRevealItem, reducedMotion: boolean) => void;
  openAtlas: (wonderId: string) => void;
  reducedMotion: () => boolean;
  present?: (item: WonderDiscoveryRevealItem) => Promise<WonderDiscoveryCeremonyAction>;
  onRevealStarted?: (item: WonderDiscoveryRevealItem) => void;
  setBlockingOverlay?: (id: string | null) => void;
}

/** #993: a thin domain adapter over the generic `BigMomentQueue` engine. */
export type WonderDiscoveryRevealQueue = BigMomentQueue<WonderDiscoveryRevealItem>;

function keyFor(item: WonderDiscoveryRevealItem): string {
  return `${item.civId}:${item.wonderId}`;
}

export function createWonderDiscoveryRevealQueue(options: WonderDiscoveryRevealQueueOptions): WonderDiscoveryRevealQueue {
  let resetGeneration = 0;
  let releaseActiveOverlay: (() => void) | null = null;
  const present = options.present ?? ((item: WonderDiscoveryRevealItem) => new Promise<WonderDiscoveryCeremonyAction>(resolve => {
    options.views.wonderDiscovery(
      options.container,
      item,
      { onResolve: resolve },
      { reducedMotion: options.reducedMotion() },
    );
  }));

  const queue = createBigMomentQueue<WonderDiscoveryRevealItem>({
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
      options.setBlockingOverlay?.('wonder-discovery-ceremony');
      let reducedMotion = false;
      let action: WonderDiscoveryCeremonyAction = 'continue';

      try {
        options.onRevealStarted?.(item);
        reducedMotion = options.reducedMotion();
        action = await present(item);
      } catch {
        action = 'continue';
      } finally {
        releaseOverlay();
      }

      if (generation !== resetGeneration) return;
      options.requestMapHighlight(item, reducedMotion);
      if (action === 'open-atlas') {
        options.openAtlas(item.wonderId);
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
