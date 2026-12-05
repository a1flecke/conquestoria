import { markModal } from '@/ui/modal-contract';
import { createGameButton } from '@/ui/ui-kit';

export interface EndTurnWarningUnit {
  unitId: string;
  label: string;
  positionLabel: string;
}

export interface EndTurnWarningConfig {
  unmovedUnits: EndTurnWarningUnit[];
  onGoToUnit: (unitId: string) => void;
  onEndTurnAnyway: () => void;
  onCancel: () => void;
}

export function createEndTurnWarningPanel(
  container: HTMLElement,
  config: EndTurnWarningConfig,
): HTMLElement {
  container.querySelector('#end-turn-warning-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'end-turn-warning-panel';
  panel.style.cssText = 'position:absolute;inset:0;z-index:44;background:rgba(9,10,16,0.86);display:flex;align-items:center;justify-content:center;padding:16px;';

  const dialog = document.createElement('div');
  dialog.style.cssText = 'max-width:420px;width:100%;background:#171923;border:1px solid rgba(255,255,255,0.18);border-radius:8px;padding:16px;color:white;box-shadow:0 18px 60px rgba(0,0,0,0.45);';

  const count = config.unmovedUnits.length;
  const title = document.createElement('h2');
  title.textContent = 'End turn with idle units?';
  title.style.cssText = 'font-size:18px;margin:0 0 8px;color:#e8c170;';
  dialog.appendChild(title);

  const body = document.createElement('p');
  body.textContent = `${count} ${count === 1 ? 'unit is' : 'units are'} idle. Unit orders are optional.`;
  body.style.cssText = 'font-size:13px;line-height:1.4;margin:0 0 12px;opacity:0.85;';
  dialog.appendChild(body);

  const list = document.createElement('ul');
  list.style.cssText = 'margin:0 0 16px;padding-left:18px;font-size:12px;line-height:1.5;';
  for (const unit of config.unmovedUnits.slice(0, 6)) {
    const item = document.createElement('li');
    item.textContent = `${unit.label} at ${unit.positionLabel}`;
    list.appendChild(item);
  }
  if (config.unmovedUnits.length > 6) {
    const item = document.createElement('li');
    item.textContent = `${config.unmovedUnits.length - 6} more`;
    list.appendChild(item);
  }
  dialog.appendChild(list);

  const buttons = document.createElement('div');
  buttons.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;';
  const cancelButton = createGameButton('Cancel', 'ghost');
  cancelButton.addEventListener('click', config.onCancel);
  buttons.appendChild(cancelButton);
  const goToUnitButton = createGameButton('Go to Unit', 'secondary');
  goToUnitButton.addEventListener('click', () => config.onGoToUnit(config.unmovedUnits[0].unitId));
  buttons.appendChild(goToUnitButton);
  const endTurnButton = createGameButton('End Turn Anyway', 'primary');
  endTurnButton.addEventListener('click', config.onEndTurnAnyway);
  buttons.appendChild(endTurnButton);
  dialog.appendChild(buttons);

  panel.appendChild(dialog);
  markModal(panel, { cancel: cancelButton, initialFocus: goToUnitButton });
  container.appendChild(panel);
  return panel;
}
