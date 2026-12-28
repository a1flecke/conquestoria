import type { ForeignCityEntryPanelConfig } from '@/application/panel-views-port';
import { createGameButton } from '@/adapters/ui/ui-kit';
import { markModal } from '@/adapters/ui/modal-contract';

export type { ForeignCityEntryPanelConfig };

export function createForeignCityEntryPanel(
  container: HTMLElement,
  config: ForeignCityEntryPanelConfig,
): HTMLElement {
  container.querySelector('#foreign-city-entry-panel')?.remove();
  document.getElementById('foreign-city-entry-panel')?.remove();
  type EntryPanelState = 'active' | 'resolved';
  let panelState: EntryPanelState = 'active';
  let wasConnected = false;
  const panel = document.createElement('div');
  panel.id = 'foreign-city-entry-panel';
  panel.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:1000;background:rgba(18,18,18,0.96);border:1px solid rgba(255,255,255,0.25);border-radius:8px;padding:16px;max-width:360px;color:white;';

  const isPanelActive = (): boolean =>
    panelState === 'active' && (wasConnected ? panel.isConnected : container.contains(panel));
  const resolveWith = (action: () => void): void => {
    if (!isPanelActive()) return;
    panelState = 'resolved';
    panel.remove();
    action();
  };

  const title = document.createElement('h3');
  title.textContent = `Enter ${config.cityName}?`;
  const body = document.createElement('p');
  body.textContent = `Entering this neutral city declares war on ${config.defenderName}.`;

  const buttonRow = document.createElement('div');
  buttonRow.style.cssText = 'display:flex;gap:8px;';

  const cancel = createGameButton('Cancel', 'ghost');
  cancel.addEventListener('click', () => {
    resolveWith(config.onCancel);
  });

  const confirm = createGameButton('Continue', 'secondary');
  confirm.addEventListener('click', () => {
    resolveWith(config.onConfirm);
  });

  buttonRow.append(cancel, confirm);
  panel.append(title, body, buttonRow);
  // Entering declares war, so the safe Cancel is where focus starts and what Escape answers (#1459).
  markModal(panel, { cancel, initialFocus: cancel });
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
