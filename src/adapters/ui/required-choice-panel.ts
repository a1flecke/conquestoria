import { createGameButton } from '@/adapters/ui/ui-kit';
import { markModal } from '@/adapters/ui/modal-contract';
import { closeCityPanel } from '@/adapters/ui/city-panel';
import type { RequiredChoiceConfig } from '@/application/panel-views-port';

function buildSectionTitle(text: string): HTMLHeadingElement {
  const heading = document.createElement('h3');
  heading.textContent = text;
  heading.style.cssText = 'font-size:16px;color:#e8c170;margin:0 0 8px;';
  return heading;
}

export function closePlanningPanels(container: ParentNode = document): void {
  container.querySelector('#tech-panel')?.remove();
  closeCityPanel(container);
}

export function createRequiredChoicePanel(
  container: HTMLElement,
  config: RequiredChoiceConfig,
): HTMLElement {
  container.querySelector('#required-choice-panel')?.remove();
  document.getElementById('required-choice-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'required-choice-panel';
  panel.style.cssText = 'position:absolute;inset:0;background:rgba(12,12,24,0.96);z-index:40;padding:16px;overflow:auto;';

  let panelState: 'active' | 'closed' = 'active';
  let wasConnected = false;
  const isPanelActive = (): boolean =>
    panelState === 'active' && (wasConnected ? panel.isConnected : container.contains(panel));

  const title = document.createElement('h2');
  title.textContent = 'Choose Your Next Step';
  title.style.cssText = 'font-size:20px;color:#e8c170;margin:0 0 8px;';
  panel.appendChild(title);

  const intro = document.createElement('p');
  intro.textContent = 'Required before ending the turn.';
  intro.style.cssText = 'font-size:13px;opacity:0.8;margin:0 0 8px;';
  panel.appendChild(intro);

  const backToMap = createGameButton('Back to map', 'ghost');
  backToMap.style.marginBottom = '16px';
  backToMap.addEventListener('click', () => {
    if (!isPanelActive()) return;
    panelState = 'closed';
    config.onBackToMap();
  });
  panel.appendChild(backToMap);

  // Only a section with a decision in it is shown (#1692): the other one used to print
  // "No ... choice is required right now." above or below the real question.
  if (config.researchChoices.length > 0) {
    const researchSection = document.createElement('section');
    researchSection.style.cssText = 'margin-bottom:16px;background:rgba(255,255,255,0.06);border-radius:10px;padding:12px;';
    researchSection.appendChild(buildSectionTitle('Choose Research'));
    config.researchChoices.forEach(choice => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `${choice.label} · ${choice.turns} turns`;
      button.style.cssText = 'display:block;width:100%;text-align:left;margin-bottom:2px;padding:10px;min-height:44px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.08);color:inherit;';
      button.addEventListener('click', () => {
        if (!isPanelActive()) return;
        config.onChooseResearch(choice.techId);
      });
      researchSection.appendChild(button);
      const detail = document.createElement('div');
      detail.dataset.researchDetail = choice.techId;
      detail.textContent = choice.detail ?? '';
      detail.style.cssText = 'font-size:11px;opacity:0.75;margin:0 2px 10px;line-height:1.35;';
      researchSection.appendChild(detail);
    });
    const openTechButton = createGameButton('Open Research', 'secondary');
    openTechButton.addEventListener('click', () => {
      if (!isPanelActive()) return;
      config.onOpenTech();
    });
    researchSection.appendChild(openTechButton);
    panel.appendChild(researchSection);
  }

  const citySection = document.createElement('section');
  citySection.style.cssText = 'background:rgba(255,255,255,0.06);border-radius:10px;padding:12px;';
  citySection.appendChild(buildSectionTitle('Choose Production'));

  if (config.cityChoices.length > 0) {
    config.cityChoices.forEach(choice => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px;';

      const buildButton = document.createElement('button');
      buildButton.type = 'button';
      buildButton.textContent = `${choice.cityName}: ${choice.label} · ${choice.turns} turns`;
      buildButton.style.cssText = 'flex:1 1 12rem;text-align:left;padding:10px;min-height:44px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.08);color:inherit;';
      buildButton.addEventListener('click', () => {
        if (!isPanelActive()) return;
        config.onChooseCityBuild(choice.cityId, choice.itemId);
      });
      row.appendChild(buildButton);

      const openCityButton = createGameButton(`Build in ${choice.cityName}`, 'secondary');
      openCityButton.style.maxWidth = '100%';
      openCityButton.style.overflowWrap = 'anywhere';
      openCityButton.addEventListener('click', () => {
        if (!isPanelActive()) return;
        config.onOpenCity(choice.cityId);
      });
      row.appendChild(openCityButton);

      citySection.appendChild(row);
    });
    panel.appendChild(citySection);
  }

  markModal(panel, { cancel: backToMap, initialFocus: backToMap });
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
