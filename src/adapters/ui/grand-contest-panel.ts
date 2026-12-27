import type { GrandContestMedal } from '@/core/types/grand-contests';
import {
  GRAND_CONTEST_REFUSAL_COPY, GRAND_CONTEST_WARNING_COPY,
} from '@/systems/grand-contest-actions';
import { GRAND_CONTEST_RULES } from '@/systems/grand-contest-definitions';
import type { GrandContestPanelView, GrandContestRowView } from '@/systems/grand-contest-presentation';
import { markModal } from '@/adapters/ui/modal-contract';
import { createGameButton } from '@/adapters/ui/ui-kit';
import type { GrandContestPanelCallbacks } from '@/application/panel-views-port';
import { GRAND_CONTEST_PANEL_ID } from '@/application/panel-dom-ids';
import { clamp } from '@/kernel/compare';

const MEDAL_LABEL: Record<GrandContestMedal, string> = { bronze: 'Bronze', silver: 'Silver', gold: 'Gold' };
const MEDAL_COLOR: Record<GrandContestMedal, string> = { bronze: '#cd7f32', silver: '#c0c0c0', gold: '#e8c170' };
const MEDALS: readonly GrandContestMedal[] = ['bronze', 'silver', 'gold'];

function percent(share: number): string {
  return `${Math.round(clamp(share, 0, 1) * 100)}%`;
}

function text(tag: string, content: string, css = ''): HTMLElement {
  const element = document.createElement(tag);
  element.textContent = content;
  if (css) element.style.cssText = css;
  return element;
}

function renderRow(row: GrandContestRowView): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.dataset.role = 'contest-row';
  wrapper.style.cssText = `margin:8px 0;${row.isViewer ? 'font-weight:bold;' : ''}`;

  const label = document.createElement('div');
  label.style.cssText = 'display:flex;justify-content:space-between;gap:8px;font-size:13px;';
  const name = text('span', row.isViewer ? `${row.name} (you)` : row.name);
  if (row.color) name.style.color = row.color;
  const standing = [percent(row.share), row.medal ? MEDAL_LABEL[row.medal] : 'No medal yet'];
  if (row.donated !== null) standing.push(`${row.donated} gold given`);
  label.append(name, text('span', standing.join(' · ')));
  wrapper.appendChild(label);

  const bar = document.createElement('div');
  const sharePct = Math.round(clamp(row.share, 0, 1) * 100);
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', `${row.name} contest share`);
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-valuenow', String(sharePct));
  bar.style.cssText = 'position:relative;height:12px;margin-top:4px;background:rgba(255,255,255,0.08);border-radius:6px;overflow:hidden;';
  const fill = document.createElement('div');
  fill.dataset.role = 'contest-fill';
  fill.style.cssText = `height:100%;background:${row.medal ? MEDAL_COLOR[row.medal] : 'rgba(232,193,112,0.45)'};`;
  fill.style.width = percent(row.share);
  bar.appendChild(fill);
  for (const medal of MEDALS) {
    const tick = document.createElement('div');
    tick.dataset.tick = medal;
    tick.title = `${MEDAL_LABEL[medal]} at ${percent(GRAND_CONTEST_RULES.medalShares[medal])} of wealth`;
    tick.style.cssText = `position:absolute;top:0;bottom:0;width:2px;background:${MEDAL_COLOR[medal]};`;
    tick.style.left = percent(GRAND_CONTEST_RULES.medalShares[medal]);
    bar.appendChild(tick);
  }
  wrapper.appendChild(bar);
  return wrapper;
}

/**
 * #1693: the open Grand Contest. One bar per entrant with the medal marks, the prizes, and, for an entrant, quick
 * buttons that reach each higher medal exactly plus a custom amount. A gift with a warning needs a second tap; a refusal
 * shows its copy here. The caller re-opens the panel after a gift so the viewer's bar moves.
 */
export function createGrandContestPanel(
  container: HTMLElement,
  view: GrandContestPanelView,
  callbacks: GrandContestPanelCallbacks,
): HTMLElement {
  container.querySelector(`#${GRAND_CONTEST_PANEL_ID}`)?.remove();
  document.getElementById(GRAND_CONTEST_PANEL_ID)?.remove();

  const panel = document.createElement('div');
  panel.id = 'grand-contest-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', view.contestName);
  panel.style.cssText = 'position:absolute;inset:0;background:rgba(10,10,20,0.92);z-index:60;display:flex;align-items:center;justify-content:center;padding:24px;overflow:auto;';

  let panelState: 'active' | 'closed' = 'active';
  let wasConnected = false;
  const isPanelActive = (): boolean =>
    panelState === 'active' && (wasConnected ? panel.isConnected : container.contains(panel));

  const card = document.createElement('div');
  card.style.cssText = 'max-width:480px;width:100%;background:rgba(28,22,14,0.98);border:1px solid rgba(232,193,112,0.4);border-radius:18px;padding:20px;color:#f5e7c9;';
  panel.appendChild(card);

  const close = createGameButton('✕', 'close');
  close.dataset.action = 'close-grand-contest';
  close.setAttribute('aria-label', 'Close contest');
  close.style.cssText += 'float:right;font-size:20px;';
  close.addEventListener('click', () => {
    if (!isPanelActive()) return;
    panelState = 'closed';
    panel.remove();
    callbacks.onClose();
  });
  card.appendChild(close);

  const title = text('h2', `${view.icon} ${view.contestName}`, 'margin:0 0 4px;font-size:20px;color:#e8c170;');
  title.id = 'grand-contest-panel-title';
  panel.setAttribute('aria-labelledby', title.id);
  card.appendChild(title);
  card.appendChild(text('div', `${view.editionLabel} · ${view.turnsLeft} ${view.turnsLeft === 1 ? 'turn' : 'turns'} left`, 'font-size:13px;opacity:0.85;'));
  card.appendChild(text('p', view.tagline, 'margin:8px 0;font-style:italic;font-size:13px;'));
  card.appendChild(text('p', 'Medals go by the share of your wealth you give, not raw gold, so a small empire can win. Prizes last until the next edition of this contest opens, at half strength after the halfway point.', 'margin:0 0 10px;font-size:12px;opacity:0.8;'));

  const prizes = document.createElement('ul');
  prizes.style.cssText = 'margin:0 0 10px;padding-left:18px;font-size:13px;';
  for (const [label, prize] of [
    [`Bronze (${percent(GRAND_CONTEST_RULES.medalShares.bronze)})`, view.prizes.bronze],
    [`Silver (${percent(GRAND_CONTEST_RULES.medalShares.silver)})`, view.prizes.silver],
    [`Gold (${percent(GRAND_CONTEST_RULES.medalShares.gold)})`, view.prizes.gold],
    ['Champion (highest share)', `${view.prizes.champion}, and a trophy landmark in your capital`],
  ] as const) {
    prizes.appendChild(text('li', `${label}: ${prize}`));
  }
  card.appendChild(prizes);

  const standings = document.createElement('div');
  if (view.rows.length === 0) standings.appendChild(text('div', 'No one has entered yet.', 'opacity:0.7;font-size:13px;'));
  for (const row of view.rows) standings.appendChild(renderRow(row));
  card.appendChild(standings);
  card.appendChild(text('div', 'Rivals’ standings update at the end of each round.', 'font-size:11px;opacity:0.65;margin-bottom:10px;'));

  const message = document.createElement('div');
  message.dataset.role = 'contest-message';
  message.setAttribute('aria-live', 'polite');
  message.style.cssText = 'min-height:18px;margin:6px 0;font-size:13px;color:#f0b37e;';

  const status = view.viewerStatus;
  if (status.kind === 'locked') {
    card.appendChild(text('div', status.reasonText, 'font-size:14px;margin-top:8px;'));
  } else if (status.kind === 'joins-at-turn-end') {
    card.appendChild(text('div', GRAND_CONTEST_REFUSAL_COPY['not-yet-entered'], 'font-size:14px;margin-top:8px;'));
  } else {
    type DonationConfirmState =
      | { readonly kind: 'idle' }
      | { readonly kind: 'confirming'; readonly amount: number; readonly button: HTMLButtonElement; readonly label: string };
    let confirmState: DonationConfirmState = { kind: 'idle' };
    const resetPending = (): void => {
      if (confirmState.kind === 'confirming') {
        confirmState.button.textContent = confirmState.label;
      }
      confirmState = { kind: 'idle' };
    };
    const attempt = (amount: number, button: HTMLButtonElement, label: string): void => {
      if (!isPanelActive()) return;
      const confirmed = confirmState.kind === 'confirming'
        && confirmState.amount === amount
        && confirmState.button === button;
      resetPending();
      const check = callbacks.checkDonation(amount);
      if (!check.ok) {
        message.textContent = GRAND_CONTEST_REFUSAL_COPY[check.reason];
        return;
      }
      if (check.warnings.length > 0 && !confirmed) {
        message.textContent = check.warnings.map(warning => GRAND_CONTEST_WARNING_COPY[warning]).join(' ');
        confirmState = { kind: 'confirming', amount, button, label };
        button.textContent = `Confirm: give ${amount} gold`;
        return;
      }
      message.textContent = '';
      callbacks.onDonate(amount);
    };

    const quick = document.createElement('div');
    quick.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-top:8px;';
    if (status.options.length === 0) quick.appendChild(text('div', 'You cannot afford the next medal right now.', 'font-size:13px;opacity:0.75;'));
    for (const option of status.options) {
      const button = createGameButton(option.label, 'secondary');
      button.dataset.action = 'contest-quick-donate';
      button.dataset.amount = String(option.amount);
      button.addEventListener('click', () => attempt(option.amount, button, option.label));
      quick.appendChild(button);
    }
    card.appendChild(quick);

    const custom = document.createElement('div');
    custom.style.cssText = 'display:flex;gap:8px;margin-top:10px;align-items:center;';
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '1';
    input.step = '1';
    input.inputMode = 'numeric';
    input.dataset.role = 'contest-custom-amount';
    input.setAttribute('aria-label', 'Gold to give');
    input.placeholder = 'Gold to give';
    input.style.cssText = 'flex:1;min-height:44px;padding:0 10px;border-radius:8px;border:1px solid rgba(232,193,112,0.4);background:rgba(0,0,0,0.35);color:#f5e7c9;font:inherit;';
    const give = createGameButton('Give', 'primary');
    give.dataset.action = 'contest-custom-donate';
    input.addEventListener('input', () => {
      if (!isPanelActive()) return;
      if (confirmState.kind === 'confirming' && confirmState.button === give) {
        resetPending();
      }
    });
    give.addEventListener('click', () => {
      if (!isPanelActive()) return;
      const raw = input.value.trim();
      const amount = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isInteger(amount) || amount <= 0) {
        resetPending();
        message.textContent = GRAND_CONTEST_REFUSAL_COPY['invalid-amount'];
        return;
      }
      attempt(amount, give, 'Give');
    });
    custom.append(input, give);
    card.appendChild(custom);
  }
  card.appendChild(message);
  markModal(panel, { cancel: close, initialFocus: close });

  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
