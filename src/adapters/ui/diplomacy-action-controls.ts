import { createGameButton } from '@/adapters/ui/ui-kit';

type ControlActionState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'armed'; readonly control: HTMLButtonElement; readonly label: string }
  | { readonly kind: 'used' };

export interface ActionButtonOptions {
  danger?: boolean;
  /** When set, the first press arms the button with this label and the second one acts. */
  confirmLabel?: string;
}

/**
 * Text lines and action buttons about one other civilization, appended to `box`. At most one button is armed at a
 * time, and the first action taken disables the rest so a stale panel cannot act twice.
 */
export function createDiplomacyActionControls(box: HTMLElement, otherName: string) {
  let actionState: ControlActionState = { kind: 'idle' };
  const disarm = (): void => {
    if (actionState.kind !== 'armed') return;
    actionState.control.textContent = actionState.label;
    actionState.control.setAttribute('aria-label', `${actionState.label}: ${otherName}`);
    actionState = { kind: 'idle' };
  };
  return {
    text(message: string): void {
      const line = document.createElement('p');
      line.style.cssText = 'flex-basis:100%;margin:0;line-height:1.5;';
      line.textContent = message;
      box.append(line);
    },
    button(label: string, callback: () => void, { danger = false, confirmLabel }: ActionButtonOptions = {}): void {
      const control = createGameButton(label, danger ? 'danger' : 'secondary');
      control.setAttribute('aria-label', `${label}: ${otherName}`);
      control.addEventListener('click', () => {
        if (actionState.kind === 'used' || !box.parentElement) return;
        if (confirmLabel && !(actionState.kind === 'armed' && actionState.control === control)) {
          disarm();
          actionState = { kind: 'armed', control, label };
          control.textContent = confirmLabel;
          control.setAttribute('aria-label', `${confirmLabel}: ${otherName}`);
          return;
        }
        disarm();
        actionState = { kind: 'used' };
        box.querySelectorAll('button').forEach(b => { b.disabled = true; });
        callback();
      });
      box.append(control);
    },
  };
}
