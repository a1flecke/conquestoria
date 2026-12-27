import { markModal } from '@/adapters/ui/modal-contract';
import { createGameButton } from '@/adapters/ui/ui-kit';
import type { EndTurnWarningConfig } from '@/application/panel-views-port';

export function createEndTurnWarningPanel(
  container: HTMLElement,
  config: EndTurnWarningConfig,
): HTMLElement {
  container.querySelector('#end-turn-warning-panel')?.remove();
  document.getElementById('end-turn-warning-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'end-turn-warning-panel';
  panel.style.cssText = 'position:absolute;inset:0;z-index:44;background:rgba(9,10,16,0.86);display:flex;align-items:center;justify-content:center;padding:16px;';

  let warningState: 'active' | 'resolved' = 'active';
  let wasConnected = false;
  const isWarningActive = (): boolean =>
    warningState === 'active' && (wasConnected ? panel.isConnected : container.contains(panel));

  const dialog = document.createElement('div');
  dialog.style.cssText = 'box-sizing:border-box;max-width:420px;width:100%;max-height:100%;display:flex;flex-direction:column;background:#171923;border:1px solid rgba(255,255,255,0.18);border-radius:8px;padding:16px;color:white;box-shadow:0 18px 60px rgba(0,0,0,0.45);';

  const count = config.unmovedUnits.length;
  const title = document.createElement('h2');
  title.textContent = 'End turn with idle units?';
  title.style.cssText = 'font-size:18px;margin:0 0 8px;color:#e8c170;';
  dialog.appendChild(title);

  const body = document.createElement('p');
  body.textContent = `${count} ${count === 1 ? 'unit is' : 'units are'} idle. Unit orders are optional. Choose a unit to find it on the map.`;
  body.style.cssText = 'font-size:13px;line-height:1.4;margin:0 0 12px;opacity:0.85;';
  dialog.appendChild(body);

  const list = document.createElement('ul');
  list.style.cssText = 'display:grid;gap:6px;min-height:0;margin:0 0 12px;padding:2px;list-style:none;overflow:auto;overscroll-behavior:contain;';
  list.setAttribute('role', 'list');
  let firstUnitButton: HTMLButtonElement | undefined;
  for (const unit of config.unmovedUnits) {
    const item = document.createElement('li');
    const location = `${unit.label} at ${unit.positionLabel}`;
    const label = unit.health === undefined ? location : `${location} · ${unit.health} HP`;
    const button = createGameButton(label, 'secondary');
    button.style.width = '100%';
    button.style.textAlign = 'left';
    button.addEventListener('click', () => {
      if (!isWarningActive()) return;
      config.onGoToUnit(unit.unitId);
    });
    firstUnitButton ??= button;
    item.appendChild(button);
    list.appendChild(item);
  }
  dialog.appendChild(list);

  const buttons = document.createElement('div');
  buttons.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;';
  const cancelButton = createGameButton('Cancel', 'ghost');
  cancelButton.addEventListener('click', () => {
    if (!isWarningActive()) return;
    warningState = 'resolved';
    config.onCancel();
  });
  buttons.appendChild(cancelButton);
  const endTurnButton = createGameButton('End Turn Anyway', 'primary');
  endTurnButton.addEventListener('click', () => {
    if (!isWarningActive()) return;
    warningState = 'resolved';
    config.onEndTurnAnyway();
  });
  buttons.appendChild(endTurnButton);
  dialog.appendChild(buttons);

  panel.appendChild(dialog);
  markModal(panel, { cancel: cancelButton, initialFocus: firstUnitButton ?? cancelButton });
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
