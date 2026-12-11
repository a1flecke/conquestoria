// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/core/game-state';
import { createContextMenu } from '@/ui/context-menu';

describe('context-menu (#1932)', () => {
  it('renders menu and 44px menuitem controls for a friendly unit', () => {
    const state = createNewGame(undefined, 'context-menu-ux-test');
    const friendlyUnit = Object.values(state.units).find(u => u.owner === state.currentPlayer)!;
    const container = document.createElement('div');
    const onStartAutoExplore = vi.fn();

    const menu = createContextMenu(
      container,
      state,
      { unitId: friendlyUnit.id },
      { onStartAutoExplore },
    );

    expect(menu.getAttribute('role')).toBe('menu');
    const item = menu.querySelector<HTMLButtonElement>('button[role="menuitem"]')!;
    expect(item).toBeTruthy();
    expect(item.type).toBe('button');
    expect(item.style.minHeight).toBe('44px');
    expect(item.textContent).toBe('Auto-explore');

    item.click();
    expect(onStartAutoExplore).toHaveBeenCalledWith(friendlyUnit.id);
  });
});
