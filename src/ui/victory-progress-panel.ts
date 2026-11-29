import type { DominationPanelModel } from '@/systems/domination-types';
import { createGameButton } from '@/ui/ui-kit';

export interface DominationPanelCallbacks {
  onClose(): void;
  onOpenDiplomacy(): void;
  onOpenCity(cityId: string): void;
  onOpenEspionage(): void;
}

export interface VictoryProgressSection {
  readonly title: string;
  readonly subtitle: string;
  readonly rows: readonly { label: string; status: string }[];
}

function createProgressSection(model: VictoryProgressSection): HTMLElement {
  const section = document.createElement('section');
  section.setAttribute('aria-label', model.title);
  section.style.cssText = 'background:#27252f;border:1px solid #625440;border-radius:8px;padding:10px 12px;margin:12px 0;';
  const heading = document.createElement('h3');
  heading.textContent = model.title;
  heading.style.cssText = 'color:#ffdb9d;margin:0 0 4px;';
  const subtitle = document.createElement('p');
  subtitle.textContent = model.subtitle;
  const statuses = document.createElement('dl');
  statuses.style.margin = '6px 0 0';
  for (const row of model.rows) {
    const pair = document.createElement('div');
    pair.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;column-gap:12px;padding:6px 0;border-top:1px solid #534a49;';
    const label = document.createElement('dt');
    label.textContent = row.label;
    label.style.color = '#e6dfd7';
    const status = document.createElement('dd');
    status.textContent = row.status;
    status.style.cssText = 'margin:0;font-weight:600;';
    pair.append(label, status);
    statuses.appendChild(pair);
  }
  section.append(heading, subtitle, statuses);
  return section;
}

/** Renders a viewer-safe value model; this UI has no access to GameState. */
export function createVictoryProgressPanel(
  model: DominationPanelModel,
  callbacks: DominationPanelCallbacks,
  additionalProgress?: VictoryProgressSection,
): HTMLElement {
  const panel = document.createElement('section');
  panel.id = 'victory-progress-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Victory progress');
  panel.style.cssText = 'position:absolute;inset:0;z-index:30;display:flex;flex-direction:column;background:rgba(15,15,25,0.97);color:#fff;padding:16px;box-sizing:border-box;';

  const heading = document.createElement('h2');
  heading.textContent = 'Victory progress';
  heading.style.margin = '0 0 8px';
  panel.appendChild(heading);

  const content = additionalProgress ? document.createElement('div') : panel;
  if (additionalProgress) {
    content.style.cssText = 'min-height:0;flex:1;overflow-y:auto;overscroll-behavior:contain;';
    const dominationHeading = document.createElement('h3');
    dominationHeading.textContent = 'Domination';
    dominationHeading.style.margin = '0 0 4px';
    content.append(dominationHeading);
    panel.appendChild(content);
  }

  for (const text of [
    model.ruleText,
    model.ownStatusText,
    `Under your rule: ${model.ownVassalCount} vassal${model.ownVassalCount === 1 ? '' : 's'}. Defeats you have confirmed: ${model.ownEarnedDefeatCount}.`,
  ]) {
    const line = document.createElement('p');
    line.textContent = text;
    content.appendChild(line);
  }
  if (additionalProgress) content.append(createProgressSection(additionalProgress));

  const rows = document.createElement('div');
  rows.setAttribute('aria-label', 'Known empire reports');
  rows.style.cssText = 'min-height:0;flex:1;overflow-y:auto;overscroll-behavior:contain;border:1px solid rgba(255,255,255,0.2);border-radius:8px;padding:8px;';
  if (model.rows.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'No rival reports yet.';
    rows.appendChild(empty);
  }
  for (const row of model.rows) {
    const item = document.createElement('article');
    item.dataset.civId = row.civId;
    item.dataset.evidence = row.evidence;
    item.dataset.warning = String(row.warning);
    item.style.cssText = 'padding:8px 0;border-bottom:1px solid rgba(255,255,255,0.12);';
    const title = document.createElement('strong');
    title.textContent = row.civName;
    const text = document.createElement('p');
    text.textContent = row.text;
    text.style.margin = '4px 0 0';
    item.append(title, text);
    if (row.warning) {
      const warning = document.createElement('p');
      warning.textContent = 'Near Domination victory';
      warning.setAttribute('role', 'status');
      warning.style.cssText = 'margin:4px 0 0;color:#ffd166;font-weight:700;';
      item.appendChild(warning);
    }
    rows.appendChild(item);
  }
  content.appendChild(rows);

  const uncertainty = document.createElement('p');
  uncertainty.textContent = model.uncertaintyText;
  uncertainty.style.opacity = '0.8';
  content.appendChild(uncertainty);

  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
  if (additionalProgress) actions.style.marginTop = '8px';
  if (model.guidance.kind === 'diplomacy') {
    const button = createGameButton(model.guidance.text, 'secondary');
    button.addEventListener('click', callbacks.onOpenDiplomacy);
    actions.appendChild(button);
  } else if (model.guidance.kind === 'owned-city') {
    const cityId = model.guidance.cityId;
    const button = createGameButton(model.guidance.text, 'secondary');
    button.addEventListener('click', () => callbacks.onOpenCity(cityId));
    actions.appendChild(button);
  } else if (model.guidance.kind === 'espionage') {
    const button = createGameButton(model.guidance.text, 'secondary');
    button.addEventListener('click', callbacks.onOpenEspionage);
    actions.appendChild(button);
  } else {
    const guidance = document.createElement('span');
    guidance.textContent = model.guidance.text;
    actions.appendChild(guidance);
  }
  const close = createGameButton('Close', 'close');
  close.addEventListener('click', callbacks.onClose);
  actions.appendChild(close);
  panel.appendChild(actions);
  return panel;
}
