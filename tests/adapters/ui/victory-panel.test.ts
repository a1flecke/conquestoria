// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { showVictoryPanel } from '@/adapters/ui/victory-panel';

describe('showVictoryPanel', () => {
  it('renders winner name, type, and turn via textContent', () => {
    const container = document.createElement('div');

    showVictoryPanel(container, {
      winnerName: 'Egypt',
      victoryType: 'Domination',
      turn: 42,
      onNewGame: () => {},
    });

    const panel = container.querySelector('#victory-panel');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('Egypt');
    expect(panel!.textContent).toContain('Domination');
    expect(panel!.textContent).toContain('42');
    expect(panel!.textContent).toContain('last independent empire');
  });

  it('removes existing panel before adding new one', () => {
    const container = document.createElement('div');
    showVictoryPanel(container, { winnerName: 'A', victoryType: 'Domination', turn: 1, onNewGame: () => {} });
    showVictoryPanel(container, { winnerName: 'B', victoryType: 'Domination', turn: 2, onNewGame: () => {} });
    expect(container.querySelectorAll('#victory-panel').length).toBe(1);
    expect(container.querySelector('#victory-panel')!.textContent).toContain('B');
  });

  it('calls onNewGame callback once when New Game button is clicked', () => {
    const container = document.createElement('div');
    let callCount = 0;
    showVictoryPanel(container, {
      winnerName: 'Rome',
      victoryType: 'Domination',
      turn: 10,
      onNewGame: () => { callCount += 1; },
    });
    const btn = container.querySelector<HTMLButtonElement>('#victory-new-game-btn');
    expect(btn).not.toBeNull();
    btn!.click();
    btn!.click();
    expect(callCount).toBe(1);
  });

  it('XSS safe: script tag in winner name is not executed', () => {
    const container = document.createElement('div');
    showVictoryPanel(container, {
      winnerName: '<script>window.__xss=1</script>',
      victoryType: 'Domination',
      turn: 1,
      onNewGame: () => {},
    });
    expect((window as unknown as Record<string, unknown>).__xss).toBeUndefined();
    expect(container.querySelector('#victory-panel')!.textContent).toContain('<script>');
  });

  it('renders defeat instead of victory when every human is eliminated', () => {
    const container = document.createElement('div');
    showVictoryPanel(container, {
      winnerName: '',
      victoryType: 'Campaign Defeat',
      outcome: 'defeat',
      reason: 'all-humans-eliminated',
      turn: 12,
      onNewGame: () => {},
    });

    expect(container.textContent).toContain('Defeat');
    expect(container.textContent).toContain('No human civilizations remain');
    expect(container.textContent).not.toContain('Victory!');
  });

  it('explains an all-humans-eliminated defeat without the Domination rule', () => {
    const container = document.createElement('div');
    showVictoryPanel(container, {
      winnerName: '',
      victoryType: 'Campaign Defeat',
      outcome: 'defeat',
      reason: 'all-humans-eliminated',
      turn: 12,
      onNewGame: () => {},
    });

    const text = container.textContent ?? '';
    expect(text).not.toContain('Domination means');
    expect(text).not.toContain('last independent empire');
    expect(text).not.toContain('interstellar');
    expect(text).toContain('The campaign ends when every human-controlled empire has been eliminated.');
  });

  it('keeps the Domination rule for a domination ending and when reason is absent', () => {
    for (const reason of ['domination', undefined] as const) {
      const container = document.createElement('div');
      showVictoryPanel(container, { winnerName: 'Rome', victoryType: 'Domination', reason, turn: 5, onNewGame: () => {} });
      expect(container.textContent).toContain(
        'Domination means becoming the last independent empire: defeat other empires or make them your vassals.',
      );
    }
  });

  it('renders the supplied generic rival label when another actor wins', () => {
    const container = document.createElement('div');
    showVictoryPanel(container, {
      winnerName: 'A rival empire',
      victoryType: 'Domination',
      outcome: 'defeat',
      reason: 'domination',
      turn: 20,
      onNewGame: () => {},
    });

    expect(container.textContent).toContain('Defeat');
    expect(container.textContent).toContain('A rival empire');
  });

  it('renders a shared hot-seat result without a winner identity', () => {
    const container = document.createElement('div');
    showVictoryPanel(container, {
      winnerName: 'A rival empire',
      victoryType: 'Campaign Finished',
      outcome: 'defeat',
      reason: 'domination',
      turn: 20,
      sharedResult: true,
      onNewGame: () => {},
    });

    expect(container.textContent).toContain('Campaign Finished');
    expect(container.textContent).not.toContain('A rival empire');
  });

  it('renders a safe supplied summary and configured shared standings', () => {
    const container = document.createElement('div');
    showVictoryPanel(container, {
      winnerName: 'Bob won by Domination.',
      victoryType: 'Campaign Finished',
      outcome: 'victory',
      reason: 'domination',
      turn: 20,
      sharedResult: true,
      summary: 'Domination means becoming the last independent empire.',
      standings: ['Alice: Not winner', 'Bob: Winner'],
      onNewGame: () => {},
    });

    expect(container.textContent).toContain('Domination means becoming the last independent empire.');
    expect(container.textContent).toContain('Alice: Not winner');
    expect(container.textContent).toContain('Bob: Winner');
  });

  it('#986: renders the Science Victory rule text, not the Domination one, when reason is science', () => {
    const container = document.createElement('div');
    showVictoryPanel(container, {
      winnerName: 'Rome',
      victoryType: 'Science Victory',
      outcome: 'victory',
      reason: 'science',
      turn: 500,
      summary: 'Your empire completed humanity\'s first interstellar colony mission.',
      onNewGame: () => {},
    });

    expect(container.textContent).toContain('Science Victory');
    expect(container.textContent).toContain('interstellar colony mission');
    expect(container.textContent).not.toContain('last independent empire');
  });

  it('wires modal contract with initial focus on New Game and aria-labelledby (#1932)', () => {
    const container = document.createElement('div');
    showVictoryPanel(container, {
      winnerName: 'Egypt',
      victoryType: 'Domination',
      turn: 42,
      onNewGame: () => {},
    });
    const panel = container.querySelector('#victory-panel') as HTMLElement;
    expect(panel.getAttribute('data-modal')).toBe('true');
    expect(panel.getAttribute('aria-labelledby')).toBe('victory-panel-title');
    const btn = container.querySelector('#victory-new-game-btn') as HTMLButtonElement;
    expect(btn.getAttribute('data-modal-initial-focus')).toBe('true');
  });

  it('ignores retained New Game clicks after removal or replacement', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    try {
      let calls = 0;
      showVictoryPanel(container, {
        winnerName: 'Egypt',
        victoryType: 'Domination',
        turn: 42,
        onNewGame: () => { calls += 1; },
      });
      const staleBtn = container.querySelector<HTMLButtonElement>('#victory-new-game-btn')!;
      showVictoryPanel(container, {
        winnerName: 'Rome',
        victoryType: 'Domination',
        turn: 43,
        onNewGame: () => {},
      });
      staleBtn.click();
      expect(calls).toBe(0);
    } finally {
      container.remove();
    }
  });
});
