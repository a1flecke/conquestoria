import { createGameButton } from '@/adapters/ui/ui-kit';
import { markModal } from '@/adapters/ui/modal-contract';
import type { StrategicArsenalSummaryPresentation } from '@/systems/strategic-arsenal-summary-presentation';

export function createStrategicArsenalPanel(
  container: HTMLElement,
  presentation: StrategicArsenalSummaryPresentation,
  onClose: () => void,
): HTMLElement {
  container.querySelector('#strategic-arsenal-panel')?.remove();
  document.getElementById('strategic-arsenal-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'strategic-arsenal-panel';
  panel.style.cssText = 'position:absolute;inset:0;background:rgba(10,10,20,0.92);z-index:60;display:flex;align-items:center;justify-content:center;padding:24px;';

  const card = document.createElement('div');
  card.style.cssText = 'max-width:440px;width:100%;background:rgba(30,18,16,0.98);border:1px solid rgba(200,60,40,0.4);border-radius:18px;padding:20px;color:#f5e7c9;';
  panel.appendChild(card);

  type ArsenalPanelState = 'active' | 'closed';
  let panelState: ArsenalPanelState = 'active';
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? panel.isConnected : container.contains(panel));
  const closeButton = createGameButton('✕', 'close');
  closeButton.setAttribute('aria-label', 'Close');
  closeButton.style.cssText += 'float:right;font-size:20px;';
  closeButton.addEventListener('click', () => {
    if (panelState !== 'active' || !isMounted()) return;
    panelState = 'closed';
    panel.remove();
    onClose();
  });
  card.appendChild(closeButton);

  const title = document.createElement('h2');
  title.textContent = 'Strategic Arsenal';
  title.style.cssText = 'margin:0 0 12px;font-size:20px;color:#e8917a;';
  card.appendChild(title);

  const arsenalLine = document.createElement('div');
  arsenalLine.textContent = `Warheads: ${presentation.arsenalCount} / ${presentation.arsenalCapacity}`;
  arsenalLine.style.cssText = 'margin-bottom:8px;font-size:14px;';
  card.appendChild(arsenalLine);

  const capPct = presentation.arsenalCapacity > 0
    ? Math.min(100, Math.round((presentation.arsenalCount / presentation.arsenalCapacity) * 100))
    : 0;
  const capacityBar = document.createElement('div');
  capacityBar.setAttribute('role', 'progressbar');
  capacityBar.setAttribute('aria-label', 'Warheads in arsenal');
  capacityBar.setAttribute('aria-valuemin', '0');
  capacityBar.setAttribute('aria-valuemax', String(presentation.arsenalCapacity));
  capacityBar.setAttribute('aria-valuenow', String(presentation.arsenalCount));
  capacityBar.style.cssText = 'height:8px;border-radius:999px;background:rgba(255,255,255,0.12);overflow:hidden;margin-bottom:12px;';
  const capacityFill = document.createElement('div');
  capacityFill.style.cssText = `height:100%;width:${capPct}%;background:#e8917a;transition:width 0.15s ease;`;
  capacityBar.appendChild(capacityFill);
  card.appendChild(capacityBar);

  if (presentation.activeArmsControlCap !== null) {
    const capLine = document.createElement('div');
    capLine.textContent = `Arms control cap: ${presentation.activeArmsControlCap}`;
    capLine.style.cssText = 'margin-bottom:10px;font-size:13px;opacity:0.85;';
    card.appendChild(capLine);
  }

  const platformsTitle = document.createElement('div');
  platformsTitle.textContent = 'Launch platforms:';
  platformsTitle.style.cssText = 'font-weight:bold;margin:12px 0 6px;';
  card.appendChild(platformsTitle);

  if (presentation.platforms.length === 0) {
    const none = document.createElement('div');
    none.textContent = 'None.';
    none.style.cssText = 'opacity:0.7;margin-bottom:10px;';
    card.appendChild(none);
  } else {
    for (const platform of presentation.platforms) {
      const row = document.createElement('div');
      row.textContent = platform.kind === 'building' ? 'Missile Silo (city)' : 'Missile Submarine';
      row.style.cssText = 'margin-bottom:4px;font-size:13px;';
      card.appendChild(row);
    }
  }

  if (presentation.strikesReceivedFromCivIds.length > 0) {
    const struckTitle = document.createElement('div');
    struckTitle.textContent = `Struck by ${presentation.strikesReceivedFromCivIds.length} civilization(s) previously.`;
    struckTitle.style.cssText = 'margin-top:12px;font-size:13px;opacity:0.85;';
    card.appendChild(struckTitle);
  }

  markModal(panel, { cancel: closeButton, initialFocus: closeButton });
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
