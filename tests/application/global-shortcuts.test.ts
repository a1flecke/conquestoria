// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { installGlobalShortcuts } from '@/application/global-shortcuts';
import type { SelectionStore } from '@/application/ports';
import type { PanelRouter } from '@/application/panel-router';
import type { Notifier } from '@/application/ports';

function createSelectionStub(pendingIntent: SelectionStore['getPendingIntent']): SelectionStore {
  return {
    snapshot: () => ({
      selectedUnitId: null,
      movementRange: [],
      attackRange: [],
      pendingIntent: pendingIntent(),
      waterRecovery: { state: 'none' } as never,
    }),
    getSelectedUnitId: () => null,
    setSelectedUnitId: () => {},
    getWaterRecovery: () => ({ state: 'none' }) as never,
    setWaterRecovery: () => {},
    getMovementRange: () => [],
    getAttackRange: () => [],
    setRanges: () => {},
    getPirateSelection: () => ({ factionId: null, historyId: null }),
    setPirateSelection: () => {},
    getPendingIntent: pendingIntent,
    setPendingIntent: vi.fn(),
    shouldWarnOnMistap: () => false,
    clear: vi.fn(),
  } as unknown as SelectionStore;
}

describe('installGlobalShortcuts', () => {
  it('Escape with an armed journey cancels it and toasts', () => {
    const selection = createSelectionStub(() => ({ kind: 'journey', unitId: 'u1' }));
    const router: PanelRouter = {
      toggle: vi.fn(), open: vi.fn(), close: vi.fn(), closeGroup: vi.fn(), isOpen: vi.fn(() => false),
    };
    const notifier = { toast: vi.fn() } as unknown as Notifier;
    const target = document.createElement('div');

    installGlobalShortcuts({ target, selection, router, notifier });
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    expect(selection.setPendingIntent).toHaveBeenCalledWith({ kind: 'none' });
    expect(notifier.toast).toHaveBeenCalledWith('Journey cancelled.', 'info');
    expect(router.toggle).not.toHaveBeenCalled();
  });

  it('Escape with no pending journey does nothing', () => {
    const selection = createSelectionStub(() => ({ kind: 'none' }));
    const router: PanelRouter = {
      toggle: vi.fn(), open: vi.fn(), close: vi.fn(), closeGroup: vi.fn(), isOpen: vi.fn(() => false),
    };
    const notifier = { toast: vi.fn() } as unknown as Notifier;
    const target = document.createElement('div');

    installGlobalShortcuts({ target, selection, router, notifier });
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    expect(selection.setPendingIntent).not.toHaveBeenCalled();
    expect(notifier.toast).not.toHaveBeenCalled();
  });

  it('backtick toggles pacing-debug', () => {
    const selection = createSelectionStub(() => ({ kind: 'none' }));
    const router: PanelRouter = {
      toggle: vi.fn(), open: vi.fn(), close: vi.fn(), closeGroup: vi.fn(), isOpen: vi.fn(() => false),
    };
    const notifier = { toast: vi.fn() } as unknown as Notifier;
    const target = document.createElement('div');

    installGlobalShortcuts({ target, selection, router, notifier });
    target.dispatchEvent(new KeyboardEvent('keydown', { key: '`' }));

    expect(router.toggle).toHaveBeenCalledWith('pacing-debug');
  });

  it('the returned disposer removes the listener', () => {
    const selection = createSelectionStub(() => ({ kind: 'none' }));
    const router: PanelRouter = {
      toggle: vi.fn(), open: vi.fn(), close: vi.fn(), closeGroup: vi.fn(), isOpen: vi.fn(() => false),
    };
    const notifier = { toast: vi.fn() } as unknown as Notifier;
    const target = document.createElement('div');

    const dispose = installGlobalShortcuts({ target, selection, router, notifier });
    dispose();
    target.dispatchEvent(new KeyboardEvent('keydown', { key: '`' }));

    expect(router.toggle).not.toHaveBeenCalled();
  });

  it('#1830: ignores modified backtick shortcuts (e.g. Cmd+`) and typing inside form fields', () => {
    const selection = createSelectionStub(() => ({ kind: 'none' }));
    const router: PanelRouter = {
      toggle: vi.fn(), open: vi.fn(), close: vi.fn(), closeGroup: vi.fn(), isOpen: vi.fn(() => false),
    };
    const notifier = { toast: vi.fn() } as unknown as Notifier;
    const target = document.createElement('div');
    const input = document.createElement('input');
    target.appendChild(input);

    installGlobalShortcuts({ target, selection, router, notifier });
    target.dispatchEvent(new KeyboardEvent('keydown', { key: '`', metaKey: true, bubbles: true }));
    target.dispatchEvent(new KeyboardEvent('keydown', { key: '`', ctrlKey: true, bubbles: true }));
    target.dispatchEvent(new KeyboardEvent('keydown', { key: '`', altKey: true, bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: '`', bubbles: true }));

    expect(router.toggle).not.toHaveBeenCalled();
  });

  it('ignores Escape inside a dialog, typing control, or when defaultPrevented, and ignores backtick inside a dialog', () => {
    const selection = createSelectionStub(() => ({ kind: 'journey', unitId: 'u1' }));
    const router: PanelRouter = {
      toggle: vi.fn(), open: vi.fn(), close: vi.fn(), closeGroup: vi.fn(), isOpen: vi.fn(() => false),
    };
    const notifier = { toast: vi.fn() } as unknown as Notifier;
    const target = document.createElement('div');
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const dialogBtn = document.createElement('button');
    dialog.appendChild(dialogBtn);
    const input = document.createElement('input');
    target.append(dialog, input);

    installGlobalShortcuts({ target, selection, router, notifier });

    dialogBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    dialogBtn.dispatchEvent(new KeyboardEvent('keydown', { key: '`', bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

    const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    prevented.preventDefault();
    target.dispatchEvent(prevented);

    expect(selection.setPendingIntent).not.toHaveBeenCalled();
    expect(notifier.toast).not.toHaveBeenCalled();
    expect(router.toggle).not.toHaveBeenCalled();
  });
});
