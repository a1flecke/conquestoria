import type { EnemyUnitInfoCallbacks, EnemyUnitInfoView } from '@/application/panel-views-port';
import { createGameButton } from '@/adapters/ui/ui-kit';

/**
 * The card shown when the player taps a foreign unit they cannot attack (#2056 B4: moved out of the map-preview
 * controller, which now builds only the viewer-safe `EnemyUnitInfoView`). Replaces the info panel's content.
 * Every dynamic string goes through `textContent`: unit and civ names are game-generated.
 */
export function renderEnemyUnitInfo(panel: HTMLElement, view: EnemyUnitInfoView, callbacks: EnemyUnitInfoCallbacks): void {
  const relColor = view.relationship === 'Neutral' ? '#e8c170' : '#d94a4a';

  panel.style.display = 'block';
  panel.innerHTML = '';
  const wrapper = document.createElement('div');
  wrapper.style.cssText = `background:rgba(40,20,20,0.92);border-radius:12px;padding:12px 16px;border-left:4px solid ${view.ownerColor};`;

  const header = document.createElement('div');
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;';

  const info = document.createElement('div');
  const ownerLine = document.createElement('div');
  ownerLine.style.cssText = `font-size:10px;color:${view.ownerColor};`;
  const ownerSpan = document.createTextNode(view.ownerName + ' ');
  const relSpan = document.createElement('span');
  relSpan.style.cssText = `color:${relColor};font-size:9px;`;
  relSpan.textContent = `(${view.relationship})`;
  ownerLine.appendChild(ownerSpan);
  ownerLine.appendChild(relSpan);

  const unitLine = document.createElement('div');
  const boldName = document.createElement('strong');
  boldName.textContent = view.unitName;
  unitLine.appendChild(boldName);
  unitLine.appendChild(document.createTextNode(` · HP: ${view.health}/100 · Str: ${view.strength}`));

  info.appendChild(ownerLine);
  info.appendChild(unitLine);

  const closeBtn = createGameButton('X', 'close');
  closeBtn.id = 'btn-deselect';
  closeBtn.setAttribute('aria-label', 'Close unit details');

  header.appendChild(info);
  header.appendChild(closeBtn);
  wrapper.appendChild(header);

  const descDiv = document.createElement('div');
  descDiv.style.cssText = 'font-size:10px;opacity:0.6;margin-top:4px;';
  descDiv.textContent = view.description;
  wrapper.appendChild(descDiv);

  type EnemyInfoState = 'active' | 'closed';
  let panelState: EnemyInfoState = 'active';
  let wasConnected = false;
  const isActive = (): boolean => panelState === 'active' && (wasConnected ? wrapper.isConnected : panel.contains(wrapper));

  const pirateFactionId = view.pirateFactionId;
  if (pirateFactionId !== undefined) {
    const pirateWaters = createGameButton('Open Pirate Waters', 'secondary');
    pirateWaters.dataset.action = 'open-pirate-waters';
    pirateWaters.addEventListener('click', () => {
      if (!isActive()) return;
      callbacks.onOpenPirateWaters(pirateFactionId);
    });
    wrapper.appendChild(pirateWaters);
  }

  if (view.stackNote) {
    const stackDiv = document.createElement('div');
    stackDiv.style.cssText = 'font-size:10px;opacity:0.72;margin-top:4px;';
    stackDiv.textContent = view.stackNote;
    wrapper.appendChild(stackDiv);
  }

  panel.appendChild(wrapper);
  wasConnected = wrapper.isConnected;
  closeBtn.addEventListener('click', () => {
    if (!isActive()) return;
    panelState = 'closed';
    callbacks.onClose();
  });
}
