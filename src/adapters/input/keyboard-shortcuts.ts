import type { KeyboardShortcutCallbacks, KeyboardShortcutOptions } from '@/application/ports';

export type { KeyboardShortcutCallbacks, KeyboardShortcutOptions } from '@/application/ports';

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable;
}

/** A control inside an open dialog owns the keyboard: a letter must not end the turn behind it (#1459). */
function isInsideDialog(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest('[role="dialog"], [aria-modal="true"]') !== null;
}

export function installKeyboardShortcuts(
  target: Document,
  callbacks: KeyboardShortcutCallbacks,
  options: KeyboardShortcutOptions = {},
): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.repeat) {
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    if (isTypingTarget(event.target) || isInsideDialog(event.target)) {
      return;
    }
    if (options.canHandle && !options.canHandle()) {
      return;
    }

    const key = event.key.toLowerCase();
    const hasUnit = callbacks.getSelectedUnitId ? callbacks.getSelectedUnitId() !== null : false;

    if (key === 'c') {
      event.preventDefault();
      if (hasUnit && callbacks.onCenterUnit) {
        callbacks.onCenterUnit();
      } else {
        callbacks.onOpenCouncil();
      }
    } else if (key === 't') {
      event.preventDefault();
      callbacks.onOpenTech();
    } else if (key === 'e') {
      event.preventDefault();
      callbacks.onEndTurn();
    } else if (key === 'n') {
      event.preventDefault();
      callbacks.onNextUnit?.();
    } else if (key === 'f' && hasUnit) {
      event.preventDefault();
      callbacks.onFortify?.();
    } else if (key === 'b' && hasUnit) {
      event.preventDefault();
      callbacks.onSettle?.();
    } else if (key === 'g' && hasUnit) {
      event.preventDefault();
      callbacks.onStartJourney?.();
    } else if (key === 'o') {
      event.preventDefault();
      callbacks.onToggleOutliner?.();
    }
  };
  target.addEventListener('keydown', onKeyDown);
  return () => {
    target.removeEventListener('keydown', onKeyDown);
  };
}
