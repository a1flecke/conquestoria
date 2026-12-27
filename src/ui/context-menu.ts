import type { GameState } from '@/core/types';
import type { UiInteractionState } from '@/application/ui-interaction-state';
import type { ContextMenuCallbacks, ContextMenuTarget } from '@/application/panel-views-port';

function makeMenuButton(label: string, onClick?: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('role', 'menuitem');
  button.textContent = label;
  button.style.cssText = 'display:block;width:100%;min-height:44px;padding:10px 12px;background:transparent;border:none;color:white;text-align:left;cursor:pointer;';
  if (onClick) {
    button.addEventListener('click', onClick);
  }
  return button;
}

export function createContextMenu(
  container: HTMLElement,
  state: GameState,
  target: ContextMenuTarget,
  callbacks: ContextMenuCallbacks = {},
  interactions?: UiInteractionState,
): HTMLElement {
  container.querySelector('[data-context-menu="true"]')?.remove();

  const menu = document.createElement('div');
  menu.dataset.contextMenu = 'true';
  menu.setAttribute('role', 'menu');
  menu.style.cssText = 'position:relative;margin-top:8px;padding:6px;background:rgba(0,0,0,0.92);border:1px solid rgba(255,255,255,0.18);border-radius:10px;min-width:180px;';

  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? menu.isConnected : container.contains(menu));
  const guardAction = (action: () => void): () => void => () => {
    if (interactions?.isInteractionBlocked() || !isMounted()) return;
    action();
  };

  if (interactions?.isInteractionBlocked()) {
    menu.appendChild(makeMenuButton('No actions available'));
  } else if (target.unitId) {
    const unit = state.units[target.unitId];
    if (unit?.owner === state.currentPlayer) {
      if (unit.automation?.mode === 'hold-siege') {
        // #974: a standing bombardment order must always be cancellable from the unit it
        // belongs to, not only by moving the unit.
        menu.appendChild(makeMenuButton('Stop holding siege', guardAction(() => callbacks.onCancelHoldSiege?.(unit.id))));
      } else if (unit.automation?.mode === 'auto-explore') {
        menu.appendChild(makeMenuButton('Cancel auto-explore', guardAction(() => callbacks.onCancelAutoExplore?.(unit.id))));
      } else {
        menu.appendChild(makeMenuButton('Auto-explore', guardAction(() => callbacks.onStartAutoExplore?.(unit.id))));
      }
    }
  }

  if (menu.childElementCount === 0) {
    menu.appendChild(makeMenuButton('No actions available'));
  }

  container.appendChild(menu);
  wasConnected = menu.isConnected;
  return menu;
}
