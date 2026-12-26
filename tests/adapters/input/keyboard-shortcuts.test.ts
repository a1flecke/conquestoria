// @vitest-environment jsdom

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { installKeyboardShortcuts, type KeyboardShortcutCallbacks } from '@/adapters/input/keyboard-shortcuts';

function fire(key: string) {
  document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
}

function makeCallbacks(overrides: Partial<KeyboardShortcutCallbacks> = {}): KeyboardShortcutCallbacks {
  return {
    onOpenCouncil: vi.fn(),
    onOpenTech: vi.fn(),
    onEndTurn: vi.fn(),
    onCenterUnit: vi.fn(),
    onFortify: vi.fn(),
    onSettle: vi.fn(),
    onNextUnit: vi.fn(),
    onStartJourney: vi.fn(),
    onToggleOutliner: vi.fn(),
    getSelectedUnitId: vi.fn(() => null),
    ...overrides,
  };
}

describe('existing shortcuts', () => {
  beforeEach(() => {
    // Remove all keydown listeners by replacing document with a fresh one isn't possible in jsdom.
    // Instead each test installs its own handler.
  });

  it('t opens tech panel', () => {
    const cb = makeCallbacks();
    installKeyboardShortcuts(document, cb);
    fire('t');
    expect(cb.onOpenTech).toHaveBeenCalledOnce();
  });

  it('e calls onEndTurn', () => {
    const cb = makeCallbacks();
    installKeyboardShortcuts(document, cb);
    fire('e');
    expect(cb.onEndTurn).toHaveBeenCalledOnce();
  });
});

describe('new unit hotkeys', () => {
  it('n calls onNextUnit regardless of selected unit', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => null) });
    installKeyboardShortcuts(document, cb);
    fire('n');
    expect(cb.onNextUnit).toHaveBeenCalledOnce();
  });

  it('o calls onToggleOutliner regardless of selected unit', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => null) });
    installKeyboardShortcuts(document, cb);
    fire('o');
    expect(cb.onToggleOutliner).toHaveBeenCalledOnce();
  });

  it('c calls onCenterUnit when a unit is selected', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => 'unit-1') });
    installKeyboardShortcuts(document, cb);
    fire('c');
    expect(cb.onCenterUnit).toHaveBeenCalledOnce();
    expect(cb.onOpenCouncil).not.toHaveBeenCalled();
  });

  it('c opens council when no unit is selected', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => null) });
    installKeyboardShortcuts(document, cb);
    fire('c');
    expect(cb.onOpenCouncil).toHaveBeenCalledOnce();
    expect(cb.onCenterUnit).not.toHaveBeenCalled();
  });

  it('f calls onFortify when a unit is selected', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => 'unit-1') });
    installKeyboardShortcuts(document, cb);
    fire('f');
    expect(cb.onFortify).toHaveBeenCalledOnce();
  });

  it('f does nothing when no unit is selected', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => null) });
    installKeyboardShortcuts(document, cb);
    fire('f');
    expect(cb.onFortify).not.toHaveBeenCalled();
  });

  it('b calls onSettle when a unit is selected', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => 'settler-1') });
    installKeyboardShortcuts(document, cb);
    fire('b');
    expect(cb.onSettle).toHaveBeenCalledOnce();
  });

  it('b does nothing when no unit is selected', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => null) });
    installKeyboardShortcuts(document, cb);
    fire('b');
    expect(cb.onSettle).not.toHaveBeenCalled();
  });

  it('g calls onStartJourney when a unit is selected', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => 'unit-1') });
    installKeyboardShortcuts(document, cb);
    fire('g');
    expect(cb.onStartJourney).toHaveBeenCalledOnce();
  });

  it('g does nothing when no unit is selected', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => null) });
    installKeyboardShortcuts(document, cb);
    fire('g');
    expect(cb.onStartJourney).not.toHaveBeenCalled();
  });

  it('does not fire when typing in an input field', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => 'unit-1') });
    installKeyboardShortcuts(document, cb);
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
    expect(cb.onNextUnit).not.toHaveBeenCalled();
    input.remove();
  });

  it('#1830: ignores modified OS/browser shortcuts (Cmd/Ctrl/Alt) and does not preventDefault', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => 'unit-1') });
    installKeyboardShortcuts(document, cb);

    for (const modifier of ['metaKey', 'ctrlKey', 'altKey'] as const) {
      for (const key of ['t', 'e', 'c', 'n', 'f', 'b', 'g']) {
        const event = new KeyboardEvent('keydown', { key, [modifier]: true, bubbles: true, cancelable: true });
        document.dispatchEvent(event);
        expect(event.defaultPrevented, `${modifier}+${key}`).toBe(false);
      }
    }

    expect(cb.onOpenTech).not.toHaveBeenCalled();
    expect(cb.onEndTurn).not.toHaveBeenCalled();
    expect(cb.onOpenCouncil).not.toHaveBeenCalled();
    expect(cb.onCenterUnit).not.toHaveBeenCalled();
    expect(cb.onNextUnit).not.toHaveBeenCalled();
    expect(cb.onFortify).not.toHaveBeenCalled();
    expect(cb.onSettle).not.toHaveBeenCalled();
    expect(cb.onStartJourney).not.toHaveBeenCalled();
  });

  it('#1830: does not fire when focus is inside a select element', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => 'unit-1') });
    installKeyboardShortcuts(document, cb);
    const select = document.createElement('select');
    document.body.appendChild(select);
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }));
    expect(cb.onEndTurn).not.toHaveBeenCalled();
    select.remove();
  });

  it('ignores defaultPrevented and repeat keydown events and detaches on dispose', () => {
    const cb = makeCallbacks({ getSelectedUnitId: vi.fn(() => 'unit-1') });
    const dispose = installKeyboardShortcuts(document, cb);

    const prevented = new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true });
    prevented.preventDefault();
    document.dispatchEvent(prevented);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', repeat: true, bubbles: true, cancelable: true }));
    expect(cb.onEndTurn).not.toHaveBeenCalled();

    dispose();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true }));
    expect(cb.onEndTurn).not.toHaveBeenCalled();
  });
});
