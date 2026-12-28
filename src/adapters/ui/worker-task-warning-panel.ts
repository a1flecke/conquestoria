import type { WorkerTaskWarningPanelConfig, WorkerReplacementConfirmPanelConfig } from '@/application/panel-views-port';
import { createGameButton } from '@/adapters/ui/ui-kit';
import { markModal } from '@/adapters/ui/modal-contract';

export type { WorkerTaskWarningPanelConfig, WorkerReplacementConfirmPanelConfig };

type WorkerConfirmState = 'active' | 'resolved';

export function createWorkerReplacementConfirmPanel(
  container: HTMLElement,
  config: WorkerReplacementConfirmPanelConfig,
): HTMLElement {
  container.querySelector('#worker-replacement-confirm-panel')?.remove();
  document.getElementById('worker-replacement-confirm-panel')?.remove();
  let panelState: WorkerConfirmState = 'active';
  let wasConnected = false;
  const panel = document.createElement('div');
  panel.id = 'worker-replacement-confirm-panel';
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
  title.textContent = `Replace ${config.existingName}?`;
  const body = document.createElement('p');
  const newPart = config.newYield ? `${config.newName} ${config.newYield}` : config.newName;
  const existingPart = config.existingYield ? `${config.existingName} ${config.existingYield}` : config.existingName;
  body.textContent = `Building ${newPart} will remove the existing ${existingPart}.`;

  const buttonRow = document.createElement('div');
  buttonRow.style.cssText = 'display:flex;gap:8px;';

  const cancel = createGameButton('Keep', 'ghost');
  cancel.addEventListener('click', () => {
    resolveWith(config.onCancel);
  });

  const confirm = createGameButton('Replace', 'danger');
  confirm.addEventListener('click', () => {
    resolveWith(config.onConfirm);
  });

  buttonRow.append(cancel, confirm);
  panel.append(title, body, buttonRow);
  // Keep/Keep working is the safe choice: it takes focus and answers Escape.
  markModal(panel, { cancel, initialFocus: cancel });
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}

export function createWorkerTaskWarningPanel(
  container: HTMLElement,
  config: WorkerTaskWarningPanelConfig,
): HTMLElement {
  container.querySelector('#worker-task-warning-panel')?.remove();
  document.getElementById('worker-task-warning-panel')?.remove();
  let panelState: WorkerConfirmState = 'active';
  let wasConnected = false;
  const panel = document.createElement('div');
  panel.id = 'worker-task-warning-panel';
  panel.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:1000;background:rgba(18,18,18,0.96);border:1px solid rgba(255,255,255,0.25);border-radius:8px;padding:16px;max-width:360px;color:white;';

  const isPanelActive = (): boolean =>
    panelState === 'active' && (wasConnected ? panel.isConnected : container.contains(panel));
  const resolveWith = (action: () => void): void => {
    if (!isPanelActive()) return;
    panelState = 'resolved';
    panel.remove();
    action();
  };

  const turnsLabel = config.turnsLeft === 1 ? '1 turn remaining' : `${config.turnsLeft} turns remaining`;
  const title = document.createElement('h3');
  title.textContent = `${config.improvementName} in progress — ${turnsLabel}`;
  const body = document.createElement('p');
  body.textContent = 'Moving this worker now means work in progress will be lost.';

  const buttonRow = document.createElement('div');
  buttonRow.style.cssText = 'display:flex;gap:8px;';

  const cancel = createGameButton('Keep working', 'ghost');
  cancel.addEventListener('click', () => {
    resolveWith(config.onCancel);
  });

  const confirm = createGameButton('Move anyway', 'danger');
  confirm.addEventListener('click', () => {
    resolveWith(config.onConfirm);
  });

  buttonRow.append(cancel, confirm);
  panel.append(title, body, buttonRow);
  // Keep/Keep working is the safe choice: it takes focus and answers Escape.
  markModal(panel, { cancel, initialFocus: cancel });
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
