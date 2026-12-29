// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { createPrimaryActionBar } from '@/adapters/ui/primary-action-bar';
import type { PrimaryActionBarCallbacks } from '@/application/game-shell-panel-views';

function callbacks(
  overrides: Partial<PrimaryActionBarCallbacks> = {},
): PrimaryActionBarCallbacks {
  return {
    onOpenCouncil: () => {},
    onOpenTech: () => {},
    onOpenCity: () => {},
    onOpenEspionage: () => {},
    onOpenDiplomacy: () => {},
    onOpenMarketplace: () => {},
    onEndTurn: () => {}, onNextUnit: () => {}, onOpenNotificationLog: () => {},
    onToggleIconLegend: () => {}, onOpenWonderAtlas: () => {}, onOpenVictoryProgress: () => {},
    onOpenMenu: () => {}, supplyOverlayEnabled: false, onToggleSupplyOverlay: () => false,
    ...overrides,
  };
}

function buttonNamed(bar: HTMLElement, name: string): HTMLButtonElement {
  const button = Array.from(bar.querySelectorAll('button'))
    .find(candidate => candidate.textContent === name);
  if (!button) throw new Error(`Missing primary action button: ${name}`);
  return button;
}

describe('primary-action-bar', () => {
  it('renders a Council button in the primary action bar and wires it for opening', () => {
    const onOpenCouncil = vi.fn();

    const bar = createPrimaryActionBar(callbacks({ onOpenCouncil }));
    buttonNamed(bar, 'Empire').click();
    const councilButton = buttonNamed(bar, 'Council');

    councilButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(onOpenCouncil).toHaveBeenCalledTimes(1);
  });

  it('does not suppress a later valid click behind a timer-backed cooldown', () => {
    const onOpenDiplomacy = vi.fn();
    const bar = createPrimaryActionBar(callbacks({ onOpenDiplomacy }));
    buttonNamed(bar, 'Diplomacy').click();
    const diplomacyButton = buttonNamed(bar, 'Factions');

    diplomacyButton.click();
    buttonNamed(bar, 'Diplomacy').click();
    diplomacyButton.click();

    expect(onOpenDiplomacy).toHaveBeenCalledTimes(2);
  });

  it('uses the native click semantic instead of treating touchend as a second activation', () => {
    const onOpenCouncil = vi.fn();
    const bar = createPrimaryActionBar(callbacks({ onOpenCouncil }));
    buttonNamed(bar, 'Empire').click();
    const councilButton = buttonNamed(bar, 'Council');

    councilButton.dispatchEvent(new Event('touchend', { bubbles: true, cancelable: true }));
    expect(onOpenCouncil).not.toHaveBeenCalled();

    councilButton.click();
    expect(onOpenCouncil).toHaveBeenCalledTimes(1);
  });

  it('keeps a task and return focus tied to stable IDs when it moves and changes label', () => {
    const onOpenTech = vi.fn();
    const bar = createPrimaryActionBar(callbacks({ onOpenTech }), [
      { id: 'map', label: 'Atlas', tasks: [{ id: 'tech', label: 'Discoveries' }] },
    ]);
    document.body.appendChild(bar);

    const atlas = buttonNamed(bar, 'Atlas');
    atlas.click();
    const research = buttonNamed(bar, 'Discoveries');
    expect(research.dataset.task).toBe('tech');
    research.focus();
    research.click();

    expect(onOpenTech).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(atlas);
    expect(atlas.getAttribute('aria-expanded')).toBe('false');
    bar.remove();
  });

  it('shows End Turn as busy and blocks duplicate activation until its promise settles', async () => {
    let resolveEndTurn!: () => void;
    const pendingEndTurn = new Promise<void>(resolve => {
      resolveEndTurn = resolve;
    });
    const onEndTurn = vi.fn(() => pendingEndTurn);
    const bar = createPrimaryActionBar(callbacks({ onEndTurn }));
    const endTurnButton = buttonNamed(bar, 'End Turn');
    const status = endTurnButton.querySelector<HTMLElement>('#end-turn-status')!;
    expect(endTurnButton.getAttribute('aria-describedby')).toBe(status.id);
    status.hidden = false;
    status.textContent = '2 units idle';

    endTurnButton.click();

    expect(onEndTurn).toHaveBeenCalledTimes(1);
    expect(endTurnButton.disabled).toBe(true);
    expect(endTurnButton.getAttribute('aria-busy')).toBe('true');
    expect(endTurnButton.textContent).toContain('Ending…');
    status.textContent = '1 unit idle';

    endTurnButton.click();
    expect(onEndTurn).toHaveBeenCalledTimes(1);

    resolveEndTurn();
    await pendingEndTurn;
    await Promise.resolve();

    expect(endTurnButton.disabled).toBe(false);
    expect(endTurnButton.hasAttribute('aria-busy')).toBe(false);
    expect(endTurnButton.textContent).toContain('End Turn');
    expect(endTurnButton.textContent).toContain('1 unit idle');
  });

  it('shows a turn that another control started as busy, until it has saved', async () => {
    let finishTurn!: () => void;
    const pending = new Promise<void>(resolve => { finishTurn = resolve; });
    let show!: (turn: Promise<void>) => void;
    const stop = vi.fn();
    const onEndTurn = vi.fn();
    const shell = new AbortController();
    const bar = createPrimaryActionBar(
      callbacks({ onEndTurn, followEndTurns: listener => { show = listener; return stop; } }), undefined, shell.signal,
    );
    const endTurnButton = buttonNamed(bar, 'End Turn');

    show(pending);
    expect(endTurnButton.disabled).toBe(true);
    expect(endTurnButton.getAttribute('aria-busy')).toBe('true');
    expect(endTurnButton.textContent).toContain('Ending…');

    finishTurn();
    await pending;
    await Promise.resolve();
    expect(endTurnButton.disabled).toBe(false);
    expect(endTurnButton.hasAttribute('aria-busy')).toBe(false);
    endTurnButton.click();
    expect(onEndTurn).toHaveBeenCalledTimes(1);

    shell.abort();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('exposes live keyboard shortcut hints via data-shortcut and aria-keyshortcuts without altering button labels (#1932)', () => {
    const bar = createPrimaryActionBar(callbacks());
    const endTurn = buttonNamed(bar, 'End Turn');
    const nextUnit = buttonNamed(bar, 'Next Unit');
    const research = buttonNamed(bar, 'Research');
    const council = buttonNamed(bar, 'Council');

    expect(endTurn.dataset.shortcut).toBe('E');
    expect(endTurn.getAttribute('aria-label')).toBe('End Turn');
    expect(endTurn.getAttribute('aria-keyshortcuts')).toBe('E');
    expect(nextUnit.dataset.shortcut).toBe('N');
    expect(nextUnit.getAttribute('aria-label')).toBe('Next Unit');
    expect(nextUnit.getAttribute('aria-keyshortcuts')).toBe('N');
    expect(research.dataset.shortcut).toBe('T');
    expect(research.getAttribute('aria-label')).toBe('Research');
    expect(research.getAttribute('aria-keyshortcuts')).toBe('T');
    expect(council.dataset.shortcut).toBe('C');
    expect(council.getAttribute('aria-label')).toBe('Council');
    expect(council.getAttribute('aria-keyshortcuts')).toBe('C');
  });

  it('resets End Turn cleanly without leaking an unhandled rejection when onEndTurn rejects', async () => {
    let rejectEndTurn!: (error: Error) => void;
    const onEndTurn = vi.fn(
      () => new Promise<void>((_resolve, reject) => { rejectEndTurn = reject; }),
    );
    const bar = createPrimaryActionBar(callbacks({ onEndTurn }));
    const endTurnButton = buttonNamed(bar, 'End Turn');

    endTurnButton.click();
    expect(endTurnButton.disabled).toBe(true);
    expect(endTurnButton.getAttribute('aria-busy')).toBe('true');

    rejectEndTurn(new Error('turn failed'));
    await Promise.resolve();
    await Promise.resolve();

    expect(endTurnButton.disabled).toBe(false);
    expect(endTurnButton.hasAttribute('aria-busy')).toBe(false);
    expect(endTurnButton.textContent).toContain('End Turn');
  });

  it('ignores clicks on hidden, detached, or aborted bar controls and closes open menus on abort', () => {
    const ac = new AbortController();
    const onOpenCouncil = vi.fn();
    const onEndTurn = vi.fn();
    const bar = createPrimaryActionBar(callbacks({ onOpenCouncil, onEndTurn }), undefined, ac.signal);
    document.body.appendChild(bar);
    try {
      const empireTrigger = buttonNamed(bar, 'Empire');
      const councilButton = buttonNamed(bar, 'Council');
      const endTurnButton = buttonNamed(bar, 'End Turn');

      // Hidden task button ignores programmatic clicks.
      councilButton.hidden = true;
      councilButton.click();
      expect(onOpenCouncil).not.toHaveBeenCalled();
      councilButton.hidden = false;

      // Open dropdown then abort -> closes menu and blocks subsequent clicks.
      empireTrigger.click();
      expect(empireTrigger.getAttribute('aria-expanded')).toBe('true');
      ac.abort();
      expect(empireTrigger.getAttribute('aria-expanded')).toBe('false');

      councilButton.click();
      endTurnButton.click();
      expect(onOpenCouncil).not.toHaveBeenCalled();
      expect(onEndTurn).not.toHaveBeenCalled();
    } finally {
      bar.remove();
    }
  });
});
