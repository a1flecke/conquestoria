import { requireIndex } from '@/kernel/record-entry';
import { createGameButton } from '@/adapters/ui/ui-kit';
import type { NetworkPanelCallbacks, NetworkPanelModel } from '@/application/view-models/network-panel-model';

export function createNetworkPanel(model: NetworkPanelModel, callbacks: NetworkPanelCallbacks): HTMLElement {
  const panel = document.createElement('div');
  panel.id = 'network-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Autonomy Network');
  panel.style.cssText = 'position:fixed;z-index:1600;left:50%;top:50%;transform:translate(-50%,-50%);width:min(94vw,560px);max-height:85vh;overflow:auto;padding:20px;border-radius:12px;background:#172033;color:#f4f1e8;border:1px solid rgba(232,193,112,0.6);box-shadow:0 20px 48px rgba(0,0,0,0.55);';

  let panelState: 'active' | 'closed' = 'active';
  const isPanelActive = (): boolean => panelState === 'active' && panel.isConnected;
  const closePanel = (): void => {
    if (!isPanelActive()) return;
    panelState = 'closed';
    panel.remove();
    callbacks.onClose();
  };

  const title = document.createElement('h2');
  title.textContent = 'Autonomy Network';
  panel.appendChild(title);
  const status = document.createElement('p');
  status.textContent = model.statusText;
  panel.appendChild(status);
  const posture = document.createElement('p');
  posture.textContent = `Posture: ${model.posture}`;
  panel.appendChild(posture);
  const postureRow = document.createElement('div');
  for (const id of ['safeguarded', 'integrated', 'accelerated'] as const) {
    const button = createGameButton(requireIndex(id, 0).toUpperCase() + id.slice(1), 'secondary');
    button.style.marginRight = '6px';
    button.addEventListener('click', () => {
      if (!isPanelActive()) return;
      callbacks.onPosture(id);
    });
    postureRow.appendChild(button);
  }
  panel.appendChild(postureRow);
  const catalog = document.createElement('section');
  const heading = document.createElement('h3'); heading.textContent = 'Available plans'; catalog.appendChild(heading);
  if (!model.active) {
    const unavailable = document.createElement('p'); unavailable.textContent = model.statusText; catalog.appendChild(unavailable);
  }
  for (const candidate of model.candidates) {
    const button = createGameButton(`Assign ${candidate.label}`, candidate.enabled ? 'primary' : 'secondary', { disabled: !candidate.enabled });
    button.style.margin = '4px 6px 0 0';
    button.title = candidate.reason ?? 'Assign this plan';
    button.addEventListener('click', () => {
      if (!isPanelActive()) return;
      callbacks.onAssign(candidate.request);
    });
    catalog.appendChild(button);
    if (candidate.reason) {
      const reason = document.createElement('div'); reason.textContent = candidate.reason; reason.style.fontSize = '12px'; catalog.appendChild(reason);
    }
  }
  panel.appendChild(catalog);
  for (const planId of model.activePlanIds) {
    const surge = createGameButton(`Surge ${planId}`, 'secondary');
    surge.addEventListener('click', () => {
      if (!isPanelActive()) return;
      callbacks.onSurge(planId);
    });
    panel.appendChild(surge);
    const cancel = createGameButton(`Hold ${planId}`, 'ghost');
    cancel.addEventListener('click', () => {
      if (!isPanelActive()) return;
      callbacks.onCancel(planId);
    });
    panel.appendChild(cancel);
  }
  const close = createGameButton('Close', 'ghost'); close.addEventListener('click', closePanel); panel.appendChild(close);
  return panel;
}
