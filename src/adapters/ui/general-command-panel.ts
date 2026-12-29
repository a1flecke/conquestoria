import type { BreachPreview, LastStandPreview, RallyPreview, SeizeEligibleUnit } from '@/systems/great-general-abilities';
import { createGameButton, setButtonDisabled } from '@/adapters/ui/ui-kit';
import { markModal } from '@/adapters/ui/modal-contract';
import type { GeneralIdentity } from '@/systems/great-general-presentation';
import { createGeneralPortrait } from '@/adapters/ui/general-portrait';

function panelShell(container: HTMLElement, id: string): HTMLElement {
  container.querySelector(`#${id}`)?.remove();
  document.getElementById(id)?.remove();
  const panel = document.createElement('div');
  panel.id = id;
  panel.style.cssText = 'position:absolute;inset:0;background:rgba(12,12,24,0.96);z-index:50;padding:16px;overflow:auto;';
  container.appendChild(panel);
  return panel;
}

/** #889: which General is acting, drawn as the same crest every other surface uses (optional so a caller with no identity still works). */
function identityHeader(panel: HTMLElement, title: string, identity: GeneralIdentity | undefined): void {
  const heading = document.createElement('h2');
  heading.style.cssText = 'font-size:20px;color:#e8c170;margin:0 0 8px;display:flex;align-items:center;gap:10px;';
  if (identity) heading.appendChild(createGeneralPortrait(identity.presentation, { size: 34, name: identity.name }));
  heading.appendChild(document.createTextNode(identity ? `${title} — ${identity.name}` : title));
  panel.appendChild(heading);
}

/** Final Command is the weightiest decision a General offers: say so plainly, name who retires, and say where their story is kept. */
function finalCommandNotice(panel: HTMLElement, identity?: GeneralIdentity): void {
  const notice = document.createElement('p');
  notice.dataset.finalCommand = 'true';
  const who = identity ? `${identity.name}'s` : 'this General\'s';
  notice.textContent = `Final Command: this is ${who} last Command Charge. They will retire at the end of this turn and take their place in your Hall of Fame.`;
  notice.style.cssText = 'font-size:12px;color:#e8c170;font-weight:bold;margin:8px 0;padding:8px 10px;border-left:3px solid #e8c170;background:rgba(232,193,112,0.1);border-radius:0 8px 8px 0;';
  panel.appendChild(notice);
}

type CommandDecisionState = 'active' | 'resolved';

function isPanelMounted(container: HTMLElement, panel: HTMLElement, wasConnected: boolean): boolean {
  return wasConnected ? panel.isConnected : container.contains(panel);
}

/** `disableConfirm` (review fix): true when there is nothing for Confirm to
 * actually do (e.g. Rally/Last Stand previewed zero eligible targets) --
 * disabling it here is UI-layer defense-in-depth alongside the state-layer
 * guards in issueRally/issueSeizeTheMoment/issueLastStand that already
 * refuse to spend a charge on a no-op; this just stops the player from
 * clicking a Confirm that both know will do nothing. */
function confirmCancelRow(
  container: HTMLElement,
  panel: HTMLElement,
  onConfirm: () => void,
  onCancel: () => void,
  disableConfirm = false,
): void {
  const wasConnected = panel.isConnected;
  let decisionState: CommandDecisionState = 'active';
  const isActive = (): boolean => decisionState === 'active' && isPanelMounted(container, panel, wasConnected);
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;margin-top:12px;';

  const confirmButton = createGameButton('Confirm', 'primary', { disabled: disableConfirm });
  confirmButton.addEventListener('click', () => {
    if (disableConfirm || !isActive()) return;
    decisionState = 'resolved';
    panel.remove();
    onConfirm();
  });
  row.appendChild(confirmButton);

  const cancelButton = createGameButton('Cancel', 'ghost');
  cancelButton.addEventListener('click', () => {
    if (!isActive()) return;
    decisionState = 'resolved';
    panel.remove();
    onCancel();
  });
  row.appendChild(cancelButton);

  panel.appendChild(row);
  // Confirm spends a Command Charge: Cancel is the safe default and answers Escape (#1459).
  markModal(panel, { cancel: cancelButton, initialFocus: cancelButton });
}

export function createRallyPanel(
  container: HTMLElement,
  preview: RallyPreview,
  onConfirm: () => void,
  onCancel: () => void,
  identity?: GeneralIdentity,
): HTMLElement {
  const panel = panelShell(container, 'rally-panel');

  identityHeader(panel, 'Rally', identity);

  if (preview.eligibility.isFinalCharge) finalCommandNotice(panel, identity);

  if (preview.targets.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'No units in range are eligible for Rally right now.';
    empty.style.cssText = 'font-size:13px;opacity:0.8;';
    panel.appendChild(empty);
  }

  for (const target of preview.targets) {
    const row = document.createElement('div');
    row.style.cssText = 'margin-bottom:8px;background:rgba(255,255,255,0.06);border-radius:8px;padding:8px;font-size:12px;';
    row.textContent = `${target.unitId}: HP ${target.healthBefore} -> ${target.healthAfter}, ${target.stageBefore} -> ${target.stageAfter}`;
    panel.appendChild(row);
  }

  confirmCancelRow(container, panel, onConfirm, onCancel, preview.targets.length === 0);
  return panel;
}

export function createSeizeThePanelMoment(
  container: HTMLElement,
  _generalUnitId: string,
  eligible: SeizeEligibleUnit[],
  capacity: number,
  onConfirm: (selectedUnitIds: string[]) => void,
  onCancel: () => void,
  identity?: GeneralIdentity,
): HTMLElement {
  const panel = panelShell(container, 'seize-the-moment-panel');
  const wasConnected = panel.isConnected;
  let decisionState: CommandDecisionState = 'active';
  const isActive = (): boolean => decisionState === 'active' && isPanelMounted(container, panel, wasConnected);

  identityHeader(panel, 'Seize the Moment', identity);

  const intro = document.createElement('p');
  intro.textContent = `Choose up to ${capacity} unit${capacity === 1 ? '' : 's'} to get one more action:`;
  intro.style.cssText = 'font-size:13px;opacity:0.8;margin:0 0 12px;';
  panel.appendChild(intro);

  if (eligible.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'No units nearby have already acted this turn -- nothing eligible for Seize the Moment yet.';
    empty.style.cssText = 'font-size:13px;opacity:0.8;';
    panel.appendChild(empty);
  }

  // The executor trims the confirmed list to `capacity` (great-general-abilities.ts).
  // Enforcing the same number here -- and saying how many of the allowance are in use --
  // is what keeps the picker's promise ("these units get one more action") true; without
  // it a player could tick five units and silently get only the first three.
  const counter = document.createElement('p');
  counter.dataset.seizeSelectedCount = 'true';
  counter.style.cssText = 'font-size:12px;opacity:0.7;margin:0 0 8px;';
  panel.appendChild(counter);

  // #1807: only spendable candidates can be selected. A unit with no target and no
  // reachable tile would consume one of the charge's capacity slots for nothing, so its
  // row is rendered disabled with the reason — the player never pays for a choice the
  // issuance would override, and the counter/capacity math only ever counts the rows
  // that can actually act.
  const spendableBoxes: HTMLInputElement[] = [];
  const syncSelection = () => {
    if (!isActive()) return;
    const selected = spendableBoxes.filter(cb => cb.checked).length;
    counter.textContent = `${selected} of ${capacity} selected`;
    for (const checkbox of spendableBoxes) {
      checkbox.disabled = !checkbox.checked && selected >= capacity;
    }
    setButtonDisabled(confirmButton, selected === 0);
  };

  for (const entry of eligible) {
    const label = document.createElement('label');
    label.style.cssText = `display:flex;align-items:center;gap:10px;min-height:44px;padding:8px 12px;margin-bottom:8px;background:rgba(255,255,255,0.06);border-radius:8px;font-size:13px;cursor:${entry.spendable ? 'pointer' : 'not-allowed'};`;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.unitId = entry.unitId;
    checkbox.style.cssText = 'width:20px;height:20px;flex-shrink:0;accent-color:#e8c170;';
    if (entry.spendable) {
      spendableBoxes.push(checkbox);
    } else {
      checkbox.disabled = true;
      label.style.opacity = '0.55';
    }
    label.appendChild(checkbox);
    label.append(document.createTextNode(`${entry.label} (${entry.unitId})`));
    if (!entry.spendable) {
      label.append(document.createTextNode(` — ${entry.reason ?? 'cannot act again this turn.'}`));
    }
    panel.appendChild(label);
  }

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;margin-top:12px;';

  const confirmButton = createGameButton('Confirm', 'primary', { disabled: true });
  for (const checkbox of spendableBoxes) checkbox.addEventListener('change', syncSelection);
  syncSelection();
  confirmButton.addEventListener('click', () => {
    if (!isActive()) return;
    const selected = spendableBoxes.filter(cb => cb.checked).slice(0, capacity).map(cb => cb.dataset.unitId!);
    if (selected.length === 0) return;
    decisionState = 'resolved';
    panel.remove();
    onConfirm(selected);
  });
  row.appendChild(confirmButton);

  const cancelButton = createGameButton('Cancel', 'ghost');
  cancelButton.addEventListener('click', () => {
    if (!isActive()) return;
    decisionState = 'resolved';
    panel.remove();
    onCancel();
  });
  row.appendChild(cancelButton);

  panel.appendChild(row);
  markModal(panel, { cancel: cancelButton, initialFocus: cancelButton });
  return panel;
}

/**
 * #939: Breach the Walls. The Siegemaster's signature command: pick one visible hostile city in command range and open
 * its walls to your siege. Targets are passed in already filtered by `getBreachTargetCityIds`, so every row offered is
 * executable; the executor re-runs the same check on Confirm.
 */
export function createBreachPanel(
  container: HTMLElement,
  previews: readonly BreachPreview[],
  onConfirm: (cityId: string) => void,
  onCancel: () => void,
  identity?: GeneralIdentity,
): HTMLElement {
  const panel = panelShell(container, 'breach-panel');
  const wasConnected = panel.isConnected;
  let decisionState: CommandDecisionState = 'active';
  const isActive = (): boolean => decisionState === 'active' && isPanelMounted(container, panel, wasConnected);
  identityHeader(panel, 'Breach the Walls', identity);

  const first = previews[0];
  if (first?.eligibility.isFinalCharge) finalCommandNotice(panel, identity);

  const turns = first?.durationTurns ?? 2;
  const summary = document.createElement('p');
  summary.textContent =
    `For ${turns} turns the walls stand open to your siege: your guns fire through the garrison at full strength, `
    + 'the walls stop shooting back, and storming the city is 20% easier. Nothing else about the siege changes: '
    + 'the city still cannot be reduced faster than 20 HP a turn.';
  summary.style.cssText = 'font-size:13px;opacity:0.85;margin:0 0 10px;';
  panel.appendChild(summary);

  if (previews.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'No visible hostile city is within your General\'s command range with walls still closed.';
    empty.style.cssText = 'font-size:13px;opacity:0.8;';
    panel.appendChild(empty);
  }

  const radios: HTMLInputElement[] = [];
  for (const preview of previews) {
    const label = document.createElement('label');
    label.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:6px;font-size:13px;background:rgba(255,255,255,0.06);border-radius:8px;padding:8px;';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'breach-city';
    radio.dataset.cityId = preview.cityId;
    radios.push(radio);
    label.appendChild(radio);
    label.append(document.createTextNode(`${preview.cityName}${preview.hasGarrison ? ' (garrisoned)' : ''}`));
    panel.appendChild(label);
  }

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;margin-top:12px;';
  const confirmButton = createGameButton('Confirm', 'primary', { disabled: true });
  const syncConfirm = () => {
    if (!isActive()) return;
    setButtonDisabled(confirmButton, !radios.some(r => r.checked));
  };
  for (const radio of radios) radio.addEventListener('change', syncConfirm);
  confirmButton.addEventListener('click', () => {
    const chosen = radios.find(r => r.checked);
    if (!isActive() || !chosen) return;
    decisionState = 'resolved';
    panel.remove();
    onConfirm(chosen.dataset.cityId!);
  });
  row.appendChild(confirmButton);

  const cancelButton = createGameButton('Cancel', 'ghost');
  cancelButton.addEventListener('click', () => {
    if (!isActive()) return;
    decisionState = 'resolved';
    panel.remove();
    onCancel();
  });
  row.appendChild(cancelButton);
  panel.appendChild(row);
  markModal(panel, { cancel: cancelButton, initialFocus: cancelButton });
  return panel;
}

export function createLastStandPanel(
  container: HTMLElement,
  preview: LastStandPreview,
  onConfirm: () => void,
  onCancel: () => void,
  identity?: GeneralIdentity,
): HTMLElement {
  const panel = panelShell(container, 'last-stand-panel');

  identityHeader(panel, 'Last Stand', identity);

  if (preview.eligibility.isFinalCharge) finalCommandNotice(panel, identity);

  const summary = document.createElement('p');
  summary.textContent = `Defense +${preview.defenseBonusPercent}% for ${preview.durationTurns} turn(s), with one shared Hold! save for the formation.`;
  summary.style.cssText = 'font-size:13px;opacity:0.85;margin:0 0 8px;';
  panel.appendChild(summary);

  if (preview.targets.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'No eligible combat units in that area.';
    empty.style.cssText = 'font-size:13px;opacity:0.8;';
    panel.appendChild(empty);
  }

  for (const target of preview.targets) {
    const row = document.createElement('div');
    row.style.cssText = 'margin-bottom:6px;background:rgba(255,255,255,0.06);border-radius:8px;padding:8px;font-size:12px;';
    row.textContent = target.unitId;
    panel.appendChild(row);
  }

  confirmCancelRow(container, panel, onConfirm, onCancel, preview.targets.length === 0);
  return panel;
}
