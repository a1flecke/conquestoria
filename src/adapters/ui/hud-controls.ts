/** The HUD controls behind `PanelViews.hud` (#2056 B4): the anti-aircraft overlay toggle and the research button. */
import type { AirDefenseControl } from '@/application/hud-panel-views';
import { createGameButton } from '@/adapters/ui/ui-kit';

export function createAirDefenseControl(onToggle: () => boolean): AirDefenseControl {
  const button = createGameButton('🛡 Anti-aircraft coverage', 'secondary');
  button.id = 'btn-air-defense-overlay';
  button.hidden = true; // shown once the current civ has built AA coverage — see update()
  button.setAttribute('aria-pressed', 'false');
  const legend = document.createElement('div');
  legend.id = 'air-defense-overlay-legend';
  legend.hidden = true;
  legend.setAttribute('aria-hidden', 'true');
  legend.textContent = 'Air defense coverage — known providers only';
  legend.style.cssText = 'position:absolute;left:12px;bottom:12px;z-index:8;padding:6px 8px;border:1px solid rgba(126,229,255,0.7);border-radius:6px;background:rgba(8,22,40,0.88);color:#dff8ff;font-size:12px;pointer-events:none;';

  let availableState = false;
  const update = (enabled: boolean, available: boolean): void => {
    availableState = available;
    button.hidden = !available;
    button.setAttribute('aria-pressed', String(enabled));
    button.textContent = enabled ? '🛡 Anti-aircraft coverage: on' : '🛡 Anti-aircraft coverage';
    legend.hidden = !available || !enabled;
    legend.setAttribute('aria-hidden', String(!available || !enabled));
  };
  button.addEventListener('click', () => {
    if (!availableState || button.hidden) return;
    const enabled = onToggle();
    update(enabled, availableState);
  });

  return { button, legend, update };
}

export function createResearchButton(
  researchName: string,
  science: number,
  onOpen: (button: HTMLButtonElement) => void,
): HTMLButtonElement {
  const button = createGameButton('', 'secondary');
  const fullLabel = document.createElement('span');
  fullLabel.className = 'hud-research-full';
  fullLabel.textContent = `🔬 ${researchName} (+${science})`;
  const compactLabel = document.createElement('span');
  compactLabel.className = 'hud-research-compact';
  const compactText = `Research +${science}`;
  compactLabel.textContent = compactText;
  button.append(fullLabel, compactLabel);
  button.dataset.action = 'open-research-breakdown';
  button.setAttribute('aria-label', `${compactText}, current research: ${researchName}`);
  button.title = `Current research: ${researchName}`;
  button.addEventListener('click', () => onOpen(button));
  return button;
}
