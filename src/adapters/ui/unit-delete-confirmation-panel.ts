import { markModal } from '@/adapters/ui/modal-contract';
import type { UnitDeleteConfirmationConfig } from '@/application/panel-views-port';

function createButton(label: string, styles: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.style.cssText = styles;
  button.addEventListener('click', onClick);
  return button;
}

export function createUnitDeleteConfirmationPanel(
  container: HTMLElement,
  config: UnitDeleteConfirmationConfig,
): HTMLElement {
  container.querySelector('#unit-delete-confirmation-panel')?.remove();
  document.getElementById('unit-delete-confirmation-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'unit-delete-confirmation-panel';
  panel.style.cssText = 'position:absolute;inset:0;z-index:45;background:rgba(9,10,16,0.86);display:flex;align-items:center;justify-content:center;padding:16px;';

  const dialog = document.createElement('div');
  dialog.style.cssText = 'max-width:360px;width:100%;background:#171923;border:1px solid rgba(255,255,255,0.18);border-radius:8px;padding:16px;color:white;box-shadow:0 18px 60px rgba(0,0,0,0.45);';

  const isNeutral = config.tone === 'neutral';

  const title = document.createElement('h2');
  title.textContent = config.title ?? `Delete ${config.unitName}?`;
  title.style.cssText = `font-size:18px;margin:0 0 8px;color:${isNeutral ? '#b39ddb' : '#fca5a5'};`;
  dialog.appendChild(title);

  const body = document.createElement('p');
  body.textContent = config.bodyText ?? 'This removes the unit permanently.';
  body.style.cssText = 'font-size:13px;line-height:1.4;margin:0 0 16px;opacity:0.85;';
  dialog.appendChild(body);

  type ConfirmationState = 'active' | 'resolved';
  let confirmationState: ConfirmationState = 'active';
  let wasConnected = false;
  const isPanelActive = (): boolean =>
    confirmationState === 'active' && (wasConnected ? panel.isConnected : container.contains(panel));
  const resolveOnce = (handler: () => void): () => void => () => {
    if (!isPanelActive()) return;
    confirmationState = 'resolved';
    handler();
  };

  const buttons = document.createElement('div');
  buttons.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;';
  let cancelButton: HTMLButtonElement | undefined;
  if (!config.hideCancel) {
    cancelButton = createButton(
      'Cancel',
      'min-height:44px;padding:9px 14px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.08);color:white;cursor:pointer;',
      resolveOnce(config.onCancel),
    );
    buttons.appendChild(cancelButton);
  }
  const confirmButton = createButton(
    config.confirmLabel ?? 'Delete Unit',
    `min-height:44px;padding:9px 14px;border-radius:8px;border:0;background:${isNeutral ? '#7c5cbf' : '#b91c1c'};color:white;cursor:pointer;font-weight:bold;`,
    resolveOnce(config.onConfirm),
  );
  buttons.appendChild(confirmButton);
  dialog.appendChild(buttons);

  panel.appendChild(dialog);
  // The safe choice takes focus, so a stray Enter cancels instead of deleting.
  markModal(panel, { cancel: cancelButton, initialFocus: cancelButton ?? confirmButton });
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
