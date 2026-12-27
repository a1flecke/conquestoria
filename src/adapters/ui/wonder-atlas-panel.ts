import type { GameState } from '@/core/types';
import { createWonderCodexPanel } from '@/adapters/ui/wonder-codex-panel';
import type { WonderAtlasCallbacks } from '@/application/panel-views-port';

export function createWonderAtlasPanel(
  container: HTMLElement,
  state: GameState,
  callbacks: WonderAtlasCallbacks,
): HTMLElement {
  return createWonderCodexPanel(container, state, {
    initialWonderId: callbacks.initialWonderId,
    reducedMotion: callbacks.reducedMotion,
    onViewOnMap: callbacks.onViewOnMap,
    onOpenCity: callbacks.onOpenCity ?? (() => {}),
    onClose: callbacks.onClose,
    onNaturalWonderPageShown: callbacks.onNaturalWonderPageShown,
    onNaturalWonderPageHidden: callbacks.onNaturalWonderPageHidden,
    onNaturalWonderReplay: callbacks.onNaturalWonderReplay,
  });
}
