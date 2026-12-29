// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { createPacingDebugPanel } from '@/adapters/ui/pacing-debug-panel';

describe('pacing-debug-panel', () => {
  it('shows the summary fields needed for balancing decisions', () => {
    const state = createNewGame(undefined, 'pacing-debug-panel-seed', 'small');
    const panel = createPacingDebugPanel(document.body, state);

    expect(panel.textContent).toContain('Pacing Debug');
    expect(panel.textContent).toContain('Recommended');
    expect(panel.textContent).toContain('Target');
  });

  it('can reveal the full catalog instead of only the initial subset', () => {
    const state = createNewGame(undefined, 'pacing-debug-show-all-seed', 'small');
    const panel = createPacingDebugPanel(document.body, state);

    const showAllButton = panel.querySelector('[data-action="show-all-audit"]') as HTMLButtonElement | null;
    expect(showAllButton).not.toBeNull();
    showAllButton?.click();

    expect(panel.textContent).toContain('Digital Surveillance');
  });

  it('deduplicates across document containers and ignores retained Show All clicks after removal', () => {
    const state = createNewGame(undefined, 'pacing-debug-stale-seed', 'small');
    const firstContainer = document.createElement('div');
    const secondContainer = document.createElement('div');
    document.body.append(firstContainer, secondContainer);
    try {
      const firstPanel = createPacingDebugPanel(firstContainer, state);
      const staleShowAll = firstPanel.querySelector<HTMLButtonElement>('[data-action="show-all-audit"]')!;

      createPacingDebugPanel(secondContainer, state);
      expect(document.querySelectorAll('#pacing-debug-panel')).toHaveLength(1);
      expect(firstContainer.querySelector('#pacing-debug-panel')).toBeNull();

      staleShowAll.click();
      expect(firstContainer.querySelector('#pacing-debug-panel')).toBeNull();
      expect(document.querySelectorAll('#pacing-debug-panel')).toHaveLength(1);
    } finally {
      firstContainer.remove();
      secondContainer.remove();
    }
  });
});
