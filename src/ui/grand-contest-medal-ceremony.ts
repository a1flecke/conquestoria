import type { GrandContestMedalMomentItem } from '@/systems/grand-contest-presentation';
import { createGameButton } from '@/ui/ui-kit';
import { markModal } from '@/ui/modal-contract';

export interface GrandContestMedalCeremonyCallbacks {
  onResolve: () => void;
}

export const GRAND_CONTEST_MEDAL_CEREMONY_ID = 'grand-contest-medal-ceremony';

function appendText(parent: HTMLElement, tag: keyof HTMLElementTagNameMap, text: string, style: string): HTMLElement {
  const element = document.createElement(tag);
  element.textContent = text;
  element.style.cssText = style;
  parent.appendChild(element);
  return element;
}

/**
 * #1693: a static card for the seat's own Grand Contest result, the same weight as the world-race conclusion. The
 * headline and prize lines come already worded from `buildGrandContestMedalMomentItem`; this file never re-derives them.
 */
export function createGrandContestMedalCeremony(
  container: HTMLElement,
  item: GrandContestMedalMomentItem,
  callbacks: GrandContestMedalCeremonyCallbacks,
): HTMLElement {
  container.querySelector(`#${GRAND_CONTEST_MEDAL_CEREMONY_ID}`)?.remove();
  let resolved = false;

  const overlay = document.createElement('section');
  overlay.id = 'grand-contest-medal-ceremony';
  overlay.tabIndex = -1;
  overlay.style.cssText = 'position:absolute;inset:0;z-index:80;background:rgba(4,7,13,0.78);color:#f8f1df;display:grid;place-items:center;padding:18px;pointer-events:auto;';

  const panel = document.createElement('div');
  panel.style.cssText = 'width:min(480px,calc(100vw - 28px));border:1px solid rgba(232,193,112,0.42);border-radius:8px;background:linear-gradient(180deg,rgba(20,24,32,0.98),rgba(30,34,44,0.98));box-shadow:0 22px 70px rgba(0,0,0,0.62);padding:22px;display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center;';

  function resolve(): void {
    if (resolved) return;
    resolved = true;
    overlay.remove();
    callbacks.onResolve();
  }

  const continueButton = createGameButton('Continue', 'primary');
  continueButton.dataset.grandContestMedalAction = 'continue';
  continueButton.addEventListener('click', resolve);
  overlay.addEventListener('keydown', event => {
    if (event.key === 'Escape') resolve();
  });

  appendText(panel, 'div', item.icon, 'font-size:44px;line-height:1;');
  appendText(panel, 'p', item.contestName, 'margin:0;color:#e8c170;font-size:12px;text-transform:uppercase;font-weight:700;');
  appendText(panel, 'h2', item.headline, 'margin:0;font-size:22px;line-height:1.2;');
  const prizes = document.createElement('ul');
  prizes.style.cssText = 'margin:0;padding:0;list-style:none;font-size:15px;line-height:1.5;';
  for (const prize of item.prizeLines) appendText(prizes, 'li', prize, '');
  panel.appendChild(prizes);
  appendText(panel, 'p', 'Your prizes last until this contest returns, at half strength after the halfway point.', 'margin:0;font-size:12px;opacity:0.75;max-width:46ch;');
  panel.appendChild(continueButton);
  overlay.appendChild(panel);
  // This ceremony owns Escape; the shared contract adds the dialog role, name and Tab trap (#1459).
  markModal(overlay, { initialFocus: continueButton });
  container.appendChild(overlay);
  overlay.focus();
  return overlay;
}
